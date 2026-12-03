// Opt-in stress run:  node test/stress.mjs   (not part of `npm test`)
import { randomBytes } from "node:crypto";
import worker from "../src/index.js";
import { buildZip, fakeAi } from "./helpers.js";

const FILES = Number(process.env.FILES || 12000), KB = Number(process.env.KB || 2);
const files = {};
for (let i = 0; i < FILES; i++) files[`services/svc${i % 150}/mod${i}.py`] = `def f${i}():\n    return ${i}\n# ${randomBytes(KB * 750).toString("base64")}\n`;
files["billing/refund_service.py"] = "def refund(order):\n    return order\n";
files["billing/invoice.py"] = "def invoice(order):\n    return order\n";
const zip = await buildZip(files);
console.log(`ZIP: ${FILES + 2} files, ${(zip.length / 1048576).toFixed(1)} MB`);

const ai = fakeAi({
  locator: () => ({ files: ["billing/refund_service.py"] }),
  ref_swe: () => ({ files: { "billing/refund_service.py": { edits: [{ find: "return order", replace: "return order * 2" }] } } }),
});
const form = new FormData();
form.append("feature", "Add partial refunds to invoices in billing"); form.append("provider", "workers-ai"); form.append("consent", "1");
form.append("file", new Blob([zip]), "big.zip");
const before = process.memoryUsage().rss, cpu = process.cpuUsage(), t = Date.now();
const res = await worker.fetch(new Request("https://x.test/api/generate", { method: "POST", body: form }), { AI: ai, MAX_ZIP_MB: "40" }, { waitUntil() {} });
const events = (await res.text()).trim().split("\n").map((l) => JSON.parse(l));
const last = events.at(-1);
const c = process.cpuUsage(cpu);
console.log(`status=${res.status} final=${last.type} ${last.type === "error" ? last.message : last.result.audit.status}`);
console.log(`wall ${Date.now() - t} ms, CPU ${((c.user + c.system) / 1000).toFixed(0)} ms, RSS growth ${((process.memoryUsage().rss - before) / 1048576).toFixed(0)} MB`);
if (last.type === "result") {
  const r = last.result.audit.repository;
  console.log(`files_total=${r.files_total} selected=${r.selected.length} locator=${r.locator}`);
  console.log(`max prompt chars: ${Math.max(...ai.calls.map((x) => x.params.messages.reduce((n, m) => n + m.content.length, 0)))}`);
}
