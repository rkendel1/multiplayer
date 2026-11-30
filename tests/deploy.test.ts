/**
 * Deploying, against real FeltDB and real authorization: one capability for people and EVE, its rules, and its
 * record. The deployer and the fleet are test principals acting as their components (their roles and workspace
 * membership), so the functions' rules are tested without running FeltKit's build or a platform. The deployer's own
 * run of FeltKit's deployment is covered end to end by scripts/deploy-e2e.mjs and scripts/deploy-failures-e2e.mjs.
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { api } from "../feltkit/_generated/api.js";
import { ADA, ALAN, GRACE, actor, joinAs, rejects, setup, wtest as test } from "./helpers.js";

const FLEET = { id: "component:fleet", type: "service" as const, displayName: "Fleet", roles: ["fleet"] };
const DEPLOYER = { id: "component:deployer", type: "service" as const, displayName: "Deployer", roles: ["deployer"] };
const act = (caller: any, fn: any, args: any): Promise<any> => caller.action(fn, args);
const sha = (text: string) => createHash("sha256").update(text).digest("hex");

const APP: Record<string, string> = {
  "package.json": JSON.stringify({ name: "demo", dependencies: { "@feltdb/feltkit": "0.5.4" } }),
  "feltkit/app.ts": `import { feltkit } from "@feltdb/feltkit";\nexport const app = feltkit({ name: "demo" });\n`,
  "index.html": "<!doctype html><div id=root></div>",
};

async function world() {
  const s = await setup();
  const by = await actor(s.t, s.ws, ADA);
  await s.t.tenancy!.addPrincipal(by, FLEET, "fleet");
  await s.t.tenancy!.addPrincipal(by, DEPLOYER, "deployer");
  const eveWorker = { id: `worker:eve-eve-${s.ws}`, type: "agent" as const, displayName: "EVE", roles: ["eve"] };
  await s.t.tenancy!.addPrincipal(by, eveWorker, "eve");
  await s.ada.mutation(api.foundry.enable, {});
  const fleet = s.t.as(FLEET as any, { tenant: s.ws });
  const deployer = s.t.as(DEPLOYER as any, { tenant: s.ws });
  const eve = s.t.as(eveWorker as any, { tenant: s.ws });
  return { ...s, fleet, deployer, eve };
}

/** Ask EVE in #general, then drive one task to `accepted` with a passing check, the fleet reporting `files`. */
async function verifiedTask(w: any, files: Record<string, string> = APP, opts: { accept?: boolean; check?: number; truncate?: boolean } = {}) {
  const { id: messageId } = await w.ada.mutation(api.messages.send, { channelId: w.general, text: "@eve build the demo app and deploy it" });
  const o = (await w.ada.query(api.foundry.list, {})).find((x: any) => x.messageId === messageId);
  await w.ada.mutation(api.foundry.claim, { id: o.id });
  let stop = false;
  const loop = (async () => {
    while (!stop) {
      const d = await w.fleet.query(api.foundry.detail, { id: o.id });
      for (const m of d.machines.filter((m: any) => m.status === "booting")) await w.fleet.mutation(api.reports.booted, { machineId: m.id, bootMs: 80, uname: "Linux aarch64" });
      for (const t of d.tasks.filter((t: any) => t.status === "running")) {
        await w.fleet.mutation(api.reports.taskDone, { taskId: t.id, ok: true, exitCode: 0, durationMs: 5, files: Object.entries(files).map(([path, text]) => ({ path, bytes: text.length, sha256: sha(text), text, truncated: Boolean(opts.truncate && path === "index.html") })) });
      }
      for (const c of d.checks.filter((c: any) => c.status === "running")) await w.fleet.mutation(api.reports.checked, { checkId: c.id, exitCode: opts.check ?? 0, stdout: "ok\n", stderr: "", durationMs: 2 });
      await new Promise((r) => setTimeout(r, 20));
    }
  })();
  try {
    const m = await act(w.ada, api.fleet.provision, { objectiveId: o.id, role: "implementation" });
    const run = await act(w.ada, api.fleet.run, { machineId: m.machineId, role: "implementation", instructions: "Write the demo FeltKit app.", requiredOutput: "package.json" });
    await act(w.ada, api.fleet.verify, { machineId: m.machineId, command: "test -f package.json" });
    if (opts.accept !== false) await w.ada.mutation(api.fleet.review, { taskId: run.taskId, decision: "accept", notes: "checked" });
    // The machine's work is done and captured: the fleet stops it (as the component does on release).
    await w.fleet.mutation(api.reports.stopped, { machineId: m.machineId });
    return { objectiveId: o.id, messageId, taskId: run.taskId as string };
  } finally {
    stop = true;
    await loop;
  }
}

