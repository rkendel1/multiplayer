// Asks EVE in a room, end to end, against a running `npm run dev`, as the development user Ada: a new workspace
// (EVE and the fleet added, as an admin's session does), `@eve <example>` in #general, the hand-over to EVE under
// Ada's grant, then what was recorded and what EVE said in the thread.
// Usage: node scripts/foundry-run.mjs [http://localhost:3000]
import { createClient } from "@feltdb/feltkit/client";
import { api } from "../feltkit/_generated/api.ts";

export const SAMPLE =
  "Produce a POSIX shell script add.sh that adds two integer arguments and prints the sum. First write findings.md describing the interface, including a negative number. Then implement add.sh using only that file as input. Then validate by executing the script for 2 40, 0 0, and -3 5, and write validation.md with the observed lines.";

const url = process.argv[2] ?? "http://localhost:3000";
const client = createClient({ url, session: "bearer" });
await client.signInAsDevUser("ada");
const ws = await client.createTenant(`EVE ${new Date().toISOString().slice(11, 19)}`);
await client.mutation(api.me.ensure, {});
await client.eve("eve").activate();
await client.addMember("component:fleet", "fleet");
await client.mutation(api.foundry.enable, {});
const general = (await client.query(api.channels.list, {})).find((c) => c.name === "general");
const { id: messageId } = await client.mutation(api.messages.send, { channelId: general.id, text: `@eve ${SAMPLE}` });
const { id } = (await client.query(api.foundry.list, {})).find((o) => o.messageId === messageId);
const { text } = await client.mutation(api.foundry.claim, { id });
const { sessionId } = await client.eve("eve").start(`Objective ${id}: ${text}`);
await client.mutation(api.foundry.attachSession, { id, sessionId });
console.log(`workspace ${ws.id}, #general message ${messageId}, objective ${id}, EVE session ${sessionId}`);
const t0 = Date.now();
let d;
while (Date.now() - t0 < 300_000) {
  d = await client.query(api.foundry.detail, { id });
  if (d.objective.status !== "running") break;
  await new Promise((r) => setTimeout(r, 1000));
}
console.log(`status ${d.objective.status} accomplished=${d.objective.accomplished} in ${Math.round((Date.now() - t0) / 1000)} s`);
for (const m of d.machines) console.log(`machine ${m.id} ${m.role} ${m.status} boot ${m.bootMs} ms ${m.uname ?? ""} ${m.error ?? ""}`);
for (const t of d.tasks) console.log(`task ${t.role} ${t.engine} ${t.status} files=${t.files.join(",")} review=${t.review?.notes ?? ""} ${t.error ?? ""}`);
for (const c of d.checks) console.log(`check $ ${c.command} → ${c.exitCode} ${JSON.stringify(c.stdout)}`);
for (const a of d.artifacts) console.log(`artifact ${a.path} ${a.bytes} B sha256 ${a.sha256.slice(0, 12)}`);
const thread = await client.query(api.messages.thread, { rootId: messageId });
for (const r of thread.replies) console.log(`thread @${r.author.handle}: ${r.text}`);
process.exit(d.objective.status === "accomplished" ? 0 : 1);
