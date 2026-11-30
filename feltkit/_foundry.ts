/**
 * EVE Foundry's shared rules (foundry.ts, fleet.ts, reports.ts). Not functions themselves.
 */
import { fail } from "@feltdb/feltkit";
import { LIMITS, journal, machines, objectives } from "./app.js";

export type Actor = { id: string; type: string; name?: string };

/** The verified caller as an actor: a person, EVE (the agent's worker) or the fleet component. */
export function actorOf(ctx: any): Actor {
  const p = ctx.auth.requirePrincipal();
  const type = p.type === "user" ? "person" : p.id.startsWith("component:") ? "fleet" : "eve";
  return { id: p.id, type, ...(p.displayName ? { name: p.displayName } : {}) };
}

/** One step in an objective's journal, committed with the change it describes. */
export async function note(ctx: any, objectiveId: string, type: string, data: Record<string, unknown> = {}) {
  await journal.record(ctx, { subject: "objective", id: objectiveId, type, data });
}

export async function requireRunning(ctx: any, objectiveId: string) {
  const o = await ctx.db.get(objectives, objectiveId);
  if (!o) fail("NOT_FOUND", `No objective ${objectiveId}.`);
  if (o.status !== "running") fail("FAILED_PRECONDITION", `Objective ${objectiveId} is ${o.status}, not running.`);
  return o;
}

/** A machine EVE may use now: it exists, its objective is running, and the fleet reported it ready. */
export async function requireMachine(ctx: any, machineId: string, { ready = true } = {}) {
  const m = await ctx.db.get(machines, machineId);
  if (!m) fail("NOT_FOUND", `No machine ${machineId}.`);
  await requireRunning(ctx, m.objectiveId);
  if (ready && m.status !== "ready") fail("FAILED_PRECONDITION", `Machine ${machineId} is ${m.status}, not ready.`);
  return m;
}

export const LIVE = ["booting", "ready", "busy"] as const;

export async function liveMachines(ctx: any) {
  const out = [];
  for (const status of LIVE) out.push(...(await ctx.db.find(machines, { status })));
  return out;
}

export async function assertCapacity(ctx: any) {
  const live = await liveMachines(ctx);
  if (live.length >= LIMITS.machines) {
    fail("FAILED_PRECONDITION", `All ${LIMITS.machines} machines are in use. Release one first.`);
  }
}

/** Ask the fleet to stop every live machine of an objective (recorded as durable work in this transaction). */
export async function releaseAll(ctx: any, objectiveId: string) {
  const ms = await ctx.db.find(machines, { objectiveId });
  for (const m of ms) {
    if (m.status === "stopped" || m.status === "error" || m.status === "lost") continue;
    ctx.afterCommit.work("fleet", "release", { machineId: m.id });
  }
}

/** Wait in an action until `read` returns something `done` accepts, or the deadline passes. */
export async function waitFor<T>(ctx: any, read: () => Promise<T>, done: (v: T) => boolean, timeoutMs: number): Promise<T> {
  const until = Date.now() + timeoutMs;
  let value = await read();
  while (!done(value)) {
    if (Date.now() > until) return value;
    if (ctx.signal?.aborted) fail("CANCELLED" as any, "The caller cancelled.");
    await new Promise((r) => setTimeout(r, 250));
    value = await read();
  }
  return value;
}

export const now = () => Date.now();

/** The session's workspace: every Foundry record is stamped with it (the collections are tenant-scoped). */
export function ws(ctx: any): string {
  return ctx.auth.tenant?.id ?? fail("FAILED_PRECONDITION", "Open a workspace first.");
}
