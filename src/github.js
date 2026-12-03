// Reads a GitHub repo WITHOUT downloading it: one request for the default branch, one for the whole file
// tree (paths + sizes), then single-file fetches for only the files the pipeline selects. That is what makes
// repositories of any size workable inside a Worker's memory and subrequest limits.
//
// If unauthenticated api.github.com hits its 60 req/hr shared-IP rate limit (HTTP 403/429), public repos up to
// `maxArchiveBytes` automatically fall back to GitHub's archive ZIP endpoint, which does not share that limit.
import { SourceError, openZipSource } from "./sources.js";

export { SourceError };

export function parseRepoUrl(input) {
  let url;
  try {
    url = new URL(String(input).trim());
  } catch {
    throw new SourceError("Enter a full GitHub URL such as https://github.com/owner/repository");
  }
  if (url.protocol !== "https:" || !["github.com", "www.github.com"].includes(url.hostname)) {
    throw new SourceError("Only https://github.com/owner/repository URLs are supported.");
  }
  const [owner, rawRepo] = url.pathname.split("/").filter(Boolean);
  const repo = (rawRepo || "").replace(/\.git$/, "");
  if (!owner || !repo || !/^[\w.-]+$/.test(owner) || !/^[\w.-]+$/.test(repo)) {
    throw new SourceError("Could not read an owner and repository name from that URL.");
  }
  return { owner, repo };
}

function explain(status, what, hasToken, headers) {
  if (status === 404) {
    return `${what} was not found. If the repository is private, add a GitHub token with read access${hasToken ? " (the one provided may lack access)" : ""}.`;
  }
  if (status === 401) return "GitHub rejected the token (HTTP 401). Check that it is valid and not expired.";
  if (status === 403 || status === 429) {
    const reset = headers?.get?.("x-ratelimit-reset");
    const when = reset ? ` Resets at ${new Date(Number(reset) * 1000).toISOString()}.` : "";
    return `GitHub rate limit or access denied (HTTP ${status}).${when} Adding a free GitHub token raises the limit from 60 to 5,000 requests per hour.`;
  }
  return `GitHub returned HTTP ${status} for ${what}.`;
}

async function readBoundedBytes(res, maxBytes) {
  const declared = Number(res.headers?.get?.("content-length") || 0);
  if (declared > maxBytes) {
    await res.body?.cancel?.().catch(() => {});
    return { tooLarge: true };
  }
  if (!res.body?.getReader) {
    const buf = new Uint8Array(await res.arrayBuffer());
    return buf.byteLength > maxBytes ? { tooLarge: true } : { bytes: buf };
  }
  const reader = res.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        return { tooLarge: true };
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock?.();
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) { out.set(c, offset); offset += c.byteLength; }
  return { bytes: out };
}

async function tryArchiveFallback({ owner, repo, branch, fetchImpl, userAgent, maxArchiveBytes, countRequest }) {
  const refPart = branch ? encodeURIComponent(branch) : "HEAD";
  const url = `https://github.com/${owner}/${repo}/archive/${refPart}.zip`;
  let res;
  try {
    countRequest();
    res = await fetchImpl(url, { headers: { "User-Agent": userAgent }, redirect: "follow" });
  } catch {
    return null;
  }
  if (!res.ok) return null;
  const result = await readBoundedBytes(res, maxArchiveBytes);
  if (result.tooLarge) return { tooLarge: true };
  try {
    const src = openZipSource(result.bytes, { label: `${owner}/${repo}@${branch || "HEAD"}` });
    return { source: src };
  } catch {
    return null;
  }
}

/**
 * @returns {Promise<{kind, label, files:[{path,size}], truncated:boolean, read:(path)=>Promise<string>, requests:()=>number}>}
 */
