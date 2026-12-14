/**
 * Multiplayer: a workspace where people and agents talk, share files and produce work together.
 *
 * Workspaces are FeltKit tenants (`auth.tenant`): FeltKit owns workspaces, memberships, roles,
 * invitations and switching, and resolves the session's workspace and the caller's role there from
 * the live membership on every request. Authority has two layers, both enforced by FeltKit for every
 * call on every interface:
 *   1. Roles (below) grant AppPort permissions. A workspace role (owner, admin, member, guest, agent)
 *      is held only in a session working in that workspace; an account alone holds "person" (nothing).
 *   2. Declarative policies (feltkit/policies.ts): who manages a conversation and whose messages a
 *      caller may change, including an agent acting within a person's AuthBoundry delegation.
 *   3. `authorize` (feltkit/_authz.ts) keeps the application's own conversation policy: private
 *      channels, direct messages, the agent's queue. Workspace data collections are tenant-scoped, so
 *      another workspace's records do not exist for a call.
 *
 * Presence and typing are short-lived, bounded state: one overwritten record per participant per
 * workspace (see presence.ts and the build report for why).
 */
import { feltkit, s } from "@feltdb/feltkit";
import { authorize } from "./_authz.js";
import { singleSignOn } from "./_sso.js";

/**
 * Workspace permissions, least privilege first: each role lists exactly what it holds, and each is
 * the one below it plus more. Nothing is granted broadly and narrowed later; `_authz.ts` adds only the
 * conversation rules (private channels, DMs, the agent's queue).
 *
 *   guest   works inside the conversations it was added to: read, write messages and files there,
 *           mark read, leave, presence. It cannot see public channels, start conversations, invite
 *           people into channels, read plans or the workspace activity.
 *   member  also creates and joins channels, starts DMs and groups, manages channels it is in, reads
 *           project plans and the workspace activity.
 *   admin   also adds the room agent and manages members (FeltKit's tenant.members.manage).
 *   owner   also seeds the sample workspace and renames the workspace (tenant.*).
 */
const GUEST_BASE = ["workspaces.read", "channels.read", "channels.leave", "channels.markRead", "messages.read", "messages.write", "files.read", "files.write", "presence.write"];
// EVE (feltkit/foundry.ts, fleet.ts) is asked in any room, like a colleague: `@eve <objective>`. Asking it needs
// nothing beyond posting in the room. EVE then works under the grant of the person who asked, so everyone who can
// post holds the fleet permissions EVE uses; who may *see* the work is the room's rule (feltkit/_foundry.ts).
const FOUNDRY = ["foundry.read", "foundry.run", "fleet.read", "fleet.operate", "feltkit.agent.read", "feltkit.agent.write"];
const GUEST = [...GUEST_BASE, ...FOUNDRY];
// Deploying (feltkit/deploy.ts; Vercel preferred, every FeltKit deploy target available) is an ordinary capability, the
// same for a person and for EVE: members deploy previews (and artifact-only builds) to a target the workspace
// authorized; production needs `deploy.production` (owners and admins) on a target that allows it, and an agent's
// production call also waits for a person's approval of that exact call.
const MEMBER = [...GUEST, "channels.create", "channels.join", "channels.converse", "channels.manage", "plans.read", "activity.read", "deploy.read", "deploy.preview"];
// Admins also bring EVE and the fleet into the workspace (FeltKit's activation of an agent's worker), choose which
// deploy targets it may use, and deploy to production.
const ADMIN = [...MEMBER, "agents.manage", "tenant.members.manage", "feltkit.workers.write", "deploy.manage", "deploy.production"];
const OWNER = [...ADMIN, "workspaces.seed", "tenant.*"];

/** The deployment's single sign-on (feltkit/_sso.ts): with it, the only way in (no password, no e-mailed link). */
const sso = singleSignOn();

