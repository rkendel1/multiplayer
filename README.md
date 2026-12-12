# Multiplayer

**Multiplayer is a real-time collaborative workspace for people and AI agents. Conversation becomes coordination,
agents become workers, and execution produces evidence.**

It is built on [FeltKit](https://getfeltkit.com). Its agent, **EVE**, is asked for work in any room, runs that work
in isolated Linux machines, accepts it only from evidence, and can deploy what it verified. Deploying is a native
capability that **people and EVE use alike**, backed by FeltKit's own deployment, with **Vercel** as the preferred
target.

![Asked in a room: EVE builds, verifies and deploys a preview; the result is in the thread](docs/screenshots/eve/deploy-room.png)

## What it does

- **People and agents collaborate in shared workspaces:** channels, direct messages, threads, files, presence,
  invitations and roles.
- **EVE coordinates work and delegates execution.** Write `@eve <objective>` in a room; EVE plans it into tasks.
- **FX workers execute in isolated Linux-on-WASM environments.** Each task gets its own
  [unkernel](https://www.npmjs.com/package/unkernel) machine: a Linux kernel compiled to WebAssembly, booted inside
  the app's own process.
- **Workers create real files and run real verification.** EVE reads the files and runs commands against them in the
  machine; their exit codes and output are the evidence. A worker saying "done" is never acceptance.
- **EVE integrates the results:** a later task receives an earlier task's files as inputs, from FeltDB.
- **People review the work and ask for iterations** in the same thread: "The navigation is broken on mobile. Fix it
  and redeploy." builds on the earlier objective's files.
- **Verified work can be deployed**, by a person or by EVE, through the same capability, to Vercel (preferred) or any
  other FeltKit deploy target.

## How it works

| Component | Responsibility |
|---|---|
| Multiplayer | Collaboration, communication, presence, artifacts and review: rooms, threads, the request card under a message, the Board, deployment history |
| EVE | Planning, orchestration, delegation and evaluation: an [eve](https://www.npmjs.com/package/@appport/eve) agent FeltKit builds, runs and supervises (`agent/`) |
| FX | Task execution and verification inside a machine (`fleet/guestbin/fx`, an aarch64 coding agent), or a shell script for EVE's deterministic mode |
| unkernel | The isolated Linux-on-WASM machine each task runs in (`fleet/component.ts`) |
| FeltKit | The application foundation: FeltDB state, accounts and workspaces, live queries, components, durable work, credential custody, Studio, and **deployment** (`feltkit deploy`, `feltkit vercel deploy`) |
| AppPort | Capability discovery, authorization and invocation: EVE's tools and the Deploy button call the same capabilities, under the same roles, grants and approvals |
| Vercel | Hosting and the preferred deployment target (Cloudflare, Fly.io, AppBoundry and artifact-only targets are available too) |

Everything runs in one Node 26 runtime started by `npm run dev`: the app, EVE (a child process FeltKit supervises),
the fleet component and its unkernel machines (worker threads), and the deployer component.

## Deploying: one capability for people and EVE

Deploying is not an integration bolted onto the agent. It is an AppPort capability that a person and EVE both
exercise, with the same authority model and the same evidence (`feltkit/deploy.ts`):

| Capability | Who | What it does |
|---|---|---|
| `deploy.preview` | Members; EVE within the asking person's grant | A Vercel preview, or an artifact-only build (container, hosted, self-hosted) |
| `deploy.production` | Owners and admins, on a target that allows production; EVE only with **a person's approval of the exact call** (`approval: "required"`) | A production deployment: Vercel, Cloudflare, Fly.io, AppBoundry |
| `deploy.targets`, `deploy.check`, `deploy.status` | Readers | Where the workspace may deploy (Vercel first), whether a task is a deployable verified artifact, a deployment's state |

**It reuses FeltKit's deployment.** FeltKit's Vercel support is a CLI (`npx feltkit vercel deploy`); its functions
are not exported as a library. So the deployer component (`deployer/component.ts`) runs FeltKit's own commands on the
trusted host, with their supported arguments, in the deployment's own directory:

1. **Materialize** the verified task's files from FeltDB, checking each file's SHA-256 and the artifact's digest.
2. **Validate** with `feltkit deploy --target vercel`: FeltKit builds the backend and frontend and boots the
   production build against throwaway state to prove it serves.
3. **Deploy** with `feltkit vercel deploy --dir <artifact> --environment preview|production` (Cloudflare and Fly.io:
   `feltkit cloudflare|fly deploy`; AppBoundry: `feltkit deploy --target appboundry`).
4. **Report** what the platform answered: `ready` only with the URL Vercel gave (FeltKit's printout), the provider's
   deployment id and inspector URL; `failed` with the platform's own words; `unknown` when the host stopped
   mid-deploy, which blocks a blind redeploy until it is reconciled against Vercel (`vercel inspect`).

There is no second Vercel client, deployment lifecycle or project-linking logic in this repository. The only Vercel
specifics are the project link file `vercel link` would write, and reading the `Inspect:` line Vercel prints.

**A deployment is a record, not a URL** (`deployments` in `feltkit/app.ts`): workspace and room, target and platform,
preview or production, the initiator (a person, or EVE *for* a person), the authorization (capability, permission,
the work grant and approval EVE acted under), the source artifact (task, files and digest), the FeltKit operation and
version, the provider's id, URL and inspector URL, every step with its time, failure, and a log scrubbed of secrets.
It is announced in the request's thread, and `@deploy` publishes the answer there. **Deployments** in the sidebar
keeps the history after the conversation moves on, and EVE reads it (`fleet_objective_state`) for follow-up work.

![Under the request: the task, its files, the check EVE ran, its review, and two deployments, one by EVE and one by Ada](docs/screenshots/eve/deploy-work.png)

![A deployment's evidence: authority, FeltKit operation, steps, times, files and log](docs/screenshots/eve/deploy-evidence.png)

## Architecture and trust boundaries

```mermaid
flowchart LR
  subgraph Callers
    P["Person<br/>Deploy button"]
    E["EVE<br/>deploy_preview / deploy_production tools"]
  end
  subgraph Trusted["Trusted: the app's process (one Node 26 runtime)"]
    A["AppPort capability<br/>deploy.preview / deploy.production<br/>roles · work grant · approval"]
    DB[("FeltDB<br/>deployments · artifacts · journal")]
    D["Deployer component<br/>holds the platform tokens"]
    F["feltkit deploy --target vercel<br/>feltkit vercel deploy"]
  end
  subgraph Untrusted["Untrusted: unkernel guests"]
    G["FX workers<br/>write files, run checks<br/>no deploy credentials"]
  end
  P --> A
  E --> A
  A -- "record + durable work" --> DB
  DB -- "verified files + digests" --> D
  D --> F --> V["Vercel (preferred)<br/>or another FeltKit target"]
  V -- "URL · deployment id · status" --> D -- "report" --> DB
  G -- "captured files (SHA-256)" --> DB
  DB -- "published to the room" --> R["Multiplayer room"]
```

- **Where credentials live.** The Vercel token (and Cloudflare, Fly.io and AppBoundry tokens, and the deployed app's
  FeltDB settings) are FeltKit credentials (`credential-ref:vercel`, …) in FeltKit's custody: an encrypted vault in
  development, `FELTKIT_CREDENTIAL_<ID>` in production. Only the deployer declares them, and it passes a token only
  into the one FeltKit process that deploys, which hands it to the Vercel CLI in its environment, never its command
  line. Child processes get a minimal environment (never this host's own `FELTKIT_*`, `FELTDB_*` or model keys).
  Credentials never reach the fleet, FX guests, generated sources, room messages, model prompts or logs: the
  end-to-end check searches every stored record for them.
- **Where code executes.** Workers' code runs only inside unkernel guests. The deployed application's build runs on
  the trusted host, in the deployment's own directory, through FeltKit.
- **How delegation works.** EVE acts as its worker, under the work grant of the person who asked, so it can never do
  what that person could not: a guest's EVE is refused (`The work grant does not cover this call`). Production needs
  `deploy.production` and, for EVE, a person's approval of exactly that call. Revoking a target stops the next
  deployment, for people and EVE alike.
- **How evidence is preserved.** Each step is committed with the change it describes (the `journal` audit trail and
  the `deployments` record), in FeltDB. Only the fleet may report what a machine did, and only the deployer what a
  platform answered (`fleet.report`, `deploy.report`).

The **Board** (sidebar) shows every step, newest first, with each part of the system it passed through: People,
EVE, the model, FeltKit, AppPort, the Fleet, unkernel, the worker, the Deployer, the Platform and FeltDB.

![The Board: deploy steps from request to the platform's answer](docs/screenshots/eve/deploy-board.png)

## Getting started

Requires **Node 26** (`.nvmrc`).

```bash
npm install
```

```bash
npm run dev
```

Open <http://localhost:3000/?as=ada>. Ada is a development user and the environment's operator. Create a workspace:
EVE, the fleet and the deployer join it when its owner opens it.

**Keys, in Studio.** As Ada, open **Workspace settings → Keys and models → Open Studio**, then in Studio
**Services → Credentials → New credential reference**, and **Set value**:

| Reference | Value |
|---|---|
| `credential-ref:vercel` | A Vercel token (vercel.com → Account Settings → Tokens) |
| `credential-ref:deploy-feltdb` | The deployed app's FeltDB settings, `FELTDB_URL=… FELTDB_APPLICATION_ID=… FELTDB_TOKEN=…` on one line (`npx feltdb init-managed` writes them to `.env.local`) |
| `credential-ref:xai` | Optional: FX's model key, for workers that reason. Or pick an OpenAI-compatible model in Studio → Models |
| `credential-ref:cloudflare`, `fly`, `appboundry` | Optional: other deploy targets |

The settings page shows which are set (never their values). Or from a terminal: `npx feltkit credential set vercel`.

![Studio: Services → Credentials](docs/screenshots/eve/studio-credentials.png)

**A deploy target.** In **Workspace settings → Deploy targets**, add a Vercel target with the project id (`prj_…`)
and team id (`team_…`) from the Vercel project's settings. Leave **Allow production** off for previews only.

**EVE's model.** Set `XAI_API_KEY` (or `AI_GATEWAY_API_KEY`) before `npm run dev`. Without one, EVE runs its
**deterministic controller** (`agent/lib/deterministic.ts`): scripted choices over real machines, files, checks,
authorization and deployments, for two objectives: the `add.sh` example and the launch countdown below.

```bash
npm test
```

54 tests against real FeltDB and real authorization; one policy-acceptance case fails exactly as it does without
this work. More: [docs/MULTIPLAYER.md](docs/MULTIPLAYER.md) (Studio and the `feltkit` commands, configuration,
PersonalOS, the public demo deployment).

**Builds run member-supplied code: off by default.** An artifact is code a workspace member (or EVE, for them)
wrote. Installing, building and boot-checking it runs that code as this server's user, next to every workspace's data
and this server's secrets. So the deployer builds nothing unless an operator declares the host a dedicated, isolated
build host with `DEPLOYER_UNTRUSTED_BUILDS=this-host`; otherwise each deployment fails with `CONFIGURATION` and says
why, and `/_deployer/` reports `unconfigured`. When enabled, the artifact must take `@feltdb/feltkit` from the
registry (never a `file:`, `link:`, git or URL dependency it ships, whose bin the deployer would run) and npm runs no
lifecycle scripts. That narrows what a build runs but cannot remove it: FeltKit builds and boots the artifact's code.
Do not enable it on a host that serves workspaces until builds run in an isolated machine.

## Demo: from a sentence to a verified, deployed preview

1. In `#general`: **`@eve Build the launch countdown as a FeltKit app, verify it, and deploy a preview.`**
2. EVE provisions a machine; the worker writes a five-file FeltKit application; EVE runs a structure check in the
   machine (exit 0), accepts the task, picks the Vercel target, checks the artifact is deployable, and calls
   `deploy.preview`. The deployer runs FeltKit's build, boot check and Vercel deployment.
3. The thread shows the request, `@deploy`'s answer with the preview URL and deployment id, and EVE's verdict.
   **Show work** opens the machine, files, check, review and deployment evidence.
4. Reply in the thread: **`@eve The navigation is broken on mobile. Fix it and redeploy.`** EVE reads the earlier
   objective, takes its accepted files as inputs, fixes the navigation, verifies the fix, and deploys a new preview.
5. Deploy the same artifact yourself: **Show work → ▲ Deploy… → Deploy preview**. Same capability, same record,
   initiated by you.

To run the demo **without a Vercel account**, point FeltKit at the stand-in Vercel CLI (FeltKit's supported
`FELTKIT_VERCEL_CLI` override). FeltKit's whole deployment runs unchanged against it; it prints what `vercel` prints,
and fake URLs:

```bash
DEPLOYER_UNTRUSTED_BUILDS=this-host EVE_MODEL=deterministic FELTKIT_VERCEL_CLI=$PWD/scripts/fake-vercel/vercel FELTKIT_CREDENTIAL_VERCEL=placeholder-vercel-token-1234 FELTKIT_CREDENTIAL_DEPLOY_FELTDB="FELTDB_URL=https://feltdb.example.test FELTDB_APPLICATION_ID=app_demo FELTDB_TOKEN=placeholder-feltdb-token-5678" npm run dev
```

The two `FELTKIT_CREDENTIAL_*` values are placeholders (they override what Studio stored), and the check below
searches every stored record for them. Then run the demo end to end and check it:

```bash
node scripts/deploy-e2e.mjs
```

It covers the demo above, a person deploying through the same capability, a guest's EVE being refused, revoking a
target, and that no credential value appears in anything stored. The failure paths (a build Vercel rejects, a
deployment cut off after Vercel accepted it, reconciled with `vercel inspect`):

```bash
DEPLOYER_UNTRUSTED_BUILDS=this-host DEPLOYER_DEPLOY_TIMEOUT_MS=8000 EVE_MODEL=deterministic FELTKIT_VERCEL_CLI=$PWD/scripts/fake-vercel/vercel FELTKIT_CREDENTIAL_VERCEL=placeholder-vercel-token-1234 FELTKIT_CREDENTIAL_DEPLOY_FELTDB="FELTDB_URL=https://feltdb.example.test FELTDB_APPLICATION_ID=app_demo FELTDB_TOKEN=placeholder-feltdb-token-5678" npm run dev
```

```bash
node scripts/deploy-failures-e2e.mjs
```

**What was verified, and what was not.** Everything above ran against the real stack (FeltKit 0.6.3, real unkernel
machines, FeltKit's real build and deployment commands) with the stand-in Vercel CLI. No deployment to a real Vercel
account was made while building this: none was available. With a real token, project and FeltDB settings, the same
code runs the real Vercel CLI (`npx vercel`).

## How much was scaffolded, and how much was written

Measured by `node scripts/provenance.mjs` (reproducible; method in the script's header) against FeltKit's generator
`create-feltkit@0.3.18`, the FeltKit version Multiplayer started from. Code lines are language-aware (blank lines and
comments removed). Full report: [docs/PROVENANCE.md](docs/PROVENANCE.md).

| Category | Code lines | Share of authored code |
|---|--:|--:|
| Generated scaffold, unchanged | 199 | 3.3% |
| Scaffold, modified or added | 860 | 14.1% |
| Original: Multiplayer | 2,180 | 35.8% |
| Original: EVE, the fleet and deploying (this branch) | 2,842 | 46.7% |
| **Authored, total** | **6,081** | |

Not counted as authored: tests and end-to-end scripts (1,922 Multiplayer, 493 this branch), 358 generated lines
(codegen, FeltKit's generated agent capability list), and **about 502,000 lines of published platform JavaScript**
reused from FeltKit, FeltDB, AppPort, EVE, unkernel, React and Vite. The last number shows the leverage; none of it was
written for this submission. "This branch" includes code ported from the earlier EVE-on-unkernel repository (the
fleet's machine handling and the FX SSE sanitizer's Go source).

## License

MIT. See [LICENSE](LICENSE).