/** The deployer, settling every requested deployment the way the platform answers. */
function fakeDeployer(w: any, answer: (d: any) => Record<string, unknown>) {
  let stop = false;
  const loop = (async () => {
    while (!stop) {
      for (const d of await w.ada.query(api.deploy.history, {})) {
        if (d.status !== "requested") continue;
        const m = await w.deployer.query(api.deploy.materials, { id: d.deploymentId });
        assert.ok(m.files.every((f: any) => sha(f.text) === f.sha256), "the deployer receives the captured files with their digests");
        await w.deployer.mutation(api.deploy.progress, { id: d.deploymentId, status: "validating", step: "build", feltkit: "0.5.4" });
        await w.deployer.mutation(api.deploy.progress, { id: d.deploymentId, status: "submitted", step: "feltkit vercel deploy" });
        await w.deployer.mutation(api.deploy.settle, { id: d.deploymentId, ...answer(d) });
      }
      await new Promise((r) => setTimeout(r, 20));
    }
  })();
  return async () => { stop = true; await loop; };
}

const READY = (d: any) => ({ status: "ready", url: `https://demo-${d.deploymentId}.vercel.app`, inspectorUrl: `https://vercel.com/acme/demo/dpl_${d.deploymentId}`, providerDeploymentId: `dpl_${d.deploymentId}` });

test("deploy: a person deploys a verified task to an authorized Vercel target; the room shows it and @deploy answers", async () => {
  const w = await world();
  try {
    const target = await w.ada.mutation(api.deploy.addTarget, { name: "Launch site", platform: "vercel", projectId: "prj_1", orgId: "team_1", allowProduction: false });
    assert.equal((await w.grace.query(api.deploy.targets, {}))[0].preferred, true, "Vercel is the preferred target");
    const v = await verifiedTask(w);
    assert.deepEqual(await w.grace.query(api.deploy.check, { taskId: v.taskId }), { deployable: true, digest: (await w.grace.query(api.deploy.check, { taskId: v.taskId })).digest, files: 3 });
    const stop = fakeDeployer(w, READY);
    let r;
    try { r = await act(w.grace, api.deploy.preview, { taskId: v.taskId, targetId: target }); } finally { await stop(); }
    assert.equal(r.status, "ready");
    assert.match(r.url, /^https:\/\/demo-.+\.vercel\.app$/);
    assert.equal(r.providerDeploymentId, `dpl_${r.deploymentId}`);
    assert.deepEqual(r.initiatedBy, { type: "human", id: "grace" });
    const rec: any = await w.ada.query(api.deploy.detail, { id: r.deploymentId });
    assert.equal(rec.source.taskId, v.taskId);
    assert.equal(rec.source.files.length, 3);
    assert.equal(rec.authorization.capability, "deploy.preview");
    assert.deepEqual(rec.operation.steps, ["build", "feltkit vercel deploy"]);
    assert.ok(rec.publishedAt && rec.completedAt && rec.submittedAt, "submitted, settled and published, with times");
    // In the room: Grace's announcement and @deploy's answer, in the request's thread, both carrying the deployment.
    const thread = await w.ada.query(api.messages.thread, { rootId: v.messageId });
    const mine = thread.replies.filter((m: any) => m.deploymentId === r.deploymentId);
    assert.deepEqual(mine.map((m: any) => m.author.handle), ["grace", "deploy"]);
    assert.match(mine[1].text, /Preview ready on Launch site \(Vercel\): https:\/\/demo-/);
    // EVE reads deployments as part of the objective, for follow-up work.
    const state = await w.ada.query(api.fleet.state, { objectiveId: v.objectiveId });
    assert.equal(state.deployments[0].url, r.url);
  } finally { await w.t.close(); }
});

