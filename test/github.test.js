import assert from "node:assert/strict";
import { test } from "node:test";
import { SourceError, openGithubSource, parseRepoUrl } from "../src/github.js";
import { buildZip } from "./helpers.js";

function mockGithub({ files, defaultBranch = "main", truncated = false, status = {}, sha = "abc123" }) {
  const calls = [];
  const impl = async (url, init = {}) => {
    calls.push({ url, headers: init.headers || {} });
    const u = new URL(url);
    const respond = (body, code = 200, headers = {}) => new Response(typeof body === "string" ? body : JSON.stringify(body), { status: code, headers });
    if (status.api && u.hostname === "api.github.com" && !u.pathname.includes("/contents/")) return respond({ message: "x" }, status.api, status.headers);
    if (u.hostname === "api.github.com" && /^\/repos\/[^/]+\/[^/]+$/.test(u.pathname)) return respond({ default_branch: defaultBranch });
    if (u.pathname.includes("/git/trees/")) return respond({ sha, truncated, tree: Object.entries(files).map(([path, text]) => ({ path, type: "blob", size: text.length })).concat([{ path: "src", type: "tree" }]) });
    if (u.hostname === "raw.githubusercontent.com") {
      const path = decodeURIComponent(u.pathname.split("/").slice(4).join("/"));
      return path in files ? respond(files[path]) : respond("nope", 404);
    }
    if (u.pathname.includes("/contents/")) {
      const path = decodeURIComponent(u.pathname.split("/contents/")[1]);
      return path in files ? respond(files[path]) : respond("nope", 404);
    }
    return respond("?", 500);
  };
  impl.calls = calls;
  return impl;
}

test("github: URL parsing accepts github.com repos only", () => {
  assert.deepEqual(parseRepoUrl("https://github.com/acme/widgets"), { owner: "acme", repo: "widgets" });
  assert.deepEqual(parseRepoUrl("https://github.com/acme/widgets.git/"), { owner: "acme", repo: "widgets" });
  assert.deepEqual(parseRepoUrl("https://github.com/acme/widgets/tree/main/src"), { owner: "acme", repo: "widgets" });
  for (const bad of ["http://github.com/a/b", "https://evil.com/a/b", "https://github.com/a", "not a url", "https://github.com/a/b%0Ac"]) {
    assert.throws(() => parseRepoUrl(bad), SourceError, bad);
  }
});

test("github: lists the whole tree with two requests and downloads nothing else", async () => {
  const f = mockGithub({ files: { "src/a.py": "A", "src/b.py": "B", "README.md": "# hi" } });
  const src = await openGithubSource({ url: "https://github.com/o/r", fetchImpl: f });
  assert.deepEqual(src.files.map((x) => x.path).sort(), ["README.md", "src/a.py", "src/b.py"]); // tree nodes are not files
  assert.equal(f.calls.length, 2);
  assert.equal(src.requests(), 2);
  assert.equal(await src.read("src/a.py"), "A");
  assert.equal(src.requests(), 3);
  assert.match(f.calls.at(-1).url, /^https:\/\/raw\.githubusercontent\.com\/o\/r\/abc123\/src\/a\.py$/); // pinned to the tree sha
});

test("github: an explicit branch skips the repo lookup; a token switches to the contents API", async () => {
  const f = mockGithub({ files: { "a.py": "A" } });
  const src = await openGithubSource({ url: "https://github.com/o/r", ref: "dev", token: "ghp_x", fetchImpl: f });
  assert.equal(f.calls.length, 1);
  assert.equal(f.calls[0].headers.Authorization, "Bearer ghp_x");
  await src.read("a.py");
  assert.match(f.calls.at(-1).url, /api\.github\.com\/repos\/o\/r\/contents\/a\.py\?ref=abc123/);
  assert.equal(f.calls.at(-1).headers.Authorization, "Bearer ghp_x");
});

test("github: truncated trees are flagged for huge repositories", async () => {
  const src = await openGithubSource({ url: "https://github.com/o/r", fetchImpl: mockGithub({ files: { "a.py": "A" }, truncated: true }) });
  assert.equal(src.truncated, true);
});

test("github: not found, bad token and rate limit give actionable messages", async () => {
  await assert.rejects(openGithubSource({ url: "https://github.com/o/r", fetchImpl: mockGithub({ files: {}, status: { api: 404 } }) }), /private.*token/);
  await assert.rejects(openGithubSource({ url: "https://github.com/o/r", token: "bad", fetchImpl: mockGithub({ files: {}, status: { api: 401 } }) }), /rejected the token/);
  const limited = mockGithub({ files: {}, status: { api: 403, headers: { "x-ratelimit-reset": "1800000000" } } });
  await assert.rejects(openGithubSource({ url: "https://github.com/o/r", fetchImpl: limited }), /rate limit.*token/i);
  const net = async () => { throw new Error("boom"); };
  await assert.rejects(openGithubSource({ url: "https://github.com/o/r", fetchImpl: net }), (e) => e.kind === "network");
});

test("github: reading a missing file is an error, paths are URL-encoded", async () => {
  const f = mockGithub({ files: { "dir with space/a b.py": "X" } });
  const src = await openGithubSource({ url: "https://github.com/o/r", fetchImpl: f });
  assert.equal(await src.read("dir with space/a b.py"), "X");
  await assert.rejects(src.read("missing.py"), /not found/);
});

test("github: rate-limited unauthenticated API falls back to public archive ZIP for free", async () => {
  const zip = await buildZip({ "r-main/src/app.py": "print('free')\n", "r-main/README.md": "# free\n" });
  const calls = [];
  const f = async (url) => {
    calls.push(String(url));
    if (String(url).startsWith("https://api.github.com/")) {
      return new Response(JSON.stringify({ message: "API rate limit exceeded" }), {
        status: 403,
        headers: { "x-ratelimit-reset": "1800000000" },
      });
    }
    if (String(url) === "https://github.com/o/r/archive/HEAD.zip") {
      return new Response(zip, { status: 200, headers: { "content-type": "application/zip" } });
    }
    return new Response("not found", { status: 404 });
  };

  const src = await openGithubSource({ url: "https://github.com/o/r", fetchImpl: f });
  assert.deepEqual(src.files.map((x) => x.path).sort(), ["README.md", "src/app.py"]);
  assert.equal(await src.read("src/app.py"), "print('free')\n");
  assert.equal(src.requests(), 2); // 1 failed api call + 1 archive download

  // Enforces maxArchiveBytes cap so huge repos cannot exhaust Worker memory
  await assert.rejects(
    openGithubSource({ url: "https://github.com/o/r", fetchImpl: f, maxArchiveBytes: 20 }),
    /exceeds/,
  );
});