export const app = feltkit({
  name: "multiplayer",
  description: "Multiplayer: real-time workspaces for people and agents.",
  roles: {
    // Every account: its profile and notifications, nothing in any workspace until it works in one.
    // "webhooks.emit" lets messages:send raise `message.posted` for endpoints an operator registered.
    // AppPort Services authorizes each delivery attempt again as the emitter as FeltKit resolves it
    // then (the account's session roles, without a workspace), as "webhooks.deliver": runtime-internal,
    // no caller can invoke it. Neither reaches the Webhooks service itself; that is the operator's.
    person: ["notifications.*", "webhooks.emit", "webhooks.deliver"],
    // Workspace roles (auth.tenant.roles), held only in a session working in that workspace.
    owner: OWNER,
    admin: ADMIN,
    member: MEMBER,
    guest: GUEST,
    // The room agent (app.agent "assistant", feltkit/agents.ts): it runs with this role and, in a
    // workspace it is a member of, its membership role "agent"; the channel policy applies to it too.
    // channels.manage: only within a person's AuthBoundry delegation (policy channels.manage.delegated).
    agent: ["agents.work", "messages.read", "messages.write", "plans.read", "plans.write", "presence.write", "notifications.send", "channels.manage"],
    // PersonalOS (app.agent "personalos", feltkit/personalos.ts): it relays a person's request to their
    // own PersonalOS account and posts what PersonalOS answers. It reads only conversations a person
    // brought it into (the same channel policy), and holds no plan or workspace-management rights.
    // "webhooks.emit"/"webhooks.deliver": its replies are messages, announced like any other post.
    personalos: ["personalos.work", "personalos.call", "messages.read", "messages.write", "presence.write", "notifications.send", "webhooks.emit", "webhooks.deliver"],
    // PersonalOS's signed events (`interaction.updated`), received as `integration:personalos`: it may
    // only accept them and ask the PersonalOS agent to fetch the update (feltkit/personalos.ts inbound).
    "personalos-events": ["webhooks.receive", "personalos.events"],
    // EVE, the controller (agent/, feltkit({ eve })): in a workspace it was activated in, it reads and operates
    // the fleet through the fleet.* capabilities, under the work grant of the person who gave it the objective.
    // It never reports what a machine did: only the fleet holds fleet.report.
    eve: ["foundry.read", "fleet.read", "fleet.operate", "feltkit.agent.write", "deploy.read", "deploy.preview", "deploy.production"],
    // The fleet component (fleet/component.ts): it owns the unkernel machines and reports what they did.
    fleet: ["foundry.read", "fleet.read", "fleet.report"],
    // The deployer component (deployer/component.ts): runs FeltKit's deployment on the trusted host and reports what the
    // platform answered. It alone holds the platforms' credentials and `deploy.report`.
    deployer: ["deploy.read", "deploy.report"],
    // Operating the deployment (Studio, credentials, jobs). Not a workspace role.
    operator: ["intelligence.*", "credential.*", "configuration.*", "apikeys.*", "webhooks.*", "jobs.*", "schedules.*", "feltkit.operations.*"],
  },
  auth: {
    accounts: { roles: ["person"], password: !sso, magicLink: !sso, email: { from: "auth@multiplayer.example" } },
    ...(sso ? { providers: sso.providers } : {}),
    tenant: { name: "workspace", roles: ["owner", "admin", "member", "guest", "agent", "eve", "fleet", "deployer"] },
  },
  // Conversation policy: one function for every call (feltkit/_authz.ts).
  authorize,
  // Delegated authority (an agent acting for a person) is AuthBoundry's: hosted when AUTHBOUNDRY_URL is
  // set, else a private one FeltKit runs (@authboundry/local). If neither is available, delegated
  // conditions do not hold and agents are refused (fail closed).
  authority: {
    local: true,
    url: { env: "AUTHBOUNDRY_URL" },
    application: "multiplayer",
    checkCredential: "credential-ref:authboundry-check",
    executor: { principal: "agent:multiplayer" },
    capabilities: ["channels.manage"],
  },
  dev: {
    users: [
      { id: "ada", name: "Ada Lovelace", roles: ["person", "operator"] },
      { id: "grace", name: "Grace Hopper", roles: ["person"] },
      { id: "alan", name: "Alan Turing", roles: ["person"] },
    ],
  },
  // AppPort Services. Each one is operated in Studio (Services), without code:
  //   webhooks       operators register endpoints for these events; FeltKit signs and retries delivery
  //                  (people's and agents' messages: on FeltKit 0.3.25 an event an app.agent emits is delivered,
  //                  signed; tests/personalos.test.ts "webhooks on FeltKit 0.3.25". 0.3.18 could not deliver them)
  //   configuration  variables and credential references per environment (`feltkit config export|import`)
  //   intelligence   the model provider and model an agent may use (`feltkit model set`)
  services: {
    files: true,
    notifications: { types: ["mention", "agent.replied"] },
    // inbound: PersonalOS's `interaction.updated`, signed with the secret this integration was
    // registered with (Studio, or webhooks.integrations.register) and verified by AppPort Services.
    webhooks: { events: ["message.posted"], inbound: { personalos: { handler: "personalos:inbound", roles: ["personalos-events"] } } },
    configuration: true,
    intelligence: true,
  },
  // The fleet: unkernel machines (a Linux kernel compiled to WebAssembly) in this process's worker threads. It acts
  // only through functions, as component:fleet, in a workspace an admin added it to (with EVE).
  components: {
    // GET /v1/ui: this app's navigation publication (AppPort/ui/1). No authority, no data: see components/ui.ts.
    ui: {
      entry: "components/ui.ts",
      routes: ["/v1/"],
      principal: { id: "component:ui", roles: [] },
      network: "none",
      description: "The AppPort/ui/1 navigation publication at GET /v1/ui.",
    },
    fleet: {
      entry: "fleet/component.ts",
      routes: ["/_fleet/"],
      required: true,
      principal: { id: "component:fleet", roles: ["fleet"], displayName: "Fleet" },
      // FX's model key: Studio → Models (an OpenAI-compatible model), or `npx feltkit credential set xai`.
      credentials: ["xai"],
      network: "egress",
      description: "Boots unkernel machines, runs FX and verification commands in them, and reports evidence.",
    },
    // The deployer: FeltKit's own deployment (`feltkit deploy --target <platform>`, then `feltkit vercel|cloudflare|fly
    // deploy`), run on this host for a verified artifact. The platforms' tokens and the deployed app's FeltDB settings
    // are FeltKit credentials only it declares: they never reach the fleet, FX guests, messages, prompts or sources.
    deployer: {
      entry: "deployer/component.ts",
      routes: ["/_deployer/"],
      required: false,
      principal: { id: "component:deployer", roles: ["deployer"], displayName: "Deployer" },
      credentials: ["vercel", "cloudflare", "fly", "appboundry", "deploy-feltdb"],
      network: "egress",
      description: "Deploys verified FeltKit application artifacts with FeltKit's deployment (Vercel preferred).",
    },
  },
  // EVE, the controller: an eve agent FeltKit builds, runs and supervises on this application's Node.
  eve: {
    eve: {
      displayName: "EVE",
      roles: ["eve"],
      tenantRole: "eve",
      capabilities: ["fleet.*", "deploy.*"],
    },
  },
});

