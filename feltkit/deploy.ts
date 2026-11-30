/**
 * Deploying: one capability, two callers, every FeltKit deploy target (Vercel preferred).
 *
 * A person (the Deploy button under a verified task) and EVE (its `deploy_preview` / `deploy_production` tools) call
 * the same AppPort capabilities with the same rules:
 *
 *   deploy.preview     a Vercel preview deployment, or an artifact-only build (container, hosted, self-hosted,
 *                      appboundry-self-hosted: FeltKit builds and verifies the artifact you run yourself). Needs
 *                      `deploy.preview` (members and up; EVE only within the person's grant, so a guest's EVE cannot).
 *   deploy.production  a production deployment (Vercel production, Cloudflare, Fly.io, AppBoundry). Needs
 *                      `deploy.production` (owners and admins) on a target an admin allowed production for, and
 *                      `approval: "required"`: EVE's call waits for a person who may make it to approve that exact
 *                      call. People call it directly.
 *
 * Both record the deployment and durable work for the deployer component in one transaction. The deployer runs
 * FeltKit's own deployment on this host (`feltkit deploy --target <platform>`, then `feltkit <platform> deploy` where
 * FeltKit has one) and reports what the platform answered; nothing here talks to a platform. A deployment is `ready`
 * only when the platform confirmed it. An outcome nobody knows (the host stopped mid-deploy) is `unknown` until it is
 * reconciled, and a new deployment of the same artifact to the same target is refused meanwhile: never retried blindly.
 *
 * The artifact is a verified task's files, captured from its machine into FeltDB with their SHA-256: a FeltKit
 * application, accepted by EVE's review, in an objective where a command EVE ran exited 0. The room the work was asked
 * in shows the deployment, and only people who can read that room can see or deploy it.
 */
import { fail, s } from "@feltdb/feltkit";
import { createApi } from "@feltdb/feltkit/client";
import { PLATFORMS, app, artifacts, checks, deployTargets, deployments, foundryTasks as tasks, messages, objectives, participants } from "./app.js";
import { EVE_HANDLE, actorOf, note, now, visibleTo, ws } from "./_foundry.js";
import { channels } from "./app.js";
import { insertMessage, joinChannel } from "./_ops.js";

// Untyped references to this module's internal functions (the typed api would refer to these actions' own types).
const api: any = createApi<any>();

/** The deployer's voice in rooms: what the platform answered, posted as it settles. */
export const DEPLOY_HANDLE = "deploy";
export const DEPLOYER_PRINCIPAL = "component:deployer";
const DEPLOY_WAIT_MS = 9 * 60_000;
const ACTIVE = ["requested", "validating", "submitted"];

// ── Targets: where this workspace authorized deployments to ───────────────────────────────────────────────────────

/** What each FeltKit deploy target offers here. Vercel first: it is the preferred target. */
export const PLATFORM_INFO: Record<string, { label: string; preview: boolean; production: boolean; remote: boolean }> = {
  vercel: { label: "Vercel", preview: true, production: true, remote: true },
  cloudflare: { label: "Cloudflare Containers", preview: false, production: true, remote: true },
  fly: { label: "Fly.io", preview: false, production: true, remote: true },
  appboundry: { label: "AppBoundry", preview: false, production: true, remote: true },
  container: { label: "Container artifact", preview: true, production: false, remote: false },
  hosted: { label: "Hosted artifact (Managed FeltDB)", preview: true, production: false, remote: false },
  "self-hosted": { label: "Self-hosted artifact", preview: true, production: false, remote: false },
  "appboundry-self-hosted": { label: "AppBoundry self-hosted artifact", preview: true, production: false, remote: false },
};
const order = (p: string) => PLATFORMS.indexOf(p as any);

const targetView = s.object({ id: s.string(), name: s.string(), platform: s.string(), label: s.string(), preview: s.boolean(), production: s.boolean(), allowProduction: s.boolean(), preferred: s.boolean() });

