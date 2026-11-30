# Code provenance

Measured by `node scripts/provenance.mjs` at commit `a83fce6` (base `origin/main`), against FeltKit's generator
`create-feltkit@0.3.18` (the FeltKit version of the repository's first commit). Code lines: language-aware,
blank lines and comments removed. See the script's header for the method.

## Authored code (6081 code lines)

| Category | Code lines | Share | What it is |
|---|--:|--:|---|
| Generated scaffold, unchanged | 199 | 3.3% | Lines of FeltKit's template still identical, in the 12 files that started from it |
| Scaffold, modified or added | 860 | 14.1% | Lines changed or added in those files |
| Original: Multiplayer | 2180 | 35.8% | Multiplayer's own code, from its history before this work |
| Original: EVE, the fleet and deploying | 2842 | 46.7% | This work (commits on this branch, not on `origin/main`) |

Tests and end-to-end scripts, not counted above: 1922 lines (Multiplayer) and 493 lines (EVE and deploying).

## Not authored here

| Category | Measured |
|---|---|
| Generated artifacts | 358 lines (codegen output, FeltKit's generated agent capability list) |
| Excluded | 51 files (lockfile, documentation, screenshots, images, prebuilt guest binaries, licence) |
| Platform dependencies | 502,156 lines of published JavaScript in 26 packages, reused (below) |

| Package | Version | JS files | Lines |
|---|---|--:|--:|
| react-dom | 19.3.1 | 40 | 215,318 |
| vite | 8.3.8 | 16 | 57,708 |
| @feltdb/core | 0.25.0 | 188 | 54,003 |
| @feltdb/feltkit | 0.5.4 | 176 | 50,349 |
| unkernel | 0.3.0-261130-3ef745b | 11 | 49,002 |
| eve | 1.1.2 | 2188 | 26,162 |
| @appport/services | 0.20.0 | 93 | 16,710 |
| @appport/protocol | 1.5.0 | 23 | 6,761 |
| @appport/core | 1.8.0 | 37 | 5,583 |
| react | 19.3.1 | 24 | 4,999 |
| @appport/eve-world-feltdb | 0.1.1 | 31 | 4,340 |
| @appport/integration | 1.2.8 | 23 | 4,268 |
| @appport/server | 1.5.0 | 8 | 1,334 |
| @appport/sdk | 1.13.0 | 6 | 1,265 |
| @appport/client | 1.2.0 | 11 | 1,171 |
| @appport/mcp | 1.5.0 | 7 | 811 |
| @appport/schema | 1.1.6 | 6 | 581 |
| @appport/resolver-client | 0.3.1 | 3 | 485 |
| @appport/resolver-core | 0.2.0 | 6 | 426 |
| @appport/transport-http | 1.1.11 | 1 | 226 |
| @appport/mobile | 1.0.15 | 1 | 202 |
| @appport/transport-electron | 1.0.21 | 5 | 142 |
| @appport/authorization | 1.2.0 | 1 | 141 |
| @appport/transport-websocket | 1.0.15 | 1 | 95 |
| @appport/transport-tauri | 1.0.15 | 1 | 44 |
| @appport/transport-inprocess | 1.0.21 | 1 | 30 |

Platform code is shown to make the leverage visible, never as code written for this submission. Its line counts are of
published, built JavaScript (some of it bundled), so they size the platform; they do not compare with authored lines.

## Origin not established

- `fleet/sse-sanitizer/go.mod`: no language rule (counted nowhere)
The FX and SSE-sanitizer guest binaries (`fleet/guestbin/`) came prebuilt from the earlier EVE-on-unkernel repository;
the sanitizer's source is `fleet/sse-sanitizer/`. They are excluded, not counted as authored.

## Per file

| File | Kind | Code lines | Detail |
|---|---|--:|---|
| `.env.example` | original | 13 | 8 Multiplayer, 5 EVE/deploy |
| `.gitignore` | scaffold | 12 | 9 unchanged, 3 changed |
| `.nvmrc` | original | 1 | 0 Multiplayer, 1 EVE/deploy |
| `agent/agent.ts` | original | 23 | 0 Multiplayer, 23 EVE/deploy |
| `agent/channels/eve.ts` | original | 3 | 0 Multiplayer, 3 EVE/deploy |
| `agent/lib/deterministic.ts` | original | 178 | 0 Multiplayer, 178 EVE/deploy |
| `agent/lib/feltkit-capabilities.json` | generated | 338 |  |
| `agent/tools/deploy_check.ts` | original | 3 | 0 Multiplayer, 3 EVE/deploy |
| `agent/tools/deploy_preview.ts` | original | 3 | 0 Multiplayer, 3 EVE/deploy |
| `agent/tools/deploy_production.ts` | original | 5 | 0 Multiplayer, 5 EVE/deploy |
| `agent/tools/deploy_status.ts` | original | 3 | 0 Multiplayer, 3 EVE/deploy |
| `agent/tools/deploy_targets.ts` | original | 3 | 0 Multiplayer, 3 EVE/deploy |
| `agent/tools/fleet_artifacts_list.ts` | original | 3 | 0 Multiplayer, 3 EVE/deploy |
| `agent/tools/fleet_artifacts_read.ts` | original | 3 | 0 Multiplayer, 3 EVE/deploy |
| `agent/tools/fleet_machines_provision.ts` | original | 3 | 0 Multiplayer, 3 EVE/deploy |
| `agent/tools/fleet_machines_release.ts` | original | 3 | 0 Multiplayer, 3 EVE/deploy |
| `agent/tools/fleet_machines_verify.ts` | original | 3 | 0 Multiplayer, 3 EVE/deploy |
| `agent/tools/fleet_objective_finish.ts` | original | 3 | 0 Multiplayer, 3 EVE/deploy |
| `agent/tools/fleet_objective_state.ts` | original | 3 | 0 Multiplayer, 3 EVE/deploy |
| `agent/tools/fleet_tasks_review.ts` | original | 3 | 0 Multiplayer, 3 EVE/deploy |
| `agent/tools/fleet_tasks_run.ts` | original | 3 | 0 Multiplayer, 3 EVE/deploy |
| `deployer/component.ts` | original | 268 | 0 Multiplayer, 268 EVE/deploy |
| `e2e/continuity.e2e.mjs` | test | 95 | 95 Multiplayer, 0 EVE/deploy |
| `e2e/multiplayer.e2e.cjs` | test | 325 | 325 Multiplayer, 0 EVE/deploy |
| `e2e/personalos-anywhere.e2e.mjs` | test | 408 | 408 Multiplayer, 0 EVE/deploy |
| `feltkit/_authz.ts` | original | 83 | 74 Multiplayer, 9 EVE/deploy |
| `feltkit/_compose.ts` | original | 69 | 69 Multiplayer, 0 EVE/deploy |
| `feltkit/_context.ts` | original | 62 | 62 Multiplayer, 0 EVE/deploy |
| `feltkit/_foundry.ts` | original | 102 | 0 Multiplayer, 102 EVE/deploy |
| `feltkit/_generated/api.ts` | generated | 20 |  |
| `feltkit/_ops.ts` | original | 83 | 77 Multiplayer, 6 EVE/deploy |
| `feltkit/_personalos.ts` | original | 79 | 79 Multiplayer, 0 EVE/deploy |
| `feltkit/_util.ts` | original | 20 | 20 Multiplayer, 0 EVE/deploy |
| `feltkit/activity.ts` | original | 18 | 18 Multiplayer, 0 EVE/deploy |
| `feltkit/admin.ts` | original | 33 | 0 Multiplayer, 33 EVE/deploy |
| `feltkit/agents.ts` | original | 96 | 96 Multiplayer, 0 EVE/deploy |
| `feltkit/app.ts` | scaffold | 347 | 19 unchanged, 328 changed |
| `feltkit/attachments.ts` | original | 50 | 50 Multiplayer, 0 EVE/deploy |
| `feltkit/channels.ts` | original | 153 | 153 Multiplayer, 0 EVE/deploy |
| `feltkit/demo.ts` | original | 77 | 76 Multiplayer, 1 EVE/deploy |
| `feltkit/deploy.ts` | original | 393 | 0 Multiplayer, 393 EVE/deploy |
| `feltkit/fleet.ts` | original | 276 | 0 Multiplayer, 276 EVE/deploy |
| `feltkit/foundry.ts` | original | 130 | 0 Multiplayer, 130 EVE/deploy |
| `feltkit/inbox.ts` | scaffold | 15 | 15 unchanged, 0 changed |
| `feltkit/me.ts` | original | 74 | 74 Multiplayer, 0 EVE/deploy |
| `feltkit/messages.ts` | original | 194 | 187 Multiplayer, 7 EVE/deploy |
| `feltkit/personalos.ts` | original | 156 | 156 Multiplayer, 0 EVE/deploy |
| `feltkit/policies.ts` | original | 42 | 42 Multiplayer, 0 EVE/deploy |
| `feltkit/presence.ts` | original | 22 | 22 Multiplayer, 0 EVE/deploy |
| `feltkit/reports.ts` | original | 113 | 0 Multiplayer, 113 EVE/deploy |
| `feltkit/workspaces.ts` | original | 22 | 22 Multiplayer, 0 EVE/deploy |
| `fleet/component.ts` | original | 255 | 0 Multiplayer, 255 EVE/deploy |
| `fleet/sse-sanitizer/main.go` | original | 130 | 0 Multiplayer, 130 EVE/deploy |
| `index.html` | scaffold | 16 | 15 unchanged, 1 changed |
| `package.json` | scaffold | 67 | 17 unchanged, 50 changed |
| `public/theme.js` | scaffold | 4 | 4 unchanged, 0 changed |
| `scripts/demo-artifact.mjs` | original | 78 | 78 Multiplayer, 0 EVE/deploy |
| `scripts/demo-seed.ts` | original | 25 | 25 Multiplayer, 0 EVE/deploy |
| `scripts/demo-server.mjs` | original | 29 | 28 Multiplayer, 1 EVE/deploy |
| `scripts/deploy-e2e.mjs` | test | 75 | 0 Multiplayer, 75 EVE/deploy |
| `scripts/deploy-failures-e2e.mjs` | test | 50 | 0 Multiplayer, 50 EVE/deploy |
| `scripts/fake-vercel/.gitignore` | test | 3 | 0 Multiplayer, 3 EVE/deploy |
| `scripts/fake-vercel/vercel` | test | 20 | 0 Multiplayer, 20 EVE/deploy |
| `scripts/foundry-run.mjs` | original | 34 | 0 Multiplayer, 34 EVE/deploy |
| `scripts/provenance.mjs` | original | 164 | 0 Multiplayer, 164 EVE/deploy |
| `src/App.tsx` | scaffold | 89 | 26 unchanged, 63 changed |
| `src/Deploy.tsx` | original | 246 | 0 Multiplayer, 246 EVE/deploy |
| `src/Foundry.tsx` | original | 399 | 0 Multiplayer, 399 EVE/deploy |
| `src/main.tsx` | scaffold | 14 | 14 unchanged, 0 changed |
| `src/styles.css` | scaffold | 428 | 14 unchanged, 414 changed |
| `src/theme.tsx` | scaffold | 46 | 46 unchanged, 0 changed |
| `src/ui.tsx` | original | 96 | 96 Multiplayer, 0 EVE/deploy |
| `src/Workspace.tsx` | original | 689 | 668 Multiplayer, 21 EVE/deploy |
| `tests/deploy.test.ts` | test | 204 | 0 Multiplayer, 204 EVE/deploy |
| `tests/foundry.test.ts` | test | 141 | 0 Multiplayer, 141 EVE/deploy |
| `tests/functional.test.ts` | test | 207 | 207 Multiplayer, 0 EVE/deploy |
| `tests/helpers.ts` | test | 89 | 89 Multiplayer, 0 EVE/deploy |
| `tests/personalos.test.ts` | test | 344 | 344 Multiplayer, 0 EVE/deploy |
| `tests/policy-acceptance.test.ts` | test | 134 | 134 Multiplayer, 0 EVE/deploy |
| `tests/security.test.ts` | test | 320 | 320 Multiplayer, 0 EVE/deploy |
| `tsconfig.json` | scaffold | 16 | 15 unchanged, 1 changed |
| `vite.config.ts` | scaffold | 5 | 5 unchanged, 0 changed |