// ── Identity ────────────────────────────────────────────────────────────────

/** Anyone or anything that can take part: a person, or an agent. One per principal. */
export const participants = app.collection("participants", {
  /** The FeltKit principal this participant acts as. Sample personas have "persona:<handle>". */
  principalId: s.string({ minLength: 1 }),
  kind: s.enum(["human", "agent"]),
  /** For agents: who it works for. */
  agentType: s.optional(s.enum(["personal", "workspace", "application"])),
  /** For personal agents: the participant that owns it. */
  ownerId: s.optional(s.string()),
  handle: s.string({ minLength: 1, maxLength: 32 }),
  displayName: s.string({ minLength: 1, maxLength: 80 }),
  title: s.optional(s.string({ maxLength: 80 })),
  persona: s.optional(s.boolean()),
  createdAt: s.number(),
}, { unique: [["principalId"], ["handle"]] });

// ── Workspace data ──────────────────────────────────────────────────────────

export const ROLES = ["owner", "admin", "member", "guest", "agent", "eve", "fleet", "deployer"] as const;
export type WorkspaceRole = (typeof ROLES)[number];

/** Workspace-scoped data: FeltKit stamps the session's workspace into workspaceId and filters every read and write by it. */
const WS = { tenant: { field: "workspaceId" } } as const;