export const targets = app.query({
  access: "deploy.read",
  returns: s.array(targetView),
  capability: { name: "deploy.targets", description: "Where this workspace may deploy (FeltKit deploy targets; Vercel is preferred and listed first): each target's platform, whether it has previews, and whether production is allowed." },
  handler: async (ctx) => (await ctx.db.find(deployTargets, {}))
    .filter((t: any) => !t.revokedAt)
    .sort((a: any, b: any) => order(a.platform) - order(b.platform) || a.createdAt - b.createdAt)
    .map((t: any) => ({ id: t.id, name: t.name, platform: t.platform, label: PLATFORM_INFO[t.platform].label, preview: PLATFORM_INFO[t.platform].preview, production: PLATFORM_INFO[t.platform].production && t.allowProduction, allowProduction: t.allowProduction, preferred: t.platform === "vercel" })),
});

export const addTarget = app.mutation({
  access: "deploy.manage",
  args: {
    name: s.string({ minLength: 1, maxLength: 80 }),
    platform: s.enum(PLATFORMS),
    projectId: s.optional(s.string({ maxLength: 120 })),
    orgId: s.optional(s.string({ maxLength: 120 })),
    flyOrg: s.optional(s.string({ maxLength: 120 })),
    cloudflareAccountId: s.optional(s.string({ maxLength: 120 })),
    appboundryUrl: s.optional(s.string({ maxLength: 300 })),
    appboundryHost: s.optional(s.string({ maxLength: 120 })),
    allowProduction: s.boolean(),
  },
  handler: async (ctx, a) => {
    const clean = (v?: string) => (v?.trim() ? v.trim() : undefined);
    if (a.platform === "vercel" && (!clean(a.projectId) || !clean(a.orgId))) fail("INVALID_ARGUMENT", "A Vercel target needs the project id and the team (org) id, as `vercel link` records them.");
    if (a.platform === "appboundry" && !clean(a.appboundryUrl)?.startsWith("https://")) fail("INVALID_ARGUMENT", "An AppBoundry target needs its portal's https URL.");
    if (a.platform === "vercel" && (await ctx.db.find(deployTargets, { projectId: clean(a.projectId) })).some((t: any) => !t.revokedAt)) fail("CONFLICT", "That Vercel project is already a target here.");
    const fields = { projectId: clean(a.projectId), orgId: clean(a.orgId), flyOrg: clean(a.flyOrg), cloudflareAccountId: clean(a.cloudflareAccountId), appboundryUrl: clean(a.appboundryUrl), appboundryHost: clean(a.appboundryHost) };
    return ctx.db.insert(deployTargets, {
      workspaceId: ws(ctx), name: a.name.trim(), platform: a.platform, ...Object.fromEntries(Object.entries(fields).filter(([, v]) => v !== undefined)),
      allowProduction: a.allowProduction && PLATFORM_INFO[a.platform].production, addedBy: actorOf(ctx), createdAt: now(),
    });
  },
});

/** Stop deploying to a target: from the next request on, for people and EVE alike. Past deployments stay recorded. */
export const revokeTarget = app.mutation({
  access: "deploy.manage",
  args: { id: s.string() },
  handler: async (ctx, { id }) => {
    const t = await ctx.db.get(deployTargets, id);
    if (!t) fail("NOT_FOUND", "No such target.");
    if (!t.revokedAt) await ctx.db.patch(deployTargets, id, { revokedAt: now(), revokedBy: actorOf(ctx) });
  },
});

// ── Reading deployments ───────────────────────────────────────────────────────────────────────────────────────────

/** Deployments the caller can see (their room's), newest first: the history that outlives the conversation. */
export const history = app.query({
  access: "deploy.read",
  args: { taskId: s.optional(s.string()), limit: s.optional(s.integer({ minimum: 1, maximum: 100 })) },
  handler: async (ctx, { taskId, limit }) => {
    const see = await visibleTo(ctx);
    const rows = await ctx.db.find(deployments, {}, { orderBy: [{ field: "requestedAt", direction: "desc" }], limit: 200 });
    const out = [];
    for (const d of rows) {
      if (taskId && d.source.taskId !== taskId) continue;
      const o = await ctx.db.get(objectives, d.source.objectiveId);
      if (o && see(o)) out.push(publicView(d));
      if (out.length >= (limit ?? 30)) break;
    }
    return out;
  },
});

const deploymentView = s.object({
  deploymentId: s.string(),
  status: s.string(),
  environment: s.string(),
  target: s.string(),
  platform: s.string(),
  url: s.optional(s.string()),
  inspectorUrl: s.optional(s.string()),
  providerDeploymentId: s.optional(s.string()),
  sourceTaskId: s.string(),
  sourceDigest: s.string(),
  initiatedBy: s.object({ type: s.string(), id: s.string() }),
  requestedAt: s.number(),
  completedAt: s.optional(s.number()),
  failure: s.optional(s.object({ code: s.string(), message: s.string() })),
  note: s.string(),
});

