import { ZipError, readZipIndex } from "./zip.js";

export class SourceError extends Error {
  constructor(message, kind = "source") {
    super(message);
    this.kind = kind;
  }
}

/** Wrap an uploaded ZIP as a repository source. Only the file list is parsed up front. */
export function openZipSource(buffer, { label = "uploaded.zip", maxFileBytes = 1_000_000 } = {}) {
  let index;
  try {
    index = readZipIndex(buffer);
  } catch (err) {
    if (err instanceof ZipError) throw new SourceError(err.message, "zip");
    throw err;
  }
  const byPath = new Map();
  for (const entry of index.entries) byPath.set(entry.path, entry);
  const decoder = new TextDecoder("utf-8", { fatal: false });
  return {
    kind: "zip",
    label,
    files: [...byPath.values()].map((e) => ({ path: e.path, size: e.size })),
    truncated: false,
    cheapRead: true, // reading costs no network requests, so ranking can look inside files
    requests: () => 0,
    async read(path) {
      const entry = byPath.get(path);
      if (!entry) throw new SourceError(`${path} is not in the archive.`, "zip");
      try {
        return decoder.decode(await index.read(entry, maxFileBytes));
      } catch (err) {
        if (err instanceof ZipError) throw new SourceError(err.message, "zip");
        throw err;
      }
    },
  };
}