export async function openGithubSource({ url, ref = "", token = "", fetchImpl = fetch, userAgent = "veriforge-worker", maxArchiveBytes = 25 * 1024 * 1024 }) {
  const { owner, repo } = parseRepoUrl(url);
  let requests = 0;
  const headers = { "User-Agent": userAgent, Accept: "application/vnd.github+json" };
  if (token) headers.Authorization = `Bearer ${token}`;

  async function api(path, what) {
    requests++;
    let res;
    try {
      res = await fetchImpl(`https://api.github.com${path}`, { headers });
    } catch (err) {
      throw new SourceError(`Could not reach GitHub: ${err.message}`, "network");
    }
    if (!res.ok) {
      const err = new SourceError(explain(res.status, what, Boolean(token), res.headers), "github");
      err.status = res.status;
      throw err;
    }
    return res.json();
  }

  let branch = ref.trim();
  let license = "";
  let tree;
  try {
    if (!branch) {
      const info = await api(`/repos/${owner}/${repo}`, `Repository ${owner}/${repo}`);
      branch = info.default_branch;
      license = info.license?.spdx_id || "";
    }
    tree = await api(
      `/repos/${owner}/${repo}/git/trees/${encodeURIComponent(branch)}?recursive=1`,
      `Branch or commit "${branch}" of ${owner}/${repo}`,
    );
  } catch (err) {
    if (!token && err instanceof SourceError && (err.status === 403 || err.status === 429)) {
      const fallback = await tryArchiveFallback({
        owner, repo, branch, fetchImpl, userAgent, maxArchiveBytes, countRequest: () => { requests++; },
      });
      if (fallback?.source) {
        return {
          ...fallback.source,
          repoUrl: `https://github.com/${owner}/${repo}`,
          baseCommit: /^[0-9a-f]{40}$/i.test(branch) ? branch.toLowerCase() : "",
          license,
          requests: () => requests,
        };
      }
      if (fallback?.tooLarge) {
        throw new SourceError(
          `${err.message} Public archive fallback stopped because the ZIP exceeds ${Math.round(maxArchiveBytes / 1048576)} MB.`,
          "github",
        );
      }
    }
    throw err;
  }

  const sha = tree.sha;
  const files = (tree.tree || []).filter((n) => n.type === "blob").map((n) => ({ path: n.path, size: n.size || 0 }));

  return {
    kind: "github",
    label: `${owner}/${repo}@${branch}`,
    repoUrl: `https://github.com/${owner}/${repo}`,
    baseCommit: /^[0-9a-f]{40}$/i.test(branch) ? branch.toLowerCase() : "",
    license,
    files,
    truncated: Boolean(tree.truncated),
    requests: () => requests,
    async read(path) {
      requests++;
      const encoded = path.split("/").map(encodeURIComponent).join("/");
      const target = token
        ? `https://api.github.com/repos/${owner}/${repo}/contents/${encoded}?ref=${sha}`
        : `https://raw.githubusercontent.com/${owner}/${repo}/${sha}/${encoded}`;
      const h = { "User-Agent": userAgent };
      if (token) {
        h.Authorization = `Bearer ${token}`;
        h.Accept = "application/vnd.github.raw+json";
      }
      let res;
      try {
        res = await fetchImpl(target, { headers: h });
      } catch (err) {
        throw new SourceError(`Could not fetch ${path}: ${err.message}`, "network");
      }
      if (!res.ok) throw new SourceError(explain(res.status, `File ${path}`, Boolean(token), res.headers), "github");
      return res.text();
    },
  };
}

/** Resolve the full 40-character commit hash for a GitHub repository ref without mutating request counters on openGithubSource. */
export async function resolveCommitSha({ url, ref = "HEAD", token = "", fetchImpl = fetch, userAgent = "kode-factory-worker" }) {
  const { owner, repo } = parseRepoUrl(url);
  const headers = { "User-Agent": userAgent, Accept: "application/vnd.github+json" };
  if (token) headers.Authorization = `Bearer ${token}`;
  const cleanRef = String(ref || "").trim() || "HEAD";
  if (/^[0-9a-f]{40}$/i.test(cleanRef)) return cleanRef.toLowerCase();
  try {
    const res = await fetchImpl(`https://api.github.com/repos/${owner}/${repo}/commits/${encodeURIComponent(cleanRef)}`, { headers });
    if (!res.ok) return "";
    const data = await res.json();
    return /^[0-9a-f]{40}$/i.test(data?.sha || "") ? data.sha.toLowerCase() : "";
  } catch {
    return "";
  }
}