function publicView(d: any) {
  return {
    deploymentId: d.id,
    status: d.status,
    environment: d.environment,
    target: d.target.name,
    platform: d.target.platform,
    ...(d.url ? { url: d.url } : {}),
    ...(d.inspectorUrl ? { inspectorUrl: d.inspectorUrl } : {}),
    ...(d.providerDeploymentId ? { providerDeploymentId: d.providerDeploymentId } : {}),
    sourceTaskId: d.source.taskId,
    sourceDigest: d.source.digest,
    initiatedBy: { type: d.initiatedBy.type, id: d.initiatedBy.id },
    requestedAt: d.requestedAt,
    ...(d.completedAt ? { completedAt: d.completedAt } : {}),
    ...(d.failure ? { failure: d.failure } : {}),
    note: NOTES[d.status as string] ?? "",
  };
}

const NOTES: Record<string, string> = {
  requested: "Recorded; the deployer will validate the artifact.",
  validating: "FeltKit is building and verifying the artifact on the deployment host.",
  submitted: "Submitted to the platform; waiting for its answer.",
  ready: "The platform confirmed the deployment. The URL is the platform's.",
  built: "FeltKit built and verified the artifact (an artifact-only target: nothing remote to confirm). Run it with its DEPLOY.md.",
  failed: "The deployment failed; the failure is the platform's or FeltKit's own words.",
  canceled: "Canceled before it was submitted.",
  unknown: "The outcome is unknown (the host stopped mid-deploy). Reconcile it against the platform before deploying again.",
};

async function requireVisibleDeployment(ctx: any, id: string) {
  const d = await ctx.db.get(deployments, id);
  const o = d ? await ctx.db.get(objectives, d.source.objectiveId) : null;
  if (!d || !o || !(await visibleTo(ctx))(o)) fail("NOT_FOUND", "Not found.");
  return d;
}

export const deployment = app.query({
  access: "deploy.read",
  args: { id: s.string() },
  returns: deploymentView,
  capability: { name: "deploy.status", description: "A deployment's state and what the platform answered: status, URL, inspector URL, provider id, failure." },
  handler: async (ctx, { id }) => publicView(await requireVisibleDeployment(ctx, id)),
});

/** One deployment in full, for its card in the room. */
export const detail = app.query({
  access: "deploy.read",
  args: { id: s.string() },
  handler: async (ctx, { id }) => {
    const d = await ctx.db.get(deployments, id);
    const o = d ? await ctx.db.get(objectives, d.source.objectiveId) : null;
    if (!d || !o || !(await visibleTo(ctx))(o)) return null;
    return d;
  },
});

// ── Requesting a deployment (the shared path for people and EVE) ──────────────────────────────────────────────────

