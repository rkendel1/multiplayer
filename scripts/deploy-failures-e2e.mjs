// The failure paths, end to end, against a running `npm run dev` with the fake Vercel CLI and a short deploy timeout
// (DEPLOYER_DEPLOY_TIMEOUT_MS=8000): a build Vercel rejects, and a deployment cut off after Vercel accepted it
// (unknown), which refuses a blind redeploy and is reconciled against Vercel (`vercel inspect`).
// Usage: node scripts/deploy-failures-e2e.mjs [http://localhost:3000]
import { rmSync, writeFileSync } from "node:fs";
import { createClient } from "@feltdb/feltkit/client";
import { api } from "../feltkit/_generated/api.ts";

const url = process.argv[2] ?? "http://localhost:3000";
const fake = (name) => new URL(`./fake-vercel/${name}`, import.meta.url);
const failures = [];
const expect = (ok, what) => { console.log(`${ok ? "✓" : "✗"} ${what}`); if (!ok) failures.push(what); };

const ada = createClient({ url, session: "bearer" });
await ada.signInAsDevUser("ada");
await ada.createTenant(`Failures ${new Date().toISOString().slice(11, 19)}`);
await ada.mutation(api.me.ensure, {});
await ada.eve("eve").activate();
for (const [id, role] of [["component:fleet", "fleet"], ["component:deployer", "deployer"]]) await ada.addMember(id, role);
await ada.mutation(api.foundry.enable, {});
const targetId = await ada.mutation(api.deploy.addTarget, { name: "Launch site", platform: "vercel", projectId: "prj_demo", orgId: "team_demo", allowProduction: false });
const general = (await ada.query(api.channels.list, {})).find((c) => c.name === "general");

writeFileSync(fake("fail"), "");
try {
  const { id: messageId } = await ada.mutation(api.messages.send, { channelId: general.id, text: "@eve Build the launch countdown as a FeltKit app, verify it, and deploy a preview." });
  const o = (await ada.query(api.foundry.list, {})).find((x) => x.messageId === messageId);
  const { text } = await ada.mutation(api.foundry.claim, { id: o.id });
  const { sessionId } = await ada.eve("eve").start(`Objective ${o.id}: ${text}`);
  await ada.mutation(api.foundry.attachSession, { id: o.id, sessionId });
  let d;
  do { await new Promise((r) => setTimeout(r, 1000)); d = await ada.query(api.foundry.detail, { id: o.id }); } while (d.objective.status === "running");
  expect(d.objective.status === "incomplete" && /did not succeed: failed/.test(d.objective.summary), `EVE does not claim success: ${d.objective.summary.slice(0, 160)}`);
  const [failed] = await ada.query(api.deploy.history, {});
  expect(failed.status === "failed" && /npm run build/.test(failed.failure?.message ?? ""), `the provider's error is preserved: ${failed.failure?.code}: ${failed.failure?.message.split("\n").pop()}`);
  const thread = await ada.query(api.messages.thread, { rootId: messageId });
  expect(thread.replies.some((r) => r.author.handle === "deploy" && r.text.startsWith("❌")), "the failure is published in the thread");

  // Cut off after Vercel accepted it: unknown, never retried blindly, reconciled against Vercel.
  rmSync(fake("fail"));
  writeFileSync(fake("hang"), "");
  const task = d.tasks[0].id;
  const cut = await ada.action(api.deploy.preview, { taskId: task, targetId });
  expect(cut.status === "unknown" && cut.failure?.code === "OUTCOME_UNKNOWN", `a cut-off deployment is unknown, not failed or ready (${cut.status})`);
  const again = await ada.action(api.deploy.preview, { taskId: task, targetId }).catch((e) => e);
  expect(again?.code === "FAILED_PRECONDITION" && /unknown outcome/.test(again.message), "deploying the same artifact again is refused until it is reconciled");
  rmSync(fake("hang"));
  const record = await ada.query(api.deploy.detail, { id: cut.deploymentId });
  expect(Boolean(record.providerDeploymentId), `the provider's deployment id was kept for reconciling (${record.providerDeploymentId})`);
  await ada.mutation(api.deploy.reconcile, { id: cut.deploymentId });
  let settled;
  do { await new Promise((r) => setTimeout(r, 500)); settled = await ada.query(api.deploy.deployment, { id: cut.deploymentId }); } while (settled.status === "unknown" && !(await ada.query(api.deploy.detail, { id: cut.deploymentId })).reconciledAt);
  expect(settled.status === "ready" && /vercel\.app/.test(settled.url ?? ""), `reconciled against Vercel: ${settled.status} ${settled.url}`);
} finally {
  rmSync(fake("fail"), { force: true });
  rmSync(fake("hang"), { force: true });
}
console.log(failures.length ? `\n${failures.length} check(s) failed` : "\nall checks passed");
process.exit(failures.length ? 1 : 0);
