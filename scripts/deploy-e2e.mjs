// End to end, against a running `npm run dev` (EVE_MODEL=deterministic, the fake Vercel CLI and placeholder
// credentials: see README "Demo"). Asks EVE in a room to build, verify and deploy a preview; then, in the same thread,
// to fix the app and redeploy; then a person deploys the fixed artifact themselves through the same capability.
// Checks the records, the room, and that no credential value reached anything stored or any guest machine.
// Usage: node scripts/deploy-e2e.mjs [http://localhost:3000]
import { readFileSync } from "node:fs";
import { createClient } from "@feltdb/feltkit/client";
import { api } from "../feltkit/_generated/api.ts";

const url = process.argv[2] ?? "http://localhost:3000";
const SECRETS = (process.env.E2E_SECRETS ?? "placeholder-vercel-token-1234,placeholder-feltdb-token-5678").split(",");
const ask = "Build the launch countdown as a FeltKit app, verify it, and deploy a preview.";
const followUp = "The navigation is broken on mobile. Fix it and redeploy.";
const failures = [];
const expect = (ok, what) => { console.log(`${ok ? "✓" : "✗"} ${what}`); if (!ok) failures.push(what); };

const ada = createClient({ url, session: "bearer" });
await ada.signInAsDevUser("ada");
const ws = await ada.createTenant(`Deploy ${new Date().toISOString().slice(11, 19)}`);
await ada.mutation(api.me.ensure, {});
// What an admin's session does on entering a workspace (src/Foundry.tsx useEnsureEve).
await ada.eve("eve").activate();
for (const [id, role] of [["component:fleet", "fleet"], ["component:deployer", "deployer"]]) await ada.addMember(id, role);
await ada.mutation(api.foundry.enable, {});
const targetId = await ada.mutation(api.deploy.addTarget, { name: "Launch site", platform: "vercel", projectId: "prj_demo", orgId: "team_demo", allowProduction: false });
const general = (await ada.query(api.channels.list, {})).find((c) => c.name === "general");

async function askEve(client, text, rootId) {
  const { id: messageId } = await client.mutation(api.messages.send, { channelId: general.id, text: `@eve ${text}`, ...(rootId ? { rootId } : {}) });
  const o = (await client.query(api.foundry.list, {})).find((x) => x.messageId === messageId);
  const { text: message } = await client.mutation(api.foundry.claim, { id: o.id });
  const { sessionId } = await client.eve("eve").start(`Objective ${o.id}: ${message}`);
  await client.mutation(api.foundry.attachSession, { id: o.id, sessionId });
  const t0 = Date.now();
  let d;
  do { await new Promise((r) => setTimeout(r, 1000)); d = await client.query(api.foundry.detail, { id: o.id }); } while (d.objective.status === "running" && Date.now() - t0 < 600_000);
  console.log(`  objective ${o.id}: ${d.objective.status} in ${Math.round((Date.now() - t0) / 1000)} s: ${d.objective.summary}`);
  return { messageId, objective: d };
}

console.log(`workspace ${ws.id}`);
const first = await askEve(ada, ask);
expect(first.objective.objective.status === "accomplished", "EVE built, verified and deployed a preview");
let deps = await ada.query(api.deploy.history, {});
const d1 = deps.find((d) => d.sourceTaskId === first.objective.tasks[0]?.id);
expect(d1?.status === "ready" && /^https:\/\/.+\.vercel\.app$/.test(d1.url ?? ""), `deployment ready with the provider's URL (${d1?.url})`);
expect(Boolean(d1?.providerDeploymentId) && d1?.initiatedBy.type === "eve", `provider deployment id ${d1?.providerDeploymentId}, initiated by EVE`);
const rec1 = await ada.query(api.deploy.detail, { id: d1.deploymentId });
expect(rec1.initiatedBy.onBehalfOf?.id?.endsWith("ada") && Boolean(rec1.authorization.grantRef), `EVE acted for ${rec1.initiatedBy.onBehalfOf?.id} under grant ${rec1.authorization.grantRef}`);
expect(rec1.operation.feltkit.startsWith("@feltdb/feltkit 0.5.4: feltkit deploy --target vercel; feltkit vercel deploy"), `FeltKit's own deployment ran: ${rec1.operation.feltkit}`);
expect(rec1.source.files.length === 5 && rec1.source.digest.length === 64, `source artifact: ${rec1.source.files.length} files, digest ${rec1.source.digest.slice(0, 12)}`);

