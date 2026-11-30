/**
 * Getting an operator into Studio, FeltKit's dashboard, from the app: where the environment's keys (the Vercel token,
 * the deployed app's FeltDB settings, FX's model key…) are entered into FeltKit's credential custody, and the model is
 * chosen. Nothing here stores or reads a key; Studio does, through AppPort Services' `credential.store`.
 *
 * Only operators (the app-level `operator` role: Ada in development; `npx feltkit operator grant` in production) may
 * ask. In development Studio opens with the environment's admin token, as `feltkit dev` prints it (Studio answers on
 * this machine only). In production FeltKit signs a one-time operator grant with the environment's operator key
 * (`feltkit operator grant`); Studio is served only when the deployment sets FELTKIT_DASHBOARD=1.
 *
 * A public demo (scripts/demo-server.mjs) runs the development environment for everyone: every visitor can be Ada, an
 * operator. There, Studio is offered only with the demo owner's passphrase (DEMO_ADMIN_PASSPHRASE, a deployment
 * secret), and not at all without one: the admin token opens everything Studio can do.
 */
import { fail, s } from "@feltdb/feltkit";
import { timingSafeEqual } from "node:crypto";
import { execFile } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { app } from "./app.js";

const same = (a: string, b: string) => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));

export const studio = app.action({
  access: "feltkit.operations.read",
  args: { passphrase: s.optional(s.string({ maxLength: 200 })) },
  handler: async (ctx, { passphrase }) => {
    const p = ctx.auth.requirePrincipal();
    if (process.env.MULTIPLAYER_PUBLIC_DEMO === "1") {
      const expected = process.env.DEMO_ADMIN_PASSPHRASE ?? "";
      if (!expected) fail("FAILED_PRECONDITION", "Studio is not offered on this public demo. Its owner sets DEMO_ADMIN_PASSPHRASE to open it.");
      if (!passphrase || !same(passphrase, expected)) fail("FORBIDDEN", "This public demo's Studio needs its owner's passphrase.", { passphrase: true } as any);
    }
    if (!ctx.environment.production) {
      const file = join(process.env.FELTKIT_STATE_DIR ? join(process.env.FELTKIT_STATE_DIR, "..") : join(process.cwd(), ".feltkit", ctx.environment.name), "admin-token");
      if (!existsSync(file)) fail("UNAVAILABLE", "This environment has no admin token: open Studio from the link `feltkit dev` prints.");
      return { url: `/_feltkit/#token=${readFileSync(file, "utf8").trim()}`, mode: "development" as const, note: "Studio for this development environment (this machine only)." };
    }
    // Production: a one-time grant for this operator, signed by FeltKit's own CLI with the environment's operator key.
    const bin = join(process.cwd(), "node_modules", "@feltdb", "feltkit", "bin", "feltkit.js");
    const out = await new Promise<string>((resolve, reject) =>
      execFile(process.execPath, [bin, "operator", "grant", "--id", p.id, "--role", "operator", "--env", ctx.environment.name, "--json", ...(p.displayName ? ["--name", p.displayName] : [])], { cwd: process.cwd(), timeout: 30_000, env: { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "", ...(process.env.FELTKIT_OPERATOR_KEY ? { FELTKIT_OPERATOR_KEY: process.env.FELTKIT_OPERATOR_KEY } : {}) } }, (error, stdout, stderr) =>
        error ? reject(new Error(String(stderr || error.message).trim().split("\n").pop())) : resolve(stdout)),
    ).catch((e) => fail("UNAVAILABLE", `FeltKit could not sign an operator grant here: ${e.message}. Production Studio needs FELTKIT_DASHBOARD=1 and FELTKIT_OPERATOR_KEY.`));
    const r = JSON.parse(out);
    const url = typeof r.url === "string" ? new URL(r.url).pathname + new URL(r.url).hash : typeof r.grant === "string" ? `/_feltkit/#grant=${encodeURIComponent(r.grant)}` : null;
    if (!url) fail("UNAVAILABLE", "FeltKit returned no sign-in link.");
    return { url, mode: "production" as const, note: "A one-time production Studio sign-in for you (expires soon; keep it private)." };
  },
});