// ── Conversations ───────────────────────────────────────────────────────────

/** Channels, direct messages and group conversations are all conversations. */
export const channels = app.collection("channels", {
  workspaceId: s.string(),
  kind: s.enum(["public", "private", "dm", "group"]),
  name: s.string({ minLength: 1, maxLength: 80 }),
  topic: s.optional(s.string({ maxLength: 250 })),
  /** dm/group: the sorted participant ids, so one conversation exists per set of people. */
  dmKey: s.optional(s.string()),
  createdBy: s.string(),
  createdAt: s.number(),
  isDefault: s.optional(s.boolean()),
}, { ...WS, unique: [{ fields: ["workspaceId", "dmKey"], sparse: true }], indexes: [{ fields: ["workspaceId"] }] });

export const channelMembers = app.collection("channelMembers", {
  workspaceId: s.string(),
  channelId: s.ref(channels),
  participantId: s.ref(participants),
  /** The highest message seq this member has read. Unread = top-level messages above it. */
  lastReadSeq: s.number(),
  joinedAt: s.number(),
  /**
   * The member's workspace membership generation (FeltKit's tenant.generation) when the seat was granted. A seat from
   * an earlier generation (granted before the member was removed from the workspace) is void: kept, never honoured.
   * Seats written before this field existed are generation 1. Personas have no workspace membership and no generation.
   */
  generation: s.optional(s.number()),
}, { ...WS, unique: [["channelId", "participantId"]], indexes: [{ fields: ["participantId", "workspaceId"] }, { fields: ["channelId"] }] });

const AttachmentRef = s.object({ id: s.string(), name: s.string(), size: s.number(), contentType: s.string() });

export const messages = app.collection("messages", {
  workspaceId: s.string(),
  channelId: s.ref(channels),
  /** Order within the conversation, from ctx.db.sequence("msg:<channelId>"): no gaps, commit order. */
  seq: s.number(),
  authorId: s.ref(participants),
  text: s.string({ maxLength: 8000 }),
  /** Thread replies point at their root message. */
  rootId: s.optional(s.string()),
  topLevel: s.boolean(),
  replyCount: s.number(),
  lastReplyAt: s.optional(s.number()),
  mentions: s.array(s.string()),
  attachments: s.array(AttachmentRef),
  sharedObjectId: s.optional(s.string()),
  /** A request to EVE made by this message (`@eve …`): its objective, shown in the room where it was asked. */
  objectiveId: s.optional(s.string()),
  /** A deployment this message announces: the room shows its record, live, under it. */
  deploymentId: s.optional(s.string()),
  createdAt: s.number(),
  editedAt: s.optional(s.number()),
  deletedAt: s.optional(s.number()),
}, { ...WS, indexes: [{ fields: ["channelId", "seq"] }, { fields: ["rootId"] }, { fields: ["workspaceId"] }], search: ["text"] });

export const reactions = app.collection("reactions", {
  workspaceId: s.string(),
  channelId: s.ref(channels),
  messageId: s.ref(messages),
  participantId: s.ref(participants),
  emoji: s.string({ minLength: 1, maxLength: 16 }),
  createdAt: s.number(),
}, { ...WS, unique: [["messageId", "participantId", "emoji"]], indexes: [{ fields: ["channelId"] }] });