test("deploy: who may deploy what — guests cannot, production needs deploy.production and a target that allows it", async () => {
  const w = await world();
  try {
    const target = await w.ada.mutation(api.deploy.addTarget, { name: "Launch site", platform: "vercel", projectId: "prj_1", orgId: "team_1", allowProduction: false });
    const v = await verifiedTask(w);
    const alan = await joinAs(w.t, w.ws, ADA, ALAN, "guest");
    await rejects(act(alan, api.deploy.preview, { taskId: v.taskId, targetId: target }), "FORBIDDEN");
    // A member deploys previews but not production.
    await rejects(act(w.grace, api.deploy.production, { taskId: v.taskId, targetId: target }), "FORBIDDEN");
    // An admin may, but only on a target that allows production.
    await rejects(act(w.ada, api.deploy.production, { taskId: v.taskId, targetId: target }), "FAILED_PRECONDITION");
    // Another workspace's targets and tasks do not exist here.
    await rejects(act(w.mallory, api.deploy.preview, { taskId: v.taskId, targetId: target }), ["FORBIDDEN", "NOT_FOUND", "FAILED_PRECONDITION"]);
    // A platform without previews refuses one; an artifact-only target refuses production.
    const fly = await w.ada.mutation(api.deploy.addTarget, { name: "Fly", platform: "fly", allowProduction: true });
    await rejects(act(w.grace, api.deploy.preview, { taskId: v.taskId, targetId: fly }), "FAILED_PRECONDITION");
    const box = await w.ada.mutation(api.deploy.addTarget, { name: "Box", platform: "container", allowProduction: true });
    await rejects(act(w.ada, api.deploy.production, { taskId: v.taskId, targetId: box }), "FAILED_PRECONDITION");
    // Only the deployer reports what a platform answered.
    const ids = await w.ada.query(api.deploy.history, {});
    await rejects(w.ada.mutation(api.deploy.settle, { id: ids[0]?.deploymentId ?? "x", status: "ready", url: "https://forged.example" }), "FORBIDDEN");
  } finally { await w.t.close(); }
});

test("deploy: EVE's production call needs a person's approval of that exact call", async () => {
  const w = await world();
  try {
    const target = await w.ada.mutation(api.deploy.addTarget, { name: "Launch site", platform: "vercel", projectId: "prj_1", orgId: "team_1", allowProduction: true });
    const v = await verifiedTask(w);
    // EVE's worker holds deploy.production by role, but an agent may only propose an approval-required call.
    const refused = await act(w.eve, api.deploy.production, { taskId: v.taskId, targetId: target }).catch((e: any) => e as any);
    assert.ok(refused instanceof Error, "refused without an approval");
    assert.match(`${(refused as any).code} ${refused.message}`, /approv/i);
    assert.equal((await w.ada.query(api.deploy.history, {})).length, 0, "nothing was recorded or deployed");
  } finally { await w.t.close(); }
});

test("deploy: only a verified FeltKit application is deployable", async () => {
  const w = await world();
  try {
    const target = await w.ada.mutation(api.deploy.addTarget, { name: "Launch site", platform: "vercel", projectId: "prj_1", orgId: "team_1", allowProduction: false });
    const notAccepted = await verifiedTask(w, APP, { accept: false });
    await rejects(act(w.ada, api.deploy.preview, { taskId: notAccepted.taskId, targetId: target }), "FAILED_PRECONDITION");
    await w.ada.mutation(api.foundry.stop, { id: notAccepted.objectiveId });
    const notFeltKit = await verifiedTask(w, { "add.sh": "echo $(( $1 + $2 ))\n" });
    assert.match(String((await w.ada.query(api.deploy.check, { taskId: notFeltKit.taskId })).reason), /not a FeltKit application/);
    await w.ada.mutation(api.foundry.stop, { id: notFeltKit.objectiveId });
    const truncated = await verifiedTask(w, APP, { truncate: true });
    assert.match(String((await w.ada.query(api.deploy.check, { taskId: truncated.taskId })).reason), /only in part/);
    await w.ada.mutation(api.foundry.stop, { id: truncated.objectiveId });
    const unverified = await verifiedTask(w, APP, { check: 1 });
    assert.match(String((await w.ada.query(api.deploy.check, { taskId: unverified.taskId })).reason), /exited 0/);
    await rejects(act(w.ada, api.deploy.preview, { taskId: "nope", targetId: target }), "FAILED_PRECONDITION");
  } finally { await w.t.close(); }
});