const second = await askEve(ada, followUp, first.messageId);
expect(second.objective.objective.follows === first.objective.objective.id, "the follow-up builds on the first objective");
expect(second.objective.objective.status === "accomplished", "EVE fixed, verified and redeployed");
deps = await ada.query(api.deploy.history, {});
const d2 = deps.find((d) => d.sourceTaskId === second.objective.tasks[0]?.id);
expect(d2?.status === "ready" && d2.url !== d1.url && d2.sourceDigest !== d1.sourceDigest, `a new preview from a new artifact: ${d2?.url}`);
const fixed = second.objective.artifacts.find((a) => a.path === "src/main.tsx");
expect(/flexWrap: "wrap"/.test(fixed?.text ?? ""), "the redeployed source has the navigation fix");

// A person deploys through the same capability: the fixed artifact, again as a preview.
const human = await ada.action(api.deploy.preview, { taskId: second.objective.tasks[0].id, targetId });
expect(human.status === "ready" && human.initiatedBy.type === "human" && human.sourceDigest === d2.sourceDigest, `a person deployed the same artifact through the same capability: ${human.url}`);

// The room: requests, deployments and what Vercel answered, in the thread.
const thread = await ada.query(api.messages.thread, { rootId: first.messageId });
const said = thread.replies.map((r) => `@${r.author.handle}: ${r.text.split("\n")[0]}`);
for (const s of said) console.log(`  ${s}`);
expect(said.some((s) => s.startsWith("@deploy: ✅ Preview ready on Launch site (Vercel): https://")), "the result is published in the room's thread by @deploy");

// A guest's EVE cannot deploy: EVE works under the guest's grant, which holds no deploy capability.
const grace = createClient({ url, session: "bearer" });
await grace.signInAsDevUser("grace");
const invitation = await ada.invite({ email: "grace@example.com", role: "guest", send: false });
await grace.acceptInvitation(new URL(invitation.link).hash.split("=")[1]);
await grace.mutation(api.me.ensure, {});
const graceId = (await grace.query(api.me.get, {})).participant.id;
await ada.mutation(api.channels.addMembers, { channelId: general.id, participantIds: [graceId] });
const before = (await ada.query(api.deploy.history, {})).length;
const guest = await askEve(grace, ask);
expect(guest.objective.objective.status === "incomplete" && /deploy_targets was refused/.test(guest.objective.objective.summary ?? ""), `a guest's EVE built and verified, but its deploy call was refused: ${String(guest.objective.objective.summary).slice(0, 120)}`);
expect((await ada.query(api.deploy.history, {})).length === before, "nothing was deployed or recorded for the guest");

// Revoking the target stops the next deployment, for everyone.
await ada.mutation(api.deploy.revokeTarget, { id: targetId });
const after = await ada.action(api.deploy.preview, { taskId: first.objective.tasks[0].id, targetId }).catch((e) => e);
expect(after?.code === "FAILED_PRECONDITION" && /revoked/.test(after.message), "a revoked target refuses new deployments");

// Credentials: the fake CLI saw the token in its environment only; nothing stored holds a credential value.
const calls = readFileSync(new URL("./fake-vercel/calls.log", import.meta.url), "utf8");
expect(!SECRETS.some((v) => calls.includes(v)) && /deploy token:set/.test(calls), "the Vercel CLI got the token in its environment, never on its command line");
const stored = JSON.stringify([first.objective, second.objective, rec1, await ada.query(api.deploy.detail, { id: d2.deploymentId }), thread]);
expect(!SECRETS.some((v) => stored.includes(v)), "no credential value in objectives, machines' files, deployment records, logs or messages");

console.log(failures.length ? `\n${failures.length} check(s) failed` : "\nall checks passed");
process.exit(failures.length ? 1 : 0);