/**
 * The binding of a stored file (AppPort Services Files owns the bytes and checksum) to the
 * conversation it was shared in, which is what authorizes reading it. Not a copy of the file.
 */
export const attachments = app.collection("attachments", {
  workspaceId: s.string(),
  channelId: s.ref(channels),
  fileId: s.string(),
  uploaderId: s.ref(participants),
  name: s.string(),
  size: s.number(),
  contentType: s.string(),
  messageId: s.optional(s.string()),
  createdAt: s.number(),
}, { ...WS, unique: [["fileId"]], indexes: [{ fields: ["channelId"] }] });

// ── Ephemeral (bounded) ─────────────────────────────────────────────────────

export const presence = app.collection("presence", {
  workspaceId: s.string(),
  participantId: s.ref(participants),
  lastSeenAt: s.number(),
  status: s.enum(["active", "away"]),
}, { ...WS, unique: [["workspaceId", "participantId"]] });

/**
 * Someone is typing in a conversation: an ephemeral event (never stored), scoped to the
 * conversation; observing it needs the right to read that conversation (feltkit/_authz.ts).
 */
export const typing = app.event("conversation.typing", {
  payload: s.object({ participantId: s.string(), name: s.string(), typing: s.boolean() }),
  access: "messages.read",
});

// ── Agents and the work they produce ────────────────────────────────────────

/**
 * A person asked the room agent to do something: what, by whom, and how it went (the UI shows it).
 * The run itself (queue, lease, retries) is FeltKit's (`app.agent`, feltkit/agents.ts).
 */
export const agentRequests = app.collection("agentRequests", {
  workspaceId: s.string(),
  channelId: s.ref(channels),
  messageId: s.ref(messages),
  agentId: s.ref(participants),
  requestedBy: s.ref(participants),
  prompt: s.string({ maxLength: 8000 }),
  status: s.enum(["pending", "done", "failed"]),
  createdAt: s.number(),
  finishedAt: s.optional(s.number()),
  replyId: s.optional(s.string()),
  sharedObjectId: s.optional(s.string()),
  error: s.optional(s.string({ maxLength: 500 })),
  /**
   * PersonalOS requests only (feltkit/personalos.ts). The interaction's lifecycle as PersonalOS reports
   * it (received → … → completed, awaiting_approval, needs_clarification, failed, cancelled, refused),
   * its idempotency key there, how many of its updates were posted here, and the requester's time zone
   * as their client reported it when they posted (FeltKit's X-FeltKit-Time-Zone; a preference, never authority).
   */
  phase: s.optional(s.string({ maxLength: 40 })),
  interactionKey: s.optional(s.string({ maxLength: 300 })),
  deliveredSeq: s.optional(s.number()),
  timeZone: s.optional(s.string({ maxLength: 64 })),
  lastSyncAt: s.optional(s.number()),
}, { ...WS, indexes: [{ fields: ["agentId", "status"] }] });

const PlanItem = s.object({ title: s.string(), owner: s.optional(s.string()), due: s.optional(s.string()), sourceMessageId: s.optional(s.string()) });

/** Structured objects produced in a conversation (today: project plans). */
export const sharedObjects = app.collection("sharedObjects", {
  workspaceId: s.string(),
  channelId: s.ref(channels),
  kind: s.enum(["project_plan"]),
  title: s.string({ minLength: 1, maxLength: 160 }),
  summary: s.string({ maxLength: 4000 }),
  goals: s.array(s.string()),
  tasks: s.array(PlanItem),
  decisions: s.array(s.string()),
  risks: s.array(s.string()),
  openQuestions: s.array(s.string()),
  sourceMessageIds: s.array(s.string()),
  createdBy: s.ref(participants),
  requestedBy: s.optional(s.string()),
  createdAt: s.number(),
}, { ...WS, indexes: [{ fields: ["workspaceId"] }] });