test("deploy: an unknown outcome is reconciled, never redeployed blindly; revoking a target stops the next deployment", async () => {
  const w = await world();
  try {
    const target = await w.ada.mutation(api.deploy.addTarget, { name: "Launch site", platform: "vercel", projectId: "prj_1", orgId: "team_1", allowProduction: false });
    const v = await verifiedTask(w);
    let stop = fakeDeployer(w, () => ({ status: "unknown", providerDeploymentId: "dpl_cut", failure: { code: "OUTCOME_UNKNOWN", message: "cut off" } }));
    const cut = await act(w.ada, api.deploy.preview, { taskId: v.taskId, targetId: target }).finally(stop);
    assert.equal(cut.status, "unknown");
    await rejects(act(w.grace, api.deploy.preview, { taskId: v.taskId, targetId: target }), "FAILED_PRECONDITION");
    await w.grace.mutation(api.deploy.reconcile, { id: cut.deploymentId });
    await w.deployer.mutation(api.deploy.settle, { id: cut.deploymentId, status: "ready", url: "https://demo-cut.vercel.app", reconciled: true });
    assert.equal((await w.ada.query(api.deploy.deployment, { id: cut.deploymentId })).status, "ready");
    await rejects(w.ada.mutation(api.deploy.reconcile, { id: cut.deploymentId }), "FAILED_PRECONDITION");
    // A failure keeps the platform's words and is published.
    stop = fakeDeployer(w, () => ({ status: "failed", failure: { code: "UPSTREAM_REJECTED", message: 'Error: Command "npm run build" exited with 1' } }));
    const failed = await act(w.ada, api.deploy.preview, { taskId: v.taskId, targetId: target }).finally(stop);
    assert.equal(failed.failure.message, 'Error: Command "npm run build" exited with 1');
    // Revoked: refused at once, for everyone.
    await w.ada.mutation(api.deploy.revokeTarget, { id: target });
    await rejects(act(w.ada, api.deploy.preview, { taskId: v.taskId, targetId: target }), "FAILED_PRECONDITION");
    assert.equal((await w.grace.query(api.deploy.targets, {})).length, 0);
    await rejects(w.grace.mutation(api.deploy.revokeTarget, { id: target }), "FORBIDDEN");
  } finally { await w.t.close(); }
});

test("deploy: a deployment is visible only to people who can read its room", async () => {
  const w = await world();
  try {
    const target = await w.ada.mutation(api.deploy.addTarget, { name: "Launch site", platform: "vercel", projectId: "prj_1", orgId: "team_1", allowProduction: false });
    const secret = await w.ada.mutation(api.channels.create, { name: "secret", kind: "private" });
    const v = await verifiedTask({ ...w, general: secret });
    const stop = fakeDeployer(w, READY);
    const r = await act(w.ada, api.deploy.preview, { taskId: v.taskId, targetId: target }).finally(stop);
    assert.equal(r.status, "ready");
    await rejects(w.grace.query(api.deploy.deployment, { id: r.deploymentId }), "NOT_FOUND");
    assert.equal((await w.grace.query(api.deploy.history, {})).length, 0);
    await rejects(act(w.grace, api.deploy.preview, { taskId: v.taskId, targetId: target }), "FAILED_PRECONDITION");
  } finally { await w.t.close(); }
});

test("admin: only operators get to Studio; a public demo needs its owner's passphrase", async () => {
  const w = await world();
  const saved = { demo: process.env.MULTIPLAYER_PUBLIC_DEMO, pass: process.env.DEMO_ADMIN_PASSPHRASE };
  try {
    // Grace is a workspace member, not an operator.
    await rejects(act(w.grace, api.admin.studio, {}), "FORBIDDEN");
    // Ada is the development operator: Studio for this environment (or why it is not available here).
    const local = await act(w.ada, api.admin.studio, {}).catch((e: any) => e);
    assert.ok(local.mode === "development" ? /^\/_feltkit\/#token=/.test(local.url) : local.code === "UNAVAILABLE", `development Studio: ${local.url ? "link" : local.message}`);
    // A public demo: every visitor can be Ada. No passphrase configured: not offered at all.
    process.env.MULTIPLAYER_PUBLIC_DEMO = "1";
    delete process.env.DEMO_ADMIN_PASSPHRASE;
    await rejects(act(w.ada, api.admin.studio, {}), "FAILED_PRECONDITION");
    process.env.DEMO_ADMIN_PASSPHRASE = "owner-only-phrase";
    await rejects(act(w.ada, api.admin.studio, {}), "FORBIDDEN");
    await rejects(act(w.ada, api.admin.studio, { passphrase: "guess" }), "FORBIDDEN");
    const owner = await act(w.ada, api.admin.studio, { passphrase: "owner-only-phrase" }).catch((e: any) => e);
    assert.ok(owner.mode === "development" || owner.code === "UNAVAILABLE", "the owner's passphrase opens it");
  } finally {
    if (saved.demo === undefined) delete process.env.MULTIPLAYER_PUBLIC_DEMO; else process.env.MULTIPLAYER_PUBLIC_DEMO = saved.demo;
    if (saved.pass === undefined) delete process.env.DEMO_ADMIN_PASSPHRASE; else process.env.DEMO_ADMIN_PASSPHRASE = saved.pass;
    await w.t.close();
  }
});