/** SHA-256 of the artifact: its files' paths and digests, in path order. Web Crypto, so it runs wherever FeltKit runs. */
async function digestOf(files: Array<{ path: string; sha256: string }>) {
  const text = [...files].sort((a, b) => a.path.localeCompare(b.path)).map((f) => `${f.path}\0${f.sha256}\n`).join("");
  const bytes = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)));
  return [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * The deployable artifact of a task, or the reason it is not one. Deployable: an accepted task (EVE's review from
 * evidence) in an objective with a passing check, whose captured files are complete (none truncated) and form a FeltKit
 * application (package.json depending on @feltdb/feltkit, and feltkit/app.ts).
 */
export async function deployable(ctx: any, taskId: string): Promise<{ ok: true; task: any; objective: any; files: any[]; digest: string } | { ok: false; reason: string }> {
  const t = await ctx.db.get(tasks, taskId);
  if (!t) return { ok: false, reason: `No task ${taskId}.` };
  const o = await ctx.db.get(objectives, t.objectiveId);
  if (!o || !(await visibleTo(ctx))(o)) return { ok: false, reason: `No task ${taskId}.` };
  if (t.status !== "accepted") return { ok: false, reason: `Task ${taskId} is ${t.status}: only a task accepted from evidence can be deployed.` };
  const passed = (await ctx.db.find(checks, { objectiveId: o.id, status: "done" })).some((c: any) => c.exitCode === 0);
  if (!passed) return { ok: false, reason: "No verification command exited 0 in this objective: verify the artifact before deploying it." };
  const files = (await ctx.db.find(artifacts, { machineId: t.machineId })).filter((a: any) => t.files.includes(a.path) && !a.path.startsWith("_fx/"));
  if (!files.length) return { ok: false, reason: "The task captured no files." };
  const truncated = files.filter((f: any) => f.truncated).map((f: any) => f.path);
  if (truncated.length) return { ok: false, reason: `Files larger than 16 KB were captured only in part (${truncated.join(", ")}), so the artifact is incomplete.` };
  const pkg = files.find((f: any) => f.path === "package.json");
  let feltkit = false;
  try { const j = JSON.parse(pkg?.text ?? "null"); feltkit = Boolean(j?.dependencies?.["@feltdb/feltkit"]); } catch { /* not JSON */ }
  if (!feltkit || !files.some((f: any) => f.path === "feltkit/app.ts")) {
    return { ok: false, reason: "These files are not a FeltKit application (package.json depending on @feltdb/feltkit, and feltkit/app.ts). FeltKit's deployment deploys FeltKit applications." };
  }
  const list = files.map((f: any) => ({ path: f.path, sha256: f.sha256, bytes: f.bytes }));
  return { ok: true, task: t, objective: o, files: list, digest: await digestOf(list) };
}

/** Whether a task can be deployed, and to which targets: what the Deploy button and EVE ask first. */
export const check = app.query({
  access: "deploy.read",
  args: { taskId: s.string() },
  returns: s.object({ deployable: s.boolean(), reason: s.optional(s.string()), digest: s.optional(s.string()), files: s.optional(s.integer()) }),
  capability: { name: "deploy.check", description: "Whether a task's files are a deployable, verified FeltKit application, and if not, why." },
  handler: async (ctx, { taskId }) => {
    const r = await deployable(ctx, taskId);
    return r.ok ? { deployable: true, digest: r.digest, files: r.files.length } : { deployable: false, reason: r.reason };
  },
});

export const record = app.mutation({
  access: "deploy.preview",
  visibility: "internal",
  args: { taskId: s.string(), targetId: s.string(), target: s.enum(["preview", "production"]) },
  handler: async (ctx, { taskId, targetId, target }) => {
    const capability = target === "production" ? "deploy.production" : "deploy.preview";
    const permission = capability;
    ctx.auth.require(permission);
    const t = await ctx.db.get(deployTargets, targetId);
    if (!t) fail("NOT_FOUND", "No such deploy target in this workspace.");
    if (t.revokedAt) fail("FAILED_PRECONDITION", `Deployments to ${t.name} were revoked.`);
    const info = PLATFORM_INFO[t.platform];
    if (target === "preview" && !info.preview) fail("FAILED_PRECONDITION", `${info.label} has no preview deployments: use a production deployment (an admin's, or EVE's with a person's approval), or a Vercel target for previews.`);
    if (target === "production" && !info.production) fail("FAILED_PRECONDITION", `${info.label} builds an artifact you run yourself; there is no production deployment to make. Use a preview (build).`);
    if (target === "production" && !t.allowProduction) fail("FAILED_PRECONDITION", `${t.name} does not allow production deployments. An admin can allow it.`);
    const a = await deployable(ctx, taskId);
    if (!a.ok) fail("FAILED_PRECONDITION", a.reason);
    // Same artifact, same project and target, outcome unknown: reconcile first, so nothing is deployed twice blindly.
    const pending = (await ctx.db.find(deployments, { targetId })).filter((d: any) => d.environment === target && d.source.digest === a.digest && (d.status === "unknown" || ACTIVE.includes(d.status)));
    if (pending.length) fail("FAILED_PRECONDITION", pending[0].status === "unknown"
      ? `Deployment ${pending[0].id} of this artifact has an unknown outcome. Reconcile it against the platform before deploying again.`
      : `Deployment ${pending[0].id} of this artifact to ${t.name} is already ${pending[0].status}.`);
    const p = ctx.auth.requirePrincipal();
    const verified = ctx.auth.invocation?.verified ?? {};
    const human = p.type === "user";
    const initiatedBy = human
      ? { type: "human" as const, id: p.id, ...(p.displayName ? { name: p.displayName } : {}) }
      : { type: "eve" as const, id: p.id, name: "EVE", ...(verified.actor?.id ? { onBehalfOf: { id: verified.actor.id, ...(verified.actor.type ? { type: verified.actor.type } : {}) } } : {}) };
    const id = await ctx.db.insert(deployments, {
      workspaceId: ws(ctx),
      status: "requested",
      environment: target,
      targetId,
      target: { name: t.name, platform: t.platform, ...(t.projectId ? { projectId: t.projectId } : {}) },
      source: { taskId, objectiveId: a.objective.id, files: a.files, digest: a.digest },
      initiatedBy,
      authorization: { capability, permission, ...(verified.grantRef ? { grantRef: verified.grantRef } : {}), ...(verified.approvalRef ? { approvalRef: verified.approvalRef } : {}), ...(verified.delegationId ? { delegationId: verified.delegationId } : {}) },
      operation: { feltkit: operationOf(t.platform), steps: [] },
      requestedAt: now(),
    });
    // Announce it in the room the work was asked in, under the request: the card follows the record live.
    const what = !info.remote ? `🧱 ${info.label} build` : target === "production" ? `🚀 Production deployment` : `🔭 Preview deployment`;
    const posted = await announce(ctx, a.objective, id, human ? p.id : null, `${what} of ${a.task.role} (${a.files.length} files, ${a.digest.slice(0, 12)}) to ${t.name} (${info.label}) requested.`);
    if (posted) await ctx.db.patch(deployments, id, posted);
    ctx.afterCommit.work("deployer", "deploy", { deploymentId: id }, { maxAttempts: 1 });
    await note(ctx, a.objective.id, "deploy.requested", { deploymentId: id, environment: target, platform: t.platform, target: t.name, digest: a.digest, by: p.id });
    return id;
  },
});

/** Post into the objective's thread, as the person who asked (when a person did) or as EVE; the message carries the deployment. */
async function announce(ctx: any, objective: any, deploymentId: string, personPrincipal: string | null, text: string) {
  if (!objective.channelId || !objective.messageId) return null;
  const channel = await ctx.db.get(channels, objective.channelId);
  const root = await ctx.db.get(messages, objective.messageId);
  if (!channel || !root) return null;
  const [author] = personPrincipal
    ? await ctx.db.find(participants, { principalId: personPrincipal })
    : await ctx.db.find(participants, { handle: EVE_HANDLE });
  if (!author) return null;
  const thread = root.rootId ? await ctx.db.get(messages, root.rootId) : root;
  const { id } = await insertMessage(ctx, channel, author.id, { text, root: thread });
  await ctx.db.patch(messages, id, { deploymentId });
  return { channelId: channel.id, messageId: id };
}

async function waitFor(ctx: any, id: string) {
  const until = Date.now() + DEPLOY_WAIT_MS;
  let d: any = await ctx.runQuery(api.deploy.deployment, { id });
  while (ACTIVE.includes(d.status) && Date.now() < until && !ctx.signal?.aborted) {
    await new Promise((r) => setTimeout(r, 500));
    d = await ctx.runQuery(api.deploy.deployment, { id });
  }
  return d;
}

const deployArgs = { taskId: s.string(), targetId: s.string() };

export const preview = app.action({
  access: "deploy.preview",
  args: deployArgs,
  returns: deploymentView,
  capability: {
    name: "deploy.preview",
    description: "Deploy a verified task's FeltKit application as a preview on an authorized target (Vercel, preferred), or build it for an artifact-only target, with FeltKit's deployment, and wait for the answer. Returns the provider's URL and deployment id only when the platform confirmed it.",
  },
  handler: async (ctx, { taskId, targetId }) => {
    const id = (await ctx.runMutation(api.deploy.record, { taskId, targetId, target: "preview" })) as string;
    return waitFor(ctx, id);
  },
});

export const production = app.action({
  access: "deploy.production",
  approval: "required",
  args: deployArgs,
  returns: deploymentView,
  capability: {
    name: "deploy.production",
    description: "Deploy a verified task's FeltKit application to production on an authorized target that allows it (Vercel preferred; Cloudflare, Fly.io, AppBoundry), with FeltKit's deployment. An agent's call waits for a person's approval of exactly this call.",
  },
  handler: async (ctx, { taskId, targetId }) => {
    const id = (await ctx.runMutation(api.deploy.record, { taskId, targetId, target: "production" })) as string;
    return waitFor(ctx, id);
  },
});

// ── Settling what is not known, and stopping what has not been sent ───────────────────────────────────────────────

/** Ask the platform what became of a deployment whose outcome is unknown. The deployer looks it up; nothing is redeployed. */
export const reconcile = app.mutation({
  access: "deploy.preview",
  args: { id: s.string() },
  handler: async (ctx, { id }) => {
    const d = await requireVisibleDeployment(ctx, id);
    if (d.status !== "unknown") fail("FAILED_PRECONDITION", `Deployment is ${d.status}; only an unknown outcome needs reconciling.`);
    ctx.afterCommit.work("deployer", "reconcile", { deploymentId: id }, { maxAttempts: 1 });
    await note(ctx, d.source.objectiveId, "deploy.reconcile", { deploymentId: id, by: actorOf(ctx).id });
  },
});

/** Cancel before the deployer submitted it. After that, it can only be canceled on the platform. */
export const cancel = app.mutation({
  access: "deploy.preview",
  args: { id: s.string() },
  handler: async (ctx, { id }) => {
    const d = await requireVisibleDeployment(ctx, id);
    if (d.status !== "requested" && d.status !== "validating") fail("FAILED_PRECONDITION", d.status === "submitted" ? "It was already submitted to the platform: cancel it there." : `It is already ${d.status}.`);
    await ctx.db.patch(deployments, id, { status: "canceled", completedAt: now(), failure: { code: "CANCELED", message: `Canceled by ${actorOf(ctx).name ?? actorOf(ctx).id} before it was submitted.` } });
    await note(ctx, d.source.objectiveId, "deploy.canceled", { deploymentId: id });
  },
});

// ── The deployer's reports (only the deployer holds deploy.report) ────────────────────────────────────────────────

/** What the deployer needs for one deployment: the verified files (from FeltDB, with digests) and the target. */
export const materials = app.query({
  access: "deploy.report",
  args: { id: s.string() },
  handler: async (ctx, { id }) => {
    const d = await ctx.db.get(deployments, id);
    if (!d) return null;
    const t = await ctx.db.get(tasks, d.source.taskId);
    const target = await ctx.db.get(deployTargets, d.targetId);
    const files = t ? (await ctx.db.find(artifacts, { machineId: t.machineId })).filter((a: any) => d.source.files.some((f: any) => f.path === a.path)) : [];
    return { status: d.status, environment: d.environment, target, digest: d.source.digest, expected: d.source.files, files: files.map((f: any) => ({ path: f.path, sha256: f.sha256, text: f.text })), url: d.url ?? null, inspectorUrl: d.inspectorUrl ?? null, providerDeploymentId: d.providerDeploymentId ?? null };
  },
});

export const progress = app.mutation({
  access: "deploy.report",
  args: { id: s.string(), status: s.enum(["validating", "submitted"]), step: s.string({ maxLength: 300 }), feltkit: s.optional(s.string()) },
  handler: async (ctx, { id, status, step, feltkit }) => {
    const d = await ctx.db.get(deployments, id);
    if (!d || !ACTIVE.includes(d.status)) return { proceed: false };
    await ctx.db.patch(deployments, id, { status, ...(status === "submitted" ? { submittedAt: now() } : {}), operation: { feltkit: feltkit ? `@feltdb/feltkit ${feltkit}: ${operationOf(d.target.platform)}` : d.operation.feltkit, steps: [...d.operation.steps, step].slice(-20) } });
    await note(ctx, d.source.objectiveId, `deploy.${status}`, { deploymentId: id, step });
    return { proceed: true };
  },
});

export const settle = app.mutation({
  access: "deploy.report",
  args: {
    id: s.string(),
    status: s.enum(["ready", "built", "failed", "unknown"]),
    url: s.optional(s.string({ maxLength: 500 })),
    inspectorUrl: s.optional(s.string({ maxLength: 500 })),
    providerDeploymentId: s.optional(s.string({ maxLength: 200 })),
    log: s.optional(s.string({ maxLength: 8000 })),
    failure: s.optional(s.object({ code: s.string(), message: s.string({ maxLength: 2000 }) })),
    reconciled: s.optional(s.boolean()),
  },
  handler: async (ctx, r) => {
    const d = await ctx.db.get(deployments, r.id);
    if (!d) return;
    if (!(ACTIVE.includes(d.status) || (d.status === "unknown" && r.reconciled))) return;
    if (r.status === "ready" && !r.url) fail("INVALID_ARGUMENT", "A ready deployment needs the URL the platform gave.");
    await ctx.db.patch(deployments, r.id, {
      status: r.status,
      ...(r.url ? { url: r.url } : {}),
      ...(r.inspectorUrl ? { inspectorUrl: r.inspectorUrl } : {}),
      ...(r.providerDeploymentId ? { providerDeploymentId: r.providerDeploymentId } : {}),
      ...(r.log ? { log: r.log } : {}),
      ...(r.failure ? { failure: r.failure } : {}),
      ...(r.status !== "unknown" ? { completedAt: now() } : {}),
      ...(r.reconciled ? { reconciledAt: now() } : {}),
    });
    await note(ctx, d.source.objectiveId, `deploy.${r.status}`, { deploymentId: r.id, ...(r.url ? { url: r.url } : {}), ...(r.failure ? { failure: r.failure.message.slice(0, 300) } : {}) });
    // Publish what the platform answered in the room, as the deployer, under the same thread.
    const published = await publish(ctx, { ...d, ...r });
    if (published) await ctx.db.patch(deployments, r.id, { publishedAt: now() });
  },
});

async function publish(ctx: any, d: any) {
  if (!d.channelId || !d.messageId) return false;
  const channel = await ctx.db.get(channels, d.channelId);
  const announced = await ctx.db.get(messages, d.messageId);
  const [voice] = await ctx.db.find(participants, { handle: DEPLOY_HANDLE });
  if (!channel || !announced || !voice) return false;
  await joinChannel(ctx, channel.workspaceId, channel.id, voice.id);
  const root = announced.rootId ? await ctx.db.get(messages, announced.rootId) : announced;
  const who = d.initiatedBy.type === "eve" ? `EVE${d.initiatedBy.onBehalfOf ? ` for ${d.initiatedBy.onBehalfOf.id.replace(/^.*:/, "")}` : ""}` : (d.initiatedBy.name ?? d.initiatedBy.id);
  const label = PLATFORM_INFO[d.target.platform]?.label ?? d.target.platform;
  const text = d.status === "ready"
    ? `✅ ${d.environment === "production" ? "Production" : "Preview"} ready on ${d.target.name} (${label}): ${d.url}${d.providerDeploymentId ? ` (deployment ${d.providerDeploymentId})` : ""}. Initiated by ${who}; artifact ${d.source.digest.slice(0, 12)}.`
    : d.status === "built"
      ? `🧱 ${label} artifact built and verified by FeltKit for ${d.target.name}. Initiated by ${who}; artifact ${d.source.digest.slice(0, 12)}. Run it with its DEPLOY.md.`
      : d.status === "failed"
        ? `❌ Deployment to ${d.target.name} (${label}) failed: ${d.failure?.message ?? "see the deployment's log"}`
        : `⚠️ The deployment to ${d.target.name} (${label}) has an unknown outcome (the host stopped while it ran). Reconcile it before deploying again.`;
  const { id } = await insertMessage(ctx, channel, voice.id, { text, root });
  await ctx.db.patch(messages, id, { deploymentId: d.id });
  return true;
}

/** The deployer's profile (@deploy), so what the platform answered appears in rooms as its own voice. Called when EVE joins. */
export async function ensureDeployParticipant(ctx: any) {
  const [existing] = await ctx.db.find(participants, { principalId: DEPLOYER_PRINCIPAL });
  if (existing) return existing.id;
  return ctx.db.insert(participants, {
    principalId: DEPLOYER_PRINCIPAL, kind: "agent", agentType: "application", handle: DEPLOY_HANDLE, displayName: "Deploy",
    title: "Reports what the platform answered for each deployment", createdAt: Date.now(),
  });
}

/** The FeltKit commands a deployment to this platform runs (recorded with it). */
export function operationOf(platform: string): string {
  if (platform === "vercel" || platform === "cloudflare" || platform === "fly") return `feltkit deploy --target ${platform}; feltkit ${platform} deploy`;
  return `feltkit deploy --target ${platform}`;
}