/** An auditable record of meaningful changes in a workspace (not every message). */
export const activity = app.collection("activity", {
  workspaceId: s.string(),
  actorId: s.string(),
  type: s.string(),
  summary: s.string({ maxLength: 300 }),
  subjectId: s.optional(s.string()),
  /** membership.joined: the membership generation (FeltKit's) the person entered at; absent on older entries (1). */
  generation: s.optional(s.number()),
  at: s.number(),
}, { ...WS, indexes: [{ fields: ["workspaceId", "at"] }] });

// ── PersonalOS, the connected assistant (feltkit/personalos.ts) ─────────────

/**
 * PersonalOS's interaction functions over its HTTP API, as this application's bridge session there.
 * The session token is a credential reference (`feltkit credential set credential-ref:personalos-bridge`),
 * resolved only for each call; application code never sees it (FeltKit `ctx.integrations`). Every call
 * is recorded before and after it is sent. Delivery retries are safe because PersonalOS executes once
 * per envelope idempotency key; FeltKit's API takes queries as POST too, so `status`, a read, is
 * declared consequential (never treated as safe to resend after an unknown outcome).
 */
const Wrapped = s.record(s.unknown());
export const personalosApi = app.integration("personalos", {
  description: "PersonalOS Anywhere: deliver interactions, read their updates, cancel them.",
  baseUrl: { env: "PERSONALOS_URL" },
  credential: "credential-ref:personalos-bridge",
  timeoutMs: 15_000,
  operations: {
    receive: { method: "POST", path: "/api/mutation/interactions:receive", input: { args: s.record(s.unknown()) }, output: Wrapped, effect: "consequential", access: "personalos.call", description: "Deliver an interaction (personalos.interaction/1); executed once per idempotency key." },
    status: { method: "POST", path: "/api/mutation/interactions:status", input: { args: s.record(s.unknown()) }, output: Wrapped, effect: "consequential", access: "personalos.call", description: "An interaction's state and its updates after a sequence number (a read, POSTed)." },
    cancel: { method: "POST", path: "/api/mutation/interactions:cancel", input: { args: s.record(s.unknown()) }, output: Wrapped, effect: "consequential", access: "personalos.call", description: "The requester withdraws an interaction." },
  },
});

// ── EVE Foundry: objectives, machines, tasks, evidence (feltkit/foundry.ts, fleet.ts, reports.ts) ──────────

const actor = s.object({ id: s.string(), type: s.string(), name: s.optional(s.string()) });

/** Machines that may run at once in a workspace, each one's guest memory, and objectives at once. */
export const LIMITS = { machines: 3, memoryMiB: 256, objectives: 1 } as const;

/** An objective given to EVE, and how it ended. `accomplished` is EVE's verdict, admitted only with evidence. */
export const objectives = app.collection("objectives", {
  workspaceId: s.string(),
  text: s.string({ minLength: 8, maxLength: 4000 }),
  /** requested: asked in a room, waiting for the asker's session to hand it to EVE. */
  status: s.enum(["requested", "running", "accomplished", "incomplete", "failed", "stopped"]),
  /** The room and message it was asked in (its visibility follows the room), and who asked (a participant). */
  channelId: s.optional(s.string()),
  messageId: s.optional(s.string()),
  requestedBy: s.optional(s.string()),
  /** Asked in the thread of an earlier objective: EVE may build on its files and deployments. */
  follows: s.optional(s.string()),
  accomplished: s.optional(s.boolean()),
  summary: s.optional(s.string({ maxLength: 4000 })),
  sessionId: s.optional(s.string()),
  createdBy: actor,
  createdAt: s.number(),
  finishedAt: s.optional(s.number()),
}, { ...WS, indexes: [{ fields: ["status"] }, { fields: ["createdAt"] }] });

