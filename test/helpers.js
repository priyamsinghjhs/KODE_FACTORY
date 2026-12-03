// Shared test helpers: a real ZIP writer and a scripted Workers AI binding.

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();
function crc32(bytes) {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

async function deflateRaw(bytes) {
  const stream = new Blob([bytes]).stream().pipeThrough(new CompressionStream("deflate-raw"));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

/** files: {path: string|Uint8Array}. opts.deflate (default true). opts.lieAboutSize makes declared sizes wrong. */
export async function buildZip(files, { deflate = true, lieAboutSize = false } = {}) {
  const enc = new TextEncoder();
  const chunks = [];
  const central = [];
  let offset = 0;
  const push = (u8) => { chunks.push(u8); offset += u8.length; };
  for (const [name, content] of Object.entries(files)) {
    const data = typeof content === "string" ? enc.encode(content) : content;
    const nameBytes = enc.encode(name);
    const body = deflate ? await deflateRaw(data) : data;
    const method = deflate ? 8 : 0;
    const crc = crc32(data);
    const declared = lieAboutSize ? 10 : data.length;
    const local = new DataView(new ArrayBuffer(30));
    local.setUint32(0, 0x04034b50, true); local.setUint16(4, 20, true); local.setUint16(8, method, true);
    local.setUint32(14, crc, true); local.setUint32(18, body.length, true); local.setUint32(22, declared, true);
    local.setUint16(26, nameBytes.length, true);
    const localOffset = offset;
    push(new Uint8Array(local.buffer)); push(nameBytes); push(body);
    const cen = new DataView(new ArrayBuffer(46));
    cen.setUint32(0, 0x02014b50, true); cen.setUint16(4, 20, true); cen.setUint16(6, 20, true); cen.setUint16(10, method, true);
    cen.setUint32(16, crc, true); cen.setUint32(20, body.length, true); cen.setUint32(24, declared, true);
    cen.setUint16(28, nameBytes.length, true); cen.setUint32(42, localOffset, true);
    central.push(new Uint8Array(cen.buffer), nameBytes);
  }
  const cdStart = offset;
  for (const c of central) push(c);
  const eocd = new DataView(new ArrayBuffer(22));
  const count = Object.keys(files).length;
  eocd.setUint32(0, 0x06054b50, true); eocd.setUint16(8, count, true); eocd.setUint16(10, count, true);
  eocd.setUint32(12, offset - cdStart, true); eocd.setUint32(16, cdStart, true);
  push(new Uint8Array(eocd.buffer));
  const out = new Uint8Array(offset);
  let at = 0;
  for (const c of chunks) { out.set(c, at); at += c.length; }
  return out;
}

export const SPEC = {
  task_id: "TASK-1", title: "Add clamp", category: "utility", problem_statement: "Add a clamp helper to calc.",
  target_modules: ["calc/core.py"],
  acceptance_criteria: [{ cid: "AC-1", description: "clamp returns the value inside bounds." }, { cid: "AC-2", description: "clamp raises ValueError when lo > hi." }],
};
export const TESTS = {
  "tests/test_clamp.py": "# AC-1\ndef test_inside():\n    assert clamp(5, 0, 10) == 5\n\n# AC-2\ndef test_bad_bounds():\n    pass\n",
};
export const SOLUTION = {
  "calc/core.py": { edits: [{ find: "def add(a, b):\n    return a + b\n", replace: "def add(a, b):\n    return a + b\n\n\ndef clamp(v, lo, hi):\n    if lo > hi:\n        raise ValueError('bad bounds')\n    return max(lo, min(v, hi))\n" }] },
};
export const REPO = { "calc/__init__.py": "", "calc/core.py": "def add(a, b):\n    return a + b\n" };

/**
 * A fake `env.AI`. `handlers` maps a role to a function(callIndex, messages) => object|string, or an Error to throw.
 * The role is detected from the system prompt. `calls` records every request.
 */
export function fakeAi(handlers = {}) {
  const calls = [];
  const counts = {};
  const roleOf = (sys) => {
    if (/pick which source files/i.test(sys)) return "locator";
    if (/design one realistic/i.test(sys)) return "architect";
    if (/runnable automated tests/i.test(sys)) return "qa_author";
    if (/minimal reference implementation/i.test(sys)) return "ref_swe";
    if (/fix problems/i.test(sys)) return "repair";
    if (/calculator/i.test(sys)) return "selftest";
    return "unknown";
  };
  const defaults = {
    architect: () => SPEC,
    qa_author: () => ({ files: { "tests/test_clamp.py": TESTS["tests/test_clamp.py"].replace("    pass", "    assert True") } }),
    ref_swe: () => ({ files: SOLUTION }),
    selftest: () => ({ answer: 42 }),
    locator: (_, messages) => ({ files: [] }),
  };
  return {
    calls,
    async run(model, params) {
      const role = roleOf(params.messages[0].content);
      const n = (counts[role] = (counts[role] || 0) + 1);
      calls.push({ model, role, params, n });
      const handler = handlers[role] || defaults[role];
      if (!handler) throw new Error(`no fake handler for role ${role}`);
      const value = handler(n, params.messages, model);
      if (value instanceof Error) throw value;
      const text = typeof value === "string" ? value : JSON.stringify(value);
      return { response: text, usage: { prompt_tokens: Math.ceil(params.messages.map((m) => m.content).join("").length / 3.2), completion_tokens: Math.ceil(text.length / 3.2) } };
    },
  };
}

export const noSleep = () => Promise.resolve();
