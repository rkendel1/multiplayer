// Drives one EVE Foundry objective end to end against a running `feltkit dev`, as the development user Ada:
// a workspace, EVE and the fleet added to it, the sample objective, EVE's session, then the recorded outcome.
// Usage: node scripts/foundry-run.mjs [http://localhost:3000]
import { createClient } from "@feltdb/feltkit/client";
import { api } from "../feltkit/_generated/api.ts";

export const SAMPLE =
  "Produce a POSIX shell script add.sh that adds two integer arguments and prints the sum. First write findings.md describing the interface, including a negative number. Then implement add.sh using only that file as input. Then validate by executing the script for 2 40, 0 0, and -3 5, and write validation.md with the observed lines.";

const url = process.argv[2] ?? "http://localhost:3000";
const client = createClient({ url, session: "bearer" });
await client.signInAsDevUser("ada");
const ws = await client.createTenant(`Foundry ${new Date().toISOString().slice(11, 19)}`);
await client.mutation(api.me.ensure, {});
await client.eve("eve").activate();
await client.addMember("component:fleet", "fleet");
const { id } = await client.mutation(api.foundry.start, { text: SAMPLE });
const { sessionId } = await client.eve("eve").start(`Objective ${id}: ${SAMPLE}`);
await client.mutation(api.foundry.attachSession, { id, sessionId });
console.log(`workspace ${ws.id}, objective ${id}, EVE session ${sessionId}`);
const t0 = Date.now();
let d;
while (Date.now() - t0 < 300_000) {
  d = await client.query(api.foundry.detail, { id });
  if (d.objective.status !== "running") break;
  await new Promise((r) => setTimeout(r, 1000));
}
console.log(`status ${d.objective.status} accomplished=${d.objective.accomplished} in ${Math.round((Date.now() - t0) / 1000)} s`);
console.log(`summary: ${d.objective.summary}`);
for (const m of d.machines) console.log(`machine ${m.id} ${m.role} ${m.status} boot ${m.bootMs} ms ${m.uname ?? ""} ${m.error ?? ""}`);
for (const t of d.tasks) console.log(`task ${t.role} ${t.engine} ${t.status} files=${t.files.join(",")} review=${t.review?.notes ?? ""} ${t.error ?? ""}`);
for (const c of d.checks) console.log(`check $ ${c.command} → ${c.exitCode} ${JSON.stringify(c.stdout)}`);
for (const a of d.artifacts) console.log(`artifact ${a.path} ${a.bytes} B sha256 ${a.sha256.slice(0, 12)}`);
console.log(`journal: ${d.journal.length} entries`);
process.exit(d.objective.status === "accomplished" ? 0 : 1);