/** An unkernel machine, one per task. Its state is what the fleet reported, never what EVE assumed. */
export const machines = app.collection("machines", {
  workspaceId: s.string(),
  objectiveId: s.ref(objectives),
  role: s.string({ minLength: 2, maxLength: 40 }),
  status: s.enum(["booting", "ready", "busy", "stopped", "error", "lost"]),
  memoryMiB: s.integer(),
  bootMs: s.optional(s.number()),
  uname: s.optional(s.string({ maxLength: 400 })),
  model: s.optional(s.string({ maxLength: 160 })),
  error: s.optional(s.string({ maxLength: 2000 })),
  createdAt: s.number(),
  readyAt: s.optional(s.number()),
  stoppedAt: s.optional(s.number()),
}, { ...WS, indexes: [{ fields: ["objectiveId"] }, { fields: ["status"] }] });

/** An assignment to a worker in a machine. `claim` is what the worker said; `review` is EVE's decision from evidence. */
export const foundryTasks = app.collection("foundryTasks", {
  workspaceId: s.string(),
  objectiveId: s.ref(objectives),
  machineId: s.ref(machines),
  role: s.string({ minLength: 2, maxLength: 40 }),
  engine: s.enum(["fx", "script"]),
  instructions: s.string({ minLength: 8, maxLength: 4000 }),
  requiredOutput: s.string({ minLength: 2, maxLength: 500 }),
  script: s.optional(s.string({ maxLength: 8000 })),
  inputs: s.array(s.object({ taskId: s.string(), path: s.string({ maxLength: 300 }) }), { maxItems: 10 }),
  status: s.enum(["running", "awaiting_review", "accepted", "revise", "retry", "failed", "interrupted"]),
  ok: s.optional(s.boolean()),
  exitCode: s.optional(s.nullable(s.number())),
  durationMs: s.optional(s.number()),
  error: s.optional(s.string({ maxLength: 2000 })),
  claim: s.optional(s.string({ maxLength: 4000 })),
  steps: s.optional(s.number()),
  files: s.array(s.string(), { maxItems: 200 }),
  review: s.optional(s.object({ decision: s.enum(["accept", "revise", "retry", "fail"]), notes: s.string({ maxLength: 2000 }), at: s.number() })),
  createdAt: s.number(),
  finishedAt: s.optional(s.number()),
}, { ...WS, indexes: [{ fields: ["objectiveId"] }, { fields: ["machineId"] }, { fields: ["status"] }] });

/** A command EVE ran inside a machine to test an artifact, and exactly what came back. */
export const checks = app.collection("checks", {
  workspaceId: s.string(),
  objectiveId: s.ref(objectives),
  machineId: s.ref(machines),
  taskId: s.optional(s.string()),
  command: s.string({ minLength: 1, maxLength: 400 }),
  status: s.enum(["running", "done", "error"]),
  exitCode: s.optional(s.nullable(s.number())),
  stdout: s.optional(s.string({ maxLength: 8000 })),
  stderr: s.optional(s.string({ maxLength: 4000 })),
  durationMs: s.optional(s.number()),
  createdAt: s.number(),
}, { ...WS, indexes: [{ fields: ["objectiveId"] }, { fields: ["machineId"] }] });

/**
 * A file a worker wrote, captured from the machine's /work with its SHA-256. It outlives its machine: EVE and
 * people read it here, and a later task receives it as an input from here, never from a host path.
 */
export const artifacts = app.collection("artifacts", {
  workspaceId: s.string(),
  objectiveId: s.ref(objectives),
  machineId: s.ref(machines),
  taskId: s.optional(s.string()),
  path: s.string({ minLength: 1, maxLength: 300 }),
  bytes: s.integer(),
  sha256: s.string(),
  text: s.string({ maxLength: 16000 }),
  truncated: s.boolean(),
  capturedAt: s.number(),
}, { ...WS, unique: [["machineId", "path"]], indexes: [{ fields: ["objectiveId"] }] });

/** Every step of every objective, in order, committed with the change it describes: the Board's record. */
export const journal = app.auditTrail("journal", { subjects: ["objective"] as const, tenant: true });

// ── Deploying (feltkit/deploy.ts, deployer/component.ts) ─────────────────────

