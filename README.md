# EVE Builder: EVE directs workers in unkernel machines, inside Multiplayer

**An EVE builder contest submission.** EVE, an [eve](https://www.npmjs.com/package/@appport/eve) agent, takes an
objective, plans it into tasks, and gives each task to a worker in its **own Linux machine**
([unkernel](https://www.npmjs.com/package/unkernel): a real Linux kernel compiled to WebAssembly, booted inside the
app). Workers write real files. EVE accepts work only from evidence: the files, and commands it runs against them.
Every step is on the **Board**, with each part of the system that took part.

It is a [FeltKit](https://getfeltkit.com) application built into Multiplayer, a real-time workspace for people
and agents, so EVE works where the team already talks. One runtime, Node 26: `npm run dev` starts the app, EVE,
the fleet and the machines.

```bash
npm install
```

```bash
npm run dev
```

Open `http://localhost:3000/?as=ada`, create a workspace (EVE joins it), and in #general write:

> `@eve Produce a POSIX shell script add.sh that adds two integer arguments and prints the sum. First write findings.md describing the interface, including a negative number. Then implement add.sh using only that file as input. Then validate by executing the script for 2 40, 0 0, and -3 5, and write validation.md with the observed lines.`

EVE takes it from the room: the request appears under your message, live for everyone in the room, and EVE answers
in the thread. **Show work** opens what it did, or its Board, right there. No model key is needed to see it work:
EVE then runs a deterministic controller over real machines (see [EVE](#eve-the-room-agent) for models).

![Asked in a room: EVE's request under the message, and its answer in the thread](docs/screenshots/eve/room-request.png)

![Show work → Board: every step, and each part of the system that took part](docs/screenshots/eve/room-board.png)

It reimplements an earlier version (a hand-written orchestrator and a TanStack UI) on FeltKit: state in FeltDB,
the machines in a FeltKit component that only reports through functions, EVE's tools as AppPort capabilities under
the asking person's grant. The rest of this README is Multiplayer's, with EVE's section below.

---

# Multiplayer

**A real-time workspace for people and AI agents. It is an open-source starter built on [FeltKit](https://getfeltkit.com), by [Boundry](https://boundry.company).**

Multiplayer covers what a team chat product needs:
- **Workspaces:** public and private channels, direct and group messages.
- **Conversation:** threads, reactions, file sharing, search, presence, typing indicators, unread counts and notifications.
- **Accounts and access:** accounts, invitations, roles, and an audit trail.
- **A room agent, EVE (`@eve`):** ask it for work in any room. It assigns tasks to workers in their own Linux
  machines (unkernel), accepts work only from evidence, and answers in the thread; the work shows under the message
  for everyone in the room. The **Board** shows every step and each part of the system that took part. See
  [EVE](#eve-the-room-agent).

It is meant to be read and changed. The whole app is about 2,400 lines, and almost all of it is your
application. Sign-in, sessions, workspaces, memberships, invitations, the account screens,
background agent runs, file transfer and live updates come from FeltKit.

It is also meant to be **operated**. Besides its code, the app has a control surface: FeltKit Studio and
the `feltkit` commands. Use them to inspect, configure and run the app without editing source. See
[Code and Control](#your-application-has-two-interfaces-code-and-control).

![Two people in the same workspace](docs/screenshots/04-two-sessions.png)

## Quick start

Requires Node 26 (`.nvmrc`). The app, EVE, the unkernel machines and the fleet all run on it, started by one `npm run dev`.

```bash
npm install
```

```bash
npm run dev
```

Open <http://localhost:3000>.
- **Create an account.** Use a password, or **E-mail me a sign-in link**. In development the e-mail, with its link and 8-digit code, is printed in the terminal.
- **Or sign in as a development identity:** Ada, Grace or Alan. `?as=ada` signs a window in as that identity.
- **Then create a workspace,** or choose **Open sample workspace** for Northwind Labs: sample colleagues, a launch discussion, a private channel and a DM. EVE joins either when its owner opens it.

To be two people at once, use two browser profiles or a private window.
- **Invite people.** Owners and admins invite someone by e-mail from **＋ Invite people**. The invitee opens the link, signs in with the invited address and joins.
- **Manage the workspace.** Members, roles, removal, renaming and invitations are under **⚙ Workspace settings**.
- **Your account.** Name, address, password and sessions are under your name in the top bar.

### EVE, the room agent

EVE is the room agent. Ask it in any room, like a colleague: `@eve <objective>`. It plans tasks (research, then implementation, then
validation), and each task runs in its **own Linux machine**: [unkernel](https://www.npmjs.com/package/unkernel), a
real Linux kernel compiled to WebAssembly, booted in this app's process (aarch64 Alpine, 256 MiB, about 0.1 s after
the first boot). A worker inside the machine writes real files. EVE reads them and runs them before it accepts
anything. A worker saying "done" is never acceptance.

1. **It is there.** EVE joins a workspace when an owner or admin opens it: FeltKit admits EVE's worker with the
   `eve` role, the fleet (`component:fleet`, which owns the machines) joins with `fleet`, and `@eve` resolves in
   every room. Nobody needs a special permission to ask: whoever can post in a room can ask EVE there.
2. **Ask it.** `@eve <objective>` in any room or thread. Sending the message records the request with it, in the
   same transaction. The asker's session hands it to EVE, which works under the asker's grant: it can never do more
   than they could. If their browser closed first, the request waits under the message with **Hand it to EVE**.
   One objective runs at a time in a workspace (machines are shared); anyone in the room can **Stop** it.
3. **Watch it in the room.** Under the message, everyone who can read the room sees its state live. **Show work**
   toggles the detail: each task's machine (id, kernel, boot time), the worker's claim, the files it wrote (size and
   SHA-256), the commands EVE ran in the machine with their exact output and exit code, and EVE's review; the
   **Board** tab shows every step with the parts that took part. EVE posts its verdict in the thread.
4. **The workspace's Board** (**EVE → Board** in the sidebar) shows every request you can see, across rooms. Filter
   by part: People, EVE, the model, FeltKit, AppPort, the Fleet, unkernel, the worker (FX or a script) and FeltDB.

![Show work: machines, files, commands and reviews, under the message](docs/screenshots/eve/objective.png)

![The workspace's Board](docs/screenshots/eve/board.png)

`@assistant` (Multiplayer's earlier room agent) now asks EVE, and the add buttons for `@assistant` and
`@personalos` are no longer offered. Their code (`feltkit/agents.ts`, `feltkit/personalos.ts`) stays, so
workspaces that already have them keep working and their tests still run.

**What is enforced, not just shown**

- **Only the fleet reports what a machine did** (`fleet.report`, held only by `component:fleet`). EVE asks for work;
  it cannot write a result. `tests/foundry.test.ts` checks that a person (and so EVE) is refused.
- **Success needs evidence.** `fleet.objective.finish` refuses `accomplished: true` unless the objective has an
  accepted task and a check that exited 0.
- **Inputs come from captured files.** A later task's inputs are earlier tasks' files, read from FeltDB, never a
  host path; a file that was not captured is refused before anything runs.
- **Evidence outlives the machine.** Files are captured into FeltDB with their digest when a task finishes, so they
  stay readable after the machine is released, the process restarts or the fleet is replaced.
- **Restarts are honest.** Machines live only in the process. After a restart, a machine recorded as live is marked
  `lost` the first time work reaches it, and what was running on it is `interrupted` (outcome unknown), never retried
  blindly.
- **Per room.** A request belongs to the room it was asked in: only people who can read that room see it, its
  machines or its files (private rooms stay private), and nothing crosses workspaces (tenant-scoped).
- **Only the asker hands it over**, since EVE works under their grant.

**Models.** With no key, EVE runs a **deterministic controller** (`agent/lib/deterministic.ts`): its choices are
scripted, everything else is real (machines, files, commands, authorization, evidence), and its workers are shell
scripts, labelled **Script worker**. It plans only the example objective and closes anything else as not
accomplished, saying why. For real reasoning:

| | Set | Default model |
|---|---|---|
| EVE (the controller) | `XAI_API_KEY`, or `AI_GATEWAY_API_KEY` | `grok-4.5` / `xai/grok-4.5`; `EVE_MODEL` overrides, `EVE_MODEL=deterministic` forces the scripted one |
| FX (the worker in each machine) | Studio → **Models** (an OpenAI-compatible model), or `npx feltkit credential set xai` | `FX_MODEL` with the credential, default `grok-4.5` |

FX ([`fleet/guestbin/fx`](fleet/guestbin), an aarch64 coding agent, 0.0.18) runs inside each machine. Its model
calls go through `fleet/guestbin/sse-sanitizer` (source in `fleet/sse-sanitizer/`), a loopback proxy in the guest
that drops one streaming event FX cannot parse. Its key goes only to FX's process in the guest; verification
commands never receive it, and outputs are redacted. The fleet's health (`/_feltkit/health`, `/_fleet/`) says
whether FX has a model.

**Where it lives**

| Path | What |
|---|---|
| `feltkit/app.ts` | The `eve` and `fleet` roles, the `fleet` component, the `eve` agent, and the collections (`objectives`, `machines`, `foundryTasks`, `checks`, `artifacts`, the `journal` audit trail) |
| `feltkit/foundry.ts` | What people do: hand a request over, stop it, watch it, the Board; who may see what (the room) |
| `feltkit/messages.ts`, `feltkit/_foundry.ts` | `@eve` in a message records the request with it; EVE's replies in the thread |
| `feltkit/fleet.ts` | EVE's tools: the `fleet.*` capabilities. Each records durable work for the fleet in its transaction and waits for the fleet's report |
| `feltkit/reports.ts` | What the fleet reports (only it may) |
| `fleet/component.ts` | The fleet: boots unkernel machines, runs FX or scripts and EVE's commands in them, captures files |
| `agent/` | EVE: `agent.ts` (model), `instructions.md`, one tool per capability, the deterministic controller |
| `src/Foundry.tsx` | The request card under a message (Show work, its Board), EVE joining a workspace, the Board screen |

**From the command line**, with `npm run dev` running: `npm run foundry:run` signs in as Ada, creates a workspace,
adds EVE and the fleet, asks `@eve` the example in #general, and prints what was recorded (machines, tasks,
commands, files with digests) and EVE's reply in the thread.

### PersonalOS (`@personalos`)

> Hidden in this build: EVE is the room agent, and the **Add @personalos** button is not offered. What follows
> describes the code that remains (`feltkit/personalos.ts`), for workspaces that already have it.

PersonalOS is a personal assistant that people summon here. It works in **each person's own
PersonalOS account**, not the workspace's. It is a relay (`feltkit/personalos.ts`, an `app.agent`
like the room agent), not a second assistant.

- **Understanding, identity and authority are PersonalOS's.** PersonalOS understands the request and
  resolves who is asking through Resolver. AuthBoundry decides what they may do. Tasks, memory,
  approvals and the audit trail stay in PersonalOS.
- **This app vouches for two things only.** It vouches for the authenticated sender, and it delivers
  bounded context the sender could already read: the thread, or the latest 25 messages. The contract
  is PersonalOS's `docs/INTERACTION-CONTRACT.md`.

To use it:

1. An admin chooses **✦ Add @personalos**.
2. Each person links their own account: in PersonalOS, **Settings → Connected surfaces → Connect
   Multiplayer**, then send `link XXXX-XXXX` to PersonalOS in a direct message here.
3. Mention it, `@PersonalOS remind me to follow up with Sarah tomorrow at 9am`, or DM it. It
   answers in the thread.
   - Anything that needs approval waits in PersonalOS. The outcome is posted back here by a signed
     event (`POST /webhooks/inbound/<id>`, handled by `personalos:inbound`), whether or not anyone
     has the conversation open.
   - In shared conversations it never posts your private PersonalOS data.

Configuration:

- `PERSONALOS_URL`.
- The bridge token as a FeltKit credential, `personalos-bridge`. Get the token from
  `npx feltkit session create --type service --id multiplayer --role bridge` in PersonalOS, then set
  it with `feltkit credential set personalos-bridge` or `FELTKIT_CREDENTIAL_PERSONALOS_BRIDGE`. The
  declared `personalos` integration uses it; app code never holds it.
- The event signing secret, shared with PersonalOS's endpoint, as `personalos-events` (or
  `FELTKIT_CREDENTIAL_PERSONALOS_EVENTS`).
- The inbound integration, registered once in Studio: `POST /services/webhooks/integrations`
  `{ provider: "personalos", signingCredentialRef: "credential-ref:personalos-events" }`.
- `MULTIPLAYER_INSTANCE`.

End to end, with real Resolver, AuthBoundry and AppPort Services: `node e2e/personalos-anywhere.e2e.mjs`.
See PersonalOS `docs/ANYWHERE.md`.

## Your application has two interfaces: Code and Control

**Code** builds the application: it defines behavior and extends what the app can do. **Control**
configures, inspects, manages and operates it. It is one application with one operating experience.
The code shows how quickly you can build; Control shows how much you don't have to build again.

| Code (`feltkit/`, `src/`) | Control (Studio and `feltkit` commands) |
|---|---|
| Define application behavior | Configure application behavior |
| Define collections and schemas | Inspect and manage application data |
| Implement authorization rules | Manage application configuration |
| Define agent capabilities | Configure integrations, models and credentials |
| Build application features | Operate the deployed application |
| Change application logic | Manage the environment |

The boundary is deliberate. Control changes what the code already allows: which endpoints receive
events, which model and key an agent uses, configuration values, credentials. A new feature, rule or
collection is still code.

### Open Studio (development)

`npm run dev` prints the addresses it serves:

```
  App        http://localhost:3000
  Dashboard  http://localhost:3000/_feltkit/#token=fka_…
  AppPort    http://localhost:3000/appport  (4 capabilities)
  MCP        http://localhost:3000/mcp  (agents; needs a session from `feltkit session create --type agent`)
```

Open the **Dashboard** link. The token in it is the sign-in. It is this machine's development admin
token, kept under `.feltkit/development`, and Studio removes it from the address bar once loaded. Studio
binds to `127.0.0.1` only. Pages that act through AppPort Services have an **Act as** menu with the
development identities. Ada holds the `operator` role, so choose her to configure services.

![FeltKit Studio: overview of Multiplayer](docs/screenshots/06-studio-overview.png)

What you can do there without code:

| Screen | What it does for Multiplayer |
|---|---|
| **Overview** | Where state lives, record and function counts, recent calls and denials. |
| **Data** | Browse and edit every collection (`participants`, `channels`, `messages`…) and FeltKit's own records, with their schemas. |
| **Capabilities** | The functions and the AppPort capabilities other apps and agents can call (`messages.post`…); run them as any identity. |
| **Services** | Files, Notifications, Webhooks, Configuration, Intelligence and Credentials: each one's state and its own management page. |
| **Services → Webhooks** | Register an endpoint for `message.posted`. FeltKit generates the signing secret, signs (`X-AppPort-Signature`), retries and records every delivery. |
| **Services → Configuration** | Variables and credential references for this environment. |
| **Models / Intelligence** | The provider, model and API key for FeltKit's operations agent (Studio's **Agent**). The room agent's composer stays deterministic until you give `compose` a model in code. |
| **Agent** | Diagnose a job or a webhook delivery, and hand a problem off to a coding agent. |
| **Activity** | Every call, with its identity, transport, writes and outcome; denials are listed. |
| **Readiness** | Real checks of storage, credentials, identity, roles, model and background work before you deploy. |

![Studio's services: what is set up and what is not](docs/screenshots/07-studio-services.png)

**Try it: send messages to another system, no code.**
1. Open **Services → Webhooks**.
2. Enter an endpoint URL and tick `message.posted`.
3. Keep **Generate a new signing secret**, then choose **Register endpoint**. Studio shows the secret once; give it to the receiver.
4. Post a message in the app. The delivery appears under **Recent deliveries**.

In a public channel the event carries the text. Private channels, direct messages and groups send ids only (`feltkit/messages.ts`).

![A registered endpoint and its deliveries](docs/screenshots/08-studio-webhooks.png)

### Studio in production

Production Studio is off unless you turn it on, and it answers verified operators only:

1. Set `FELTKIT_DASHBOARD=1` and `FELTKIT_OPERATOR_KEY` (32+ random bytes) on the deployment. The `.env.local` that `npx feltkit deploy` writes has `# FELTKIT_DASHBOARD=1` ready to uncomment.
2. Sign in with a one-time link, signed with that operator key:

```bash
npx feltkit manage
```

Or issue a grant for a specific person and role:

```bash
npx feltkit operator grant --id you --role operator
```

3. Open `https://<your app>/_feltkit/`.

In production, Studio lets operators do the following:
- inspect jobs, webhook deliveries, agent tasks, integrations, activity and readiness;
- register webhook endpoints;
- retry failed jobs;
- approve, reject and retry agent actions;
- test the model.

It deliberately does not serve data browsing or edits, function runs, or the services console.
Production configuration changes go through the commands below, on the host.

### Control from the command line

| Command | What it does |
|---|---|
| `npx feltkit inspect` | What the app is, where its state lives, what it is doing. |
| `npx feltkit readiness --env production` | Real checks before and after deploying; exit code 1 when one fails. |
| `npx feltkit model set --provider anthropic --model <model> --api-key-stdin` | Choose the model (OpenAI, Anthropic, Ollama or any OpenAI-compatible endpoint) and store its key. |
| `npx feltkit credential set <credential-ref:id>` | Store a secret from a hidden prompt; `credential status` lists every reference and whether it is set, never values. |
| `npx feltkit config export --out config.json` | The environment's non-secret configuration: variables, webhook endpoints, schedules. |
| `npx feltkit config import config.json --env production --dry-run` | Plan, then apply, the same configuration elsewhere. Secrets are never in the document. |
| `npx feltkit session create --id ops-bot --role operator --type agent` | A session for an external agent (here, an operations agent) to use `/mcp` or `/appport`. |
| `npx feltkit migrate` | Check and apply schema changes as one transaction. |
| `npx feltkit backup create` | Back up the app's state (`backup verify`, `backup restore`). |
| `npx feltkit deploy --target container` | Build, verify and write a deployment (see [Deploy](#deploy)). |
| `npx feltkit docs` | FeltKit's documentation, offline. |

`npx feltkit --help` lists every command. `npx feltkit <command> --help` explains one.

## How it is built

| Concern | Where |
|---|---|
| Data model | `feltkit/app.ts`: roles, accounts, workspaces (`auth.tenant`), services, and the collections. Workspace data is declared `{ tenant: … }`, so FeltKit scopes every read and write to the session's workspace. |
| Authorization | `feltkit/_authz.ts`: one policy for every function, over HTTP, AppPort and MCP alike: private channels, DMs, and the agent's queue. The workspace and role come from the session, never from the request. |
| Functions | `feltkit/*.ts`: queries and mutations, some published as AppPort capabilities for other apps and agents. |
| UI | `src/`: React. FeltKit's components handle sign-in, invitations, workspace switching, workspace settings and account settings. `styles.css` sets the look, and FeltKit's components pick up its `--accent`, `--surface`, `--ink`, `--line` and `--radius`. |
| Live updates | FeltKit's live queries re-run only when a write could change them. A post in #random does not re-run #general's message list. |
| Files | FeltKit file links. Uploads and downloads go over short-lived links issued only after the conversation is authorized. |

More detail is in [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

## Configuration

Development needs nothing. For production, copy `.env.example` to `.env.local` and set:

| Variable | Why |
|---|---|
| `FELTKIT_AUTH_SECRET` | 32+ random bytes (`openssl rand -base64 32`), the same on every process. It derives sign-in link, invitation and CSRF tokens. |
| `FELTKIT_PUBLIC_URL` | The https URL people open the app at. E-mailed links point there. |
| `MAILPORT_URL`, `MAILPORT_API_KEY` | Account e-mail (sign-in links, verification, invitations) through [Mailerport](https://www.npmjs.com/package/mailerport). Register the sender `auth@…` you set in `feltkit/app.ts`. |
| `FELTKIT_DASHBOARD=1`, `FELTKIT_OPERATOR_KEY` | Production Studio for operators ([Studio in production](#studio-in-production)). |
| `FELTKIT_CREDENTIAL_<ID>` | A credential's value, such as a webhook signing secret or a model API key; it wins over any stored value. |

Change `email: { from: … }` in `feltkit/app.ts` to your own domain before you deploy.

## Deploy

```bash
npm run build
```

```bash
npm start
```

`npm start` serves the built app. Or let FeltKit build, verify the build boots, and write a deployment you run:

```bash
npx feltkit deploy --target container
```

- **`container`** (the default): the app and its database state on a volume, in one container.
- **Other targets:** `hosted` and `self-hosted` (Managed FeltDB, or a FeltDB server you operate), `vercel`, `cloudflare` and `fly`. `npx feltkit deploy --help` describes each.

Serve it over HTTPS: browser sessions are `__Host-` cookies.

AppBoundry artifacts are not supported yet. AppBoundry hosts do not provide accounts, workspaces or
application agents, so `feltkit build --target appboundry` stops and says why.

## Test

```bash
npm test
```

There are 25 functional, security and agent tests, each against a fresh database. They cover:
- cross-workspace access;
- private channels and DMs;
- roles and invitations;
- removed members;
- file access;
- agent permissions;
- live-query invalidation.

```bash
npm run test:e2e
```

There are 21 browser checks: two desktop sessions and a phone, against `feltkit dev`. They cover:
- sign-in, invitations by e-mailed code, workspaces and settings, the account screen;
- real-time delivery, typing, presence, reactions, threads, files, unread counts;
- the agent, reconnection and recovery.

They need [Playwright](https://playwright.dev) with Chromium:

```bash
npm i -D playwright
```

```bash
npx playwright install chromium
```

Screenshots are written to `e2e/screenshots/`.

## Make it yours

- **Rename it.** Change `name` in `feltkit/app.ts`; it names the database namespace.
- **Roles.** Edit the `roles` and `auth.tenant.roles` in `feltkit/app.ts`; the screens follow the server's rules.
- **Data.** Add a collection with `{ tenant: { field: "workspaceId" } }` and it is scoped to the workspace with no extra code.
- **Agent.** Give the agent a model in `compose`, or add agents with `app.agent`.
- **Events.** Declare more in `services.webhooks.events` and emit them with `ctx.afterCommit.webhooks.emit()`; operators subscribe to them in Studio.

## About

Multiplayer is made by [Boundry](https://boundry.company), the company behind [FeltKit](https://getfeltkit.com).
Questions and contributions are welcome at [github.com/rkendel1/multiplayer](https://github.com/rkendel1/multiplayer).

## Public demo deployment

This starter deploys as a public demo: visitors skip sign-in and land in the app, with demo data loaded. Every
FeltKit starter does it the same way, with FeltKit's own Fly.io deployment.

### Deploy the demo to Fly.io

```bash
npm run deploy:demo
```

```bash
npx feltkit fly deploy
```

`deploy:demo` builds and verifies FeltKit's normal Fly.io artifact (`npx feltkit deploy --target fly`, in
`.feltkit/deploy`), then `scripts/demo-artifact.mjs` changes only how the container starts. `npx feltkit fly deploy`
deploys it exactly as it would a production build: it creates the Fly app and its volume the first time.

- The demo is its own Fly app, **`multiplayer-demo`** (https://multiplayer-demo.fly.dev), never the production app `multiplayer`. To
  name it differently, set `"feltkitDemo": { "flyApp": "<name>" }` in `package.json` (or `DEMO_FLY_APP`).
- The container runs `scripts/demo-server.mjs`: the app in FeltKit's **development** environment, so its dev users
  are offered and the app signs each visitor in as the first one. Once the server is up it loads the demo data
  through the app's own functions (`scripts/demo-seed.ts`: the *Northwind Labs* sample workspace). Data and FeltKit's development files are on the Fly volume, so a redeploy
  keeps them and loads nothing twice.
- To publish a change, run both commands again.

Try the same thing locally:

```bash
npm run build
```

```bash
npm run start:demo
```

| Variable | Effect |
|---|---|
| `PORT` / `HOST` | where it listens (default: FeltKit's port from 3000, `0.0.0.0`) |
| `FELTKIT_STATE_DIR` | where the demo data lives (the Fly image sets `/data/state`) |
| `DEMO_SEED=0` | serve without loading demo data |

**Demo only.** Every visitor acts as a dev user, with that user's roles (including admin and operator roles), on
one shared copy of the data, and development mode relaxes production safeguards. Never give a demo deployment real
provider keys, credentials or customer data. For production, use `npx feltkit deploy --target fly` without
`scripts/demo-artifact.mjs`.

### Make your own FeltKit app a demo

The same four pieces work in any FeltKit app:

1. **Dev users** are who visitors become. Declare them in `feltkit/app.ts`; the first is the default, so give it
   the roles a visitor should have. FeltKit offers them only in development, never in production.

   ```ts
   dev: { users: [{ id: "ada", name: "Ada Lovelace", roles: ["admin"] }, { id: "grace", name: "Grace Hopper", roles: ["member"] }] },
   ```

2. **Sign visitors in.** Before the app shows its sign-in screen, sign in as the first dev user when the server
   offers dev users. In production the list is empty, so this does nothing there.

   ```tsx
   import { useEffect, useRef } from "react";
   import { useSession } from "@feltdb/feltkit/react";

   export function useDevSignIn() {
     const { session, signInAsDevUser } = useSession();
     const tried = useRef(false);
     useEffect(() => {
       if (session && !session.principal && session.devUsers.length && !tried.current) {
         tried.current = true;
         void signInAsDevUser(session.devUsers[0]!.id);
       }
     }, [session, signInAsDevUser]);
   }
   ```

   Multiplayer does this in `src/App.tsx`, after its `?as=<dev user>` switch.

3. **Demo data** in `scripts/demo-seed.ts`: sign in as a dev user and call your app's own functions over HTTP, the
   way a person would. Make each step safe to repeat; it runs on every start. In a multi-tenant app, create the
   tenant for the dev user visitors become (`scripts/demo-seed.ts` here does what the app's *Open sample workspace* button does, for Ada).

   ```ts
   import { createClient } from "@feltdb/feltkit/client";
   import { api } from "../feltkit/_generated/api.js";

   let token: string | null = null;
   const ada = createClient({ url: process.argv[2], session: "bearer", tokens: { get: () => token, set: (t) => void (token = t) }, context: false });
   await ada.signInAsDevUser("ada");
   // Your app's own seed function, which refuses once its data is there.
   await ada.mutation(api.demo.seed, {}).catch((e) => { if (e.code !== "FAILED_PRECONDITION") throw e; });
   ```

4. **The launcher and the Fly step**: copy `scripts/demo-server.mjs` and `scripts/demo-artifact.mjs` from this
   repository unchanged (every starter has the same files), and add the scripts:

   ```json
   "start:demo": "node scripts/demo-server.mjs",
   "deploy:demo": "feltkit deploy --target fly && node scripts/demo-artifact.mjs"
   ```

   If the seed needs other files at runtime, list them: `"feltkitDemo": { "include": ["scripts/seed.ts"] }`.

Then deploy as above: `npm run deploy:demo`, then `npx feltkit fly deploy`.

## License

[MIT](LICENSE) © Boundry
