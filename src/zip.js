// Dependency-free ZIP reader for Workers. It reads only the central directory (the file list), then
// inflates single entries on demand, so a 50 MB archive with 20,000 files costs almost nothing until a
// file is actually needed. Uses the platform DecompressionStream("deflate-raw").

const EOCD_SIG = 0x06054b50;
const CEN_SIG = 0x02014b50;
const LOC_SIG = 0x04034b50;
// Files that sit at the top of a repository; if they appear directly inside the only folder, that folder is a wrapper.
const ROOT_MARKERS = /^(README(\.[a-z]+)?|LICENSE|package\.json|pyproject\.toml|setup\.py|requirements\.txt|go\.mod|Cargo\.toml|pom\.xml|build\.gradle|Gemfile|composer\.json|Makefile|\.gitignore)$/i;

export class ZipError extends Error {}

/** Normalise an archive path; returns null for anything unsafe or not a file. */
export function safeArchivePath(name) {
  if (!name || name.endsWith("/")) return null;
  if (name.includes("\\") || name.includes("\0") || name.startsWith("/") || /^[A-Za-z]:/.test(name)) return null;
  const parts = name.split("/");
  if (parts.some((p) => p === ".." || p === "")) return null;
  return parts.join("/");
}

export function readZipIndex(input) {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (bytes.length < 22) throw new ZipError("This file is too small to be a ZIP archive.");

  let eocd = -1;
  const lowest = Math.max(0, bytes.length - 22 - 65535);
  for (let i = bytes.length - 22; i >= lowest; i--) {
    if (view.getUint32(i, true) === EOCD_SIG) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new ZipError("Not a valid ZIP archive (no end-of-archive record).");

  const total = view.getUint16(eocd + 10, true);
  const cdSize = view.getUint32(eocd + 12, true);
  const cdOffset = view.getUint32(eocd + 16, true);
  if (total === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) {
    throw new ZipError("ZIP64 archives (more than 65,535 files or 4 GB) are not supported. Use the GitHub URL option instead.");
  }
  if (cdOffset + cdSize > bytes.length) throw new ZipError("The ZIP archive is truncated or corrupt.");

  const decoder = new TextDecoder("utf-8");
  const entries = [];
  let p = cdOffset;
  for (let n = 0; n < total; n++) {
    if (p + 46 > bytes.length || view.getUint32(p, true) !== CEN_SIG) throw new ZipError("Corrupt ZIP directory.");
    const flags = view.getUint16(p + 8, true);
    const method = view.getUint16(p + 10, true);
    const compSize = view.getUint32(p + 20, true);
    const size = view.getUint32(p + 24, true);
    const nameLen = view.getUint16(p + 28, true);
    const extraLen = view.getUint16(p + 30, true);
    const commentLen = view.getUint16(p + 32, true);
    const offset = view.getUint32(p + 42, true);
    const name = decoder.decode(bytes.subarray(p + 46, p + 46 + nameLen));
    p += 46 + nameLen + extraLen + commentLen;
    const path = safeArchivePath(name);
    if (path) entries.push({ path, size, compSize, method, offset, encrypted: (flags & 1) === 1 });
  }

  // Archives made by "Download ZIP" or "Compress folder" wrap everything in one folder (repo-main/, myproject/).
  // Strip it only when it really looks like a wrapper, never when it is a genuine top-level package such as src/.
  if (entries.length && entries.every((e) => e.path.includes("/"))) {
    const wrapper = entries[0].path.split("/")[0];
    const prefix = wrapper + "/";
    if (entries.every((e) => e.path.startsWith(prefix))) {
      const looksLikeArchiveName = /-(main|master|develop|dev|trunk)$|-[0-9a-f]{7,40}$|-v?\d+(\.\d+)*$/.test(wrapper);
      const hasRootMarker = entries.some((e) => ROOT_MARKERS.test(e.path.slice(prefix.length)));
      if (looksLikeArchiveName || hasRootMarker) for (const e of entries) e.path = e.path.slice(prefix.length);
    }
  }

  async function read(entry, maxBytes = 1_000_000) {
    if (entry.encrypted) throw new ZipError(`${entry.path} is encrypted.`);
    if (entry.size > maxBytes) throw new ZipError(`${entry.path} is larger than ${maxBytes} bytes.`);
    if (view.getUint32(entry.offset, true) !== LOC_SIG) throw new ZipError(`Corrupt entry header for ${entry.path}.`);
    const start = entry.offset + 30 + view.getUint16(entry.offset + 26, true) + view.getUint16(entry.offset + 28, true);
    const data = bytes.subarray(start, start + entry.compSize);
    if (entry.method === 0) return data.slice();
    if (entry.method !== 8) throw new ZipError(`Unsupported compression method ${entry.method} for ${entry.path}.`);
    // Stream the inflate and stop at maxBytes: the declared size in a ZIP can be a lie (zip bomb).
    const reader = new Blob([data]).stream().pipeThrough(new DecompressionStream("deflate-raw")).getReader();
    const chunks = [];
    let got = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      got += value.length;
      if (got > maxBytes) {
        await reader.cancel();
        throw new ZipError(`${entry.path} expands to more than ${maxBytes} bytes.`);
      }
      chunks.push(value);
    }
    const out = new Uint8Array(got);
    let at = 0;
    for (const c of chunks) {
      out.set(c, at);
      at += c.length;
    }
    return out;
  }

  return { entries, read };
}