/** FeltKit's deploy targets (`feltkit deploy --target`). Vercel is the preferred one. */
export const PLATFORMS = ["vercel", "cloudflare", "fly", "appboundry", "container", "hosted", "self-hosted", "appboundry-self-hosted"] as const;

/**
 * A place this workspace authorized deployments to: one of FeltKit's deploy targets, with what that target needs
 * (a Vercel project and team, a Fly organization, an AppBoundry portal…). Removing it (revokedAt) stops new
 * deployments at once. Production is allowed only where an admin said so. Credentials are the environment's
 * (`feltkit credential set vercel`…), never stored here.
 */
export const deployTargets = app.collection("deployTargets", {
  workspaceId: s.string(),
  name: s.string({ minLength: 1, maxLength: 80 }),
  platform: s.enum(PLATFORMS),
  /** Vercel: the project and team (what `vercel link` records). */
  projectId: s.optional(s.string({ maxLength: 120 })),
  orgId: s.optional(s.string({ maxLength: 120 })),
  /** Fly.io: the organization new apps are created in. Cloudflare: the account. AppBoundry: the portal and host. */
  flyOrg: s.optional(s.string({ maxLength: 120 })),
  cloudflareAccountId: s.optional(s.string({ maxLength: 120 })),
  appboundryUrl: s.optional(s.string({ maxLength: 300 })),
  appboundryHost: s.optional(s.string({ maxLength: 120 })),
  allowProduction: s.boolean(),
  addedBy: actor,
  createdAt: s.number(),
  revokedAt: s.optional(s.number()),
  revokedBy: s.optional(actor),
}, { ...WS, indexes: [{ fields: ["workspaceId"] }] });

/**
 * One deployment, from the request to what the platform answered: who asked (a person, or EVE for a person), under
 * which authority, which verified artifact (with its digest), which FeltKit operation ran, and the provider's
 * identifiers. Unknown outcomes stay unknown until reconciled; they are never retried blindly. Artifact-only targets
 * (container, hosted, self-hosted) end `built`: FeltKit verified the artifact, and there is nothing remote to confirm.
 */
export const deployments = app.collection("deployments", {
  workspaceId: s.string(),
  status: s.enum(["requested", "validating", "submitted", "ready", "built", "failed", "canceled", "unknown"]),
  environment: s.enum(["preview", "production"]),
  targetId: s.ref(deployTargets),
  target: s.object({ name: s.string(), platform: s.string(), projectId: s.optional(s.string()) }),
  source: s.object({
    taskId: s.string(),
    objectiveId: s.string(),
    files: s.array(s.object({ path: s.string(), sha256: s.string(), bytes: s.integer() }), { maxItems: 200 }),
    digest: s.string(),
  }),
  initiatedBy: s.object({ type: s.enum(["human", "eve"]), id: s.string(), name: s.optional(s.string()), onBehalfOf: s.optional(s.object({ id: s.string(), type: s.optional(s.string()) })) }),
  authorization: s.object({
    capability: s.string(),
    permission: s.string(),
    grantRef: s.optional(s.string()),
    approvalRef: s.optional(s.string()),
    delegationId: s.optional(s.string()),
  }),
  operation: s.object({ feltkit: s.string(), steps: s.array(s.string()) }),
  channelId: s.optional(s.string()),
  messageId: s.optional(s.string()),
  providerDeploymentId: s.optional(s.string()),
  url: s.optional(s.string({ maxLength: 500 })),
  inspectorUrl: s.optional(s.string({ maxLength: 500 })),
  log: s.optional(s.string({ maxLength: 8000 })),
  failure: s.optional(s.object({ code: s.string(), message: s.string({ maxLength: 2000 }) })),
  requestedAt: s.number(),
  submittedAt: s.optional(s.number()),
  completedAt: s.optional(s.number()),
  publishedAt: s.optional(s.number()),
  reconciledAt: s.optional(s.number()),
}, { ...WS, indexes: [{ fields: ["status"] }, { fields: ["requestedAt"] }, { fields: ["targetId"] }] });
