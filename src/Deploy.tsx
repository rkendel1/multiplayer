/**
 * Deploying, for people: the same capabilities EVE calls (deploy.preview, deploy.production), invoked from the room.
 * Nothing here deploys: it asks the app, which records the deployment and hands it to the deployer, and it shows the
 * record as it changes. A deployment is shown ready only with the URL the platform gave.
 */
import { useEffect, useState } from "react";
import { useAuth, useMutation, useQueryState, useFeltKit } from "@feltdb/feltkit/react";
import { api } from "../feltkit/_generated/api";
import type { useToasts } from "./ui";

type Toasts = ReturnType<typeof useToasts>;

const STATUS: Record<string, { label: string; tone: string }> = {
  requested: { label: "Requested", tone: "run" },
  validating: { label: "Building and verifying", tone: "run" },
  submitted: { label: "Submitted", tone: "run" },
  ready: { label: "Ready", tone: "ok" },
  built: { label: "Built", tone: "ok" },
  failed: { label: "Failed", tone: "bad" },
  canceled: { label: "Canceled", tone: "muted" },
  unknown: { label: "Outcome unknown", tone: "warn" },
};

function Pill({ status }: { status: string }) {
  const s = STATUS[status] ?? { label: status, tone: "muted" };
  return <span className={`ef-pill ${s.tone}`}>{s.tone === "run" ? <span className="ef-spin" aria-hidden /> : null}{s.label}</span>;
}

/** One deployment, live: what was deployed, by whom, under what authority, and what the platform answered. */
export function DeploymentCard({ id, toasts }: { id: string; toasts: Toasts }) {
  const d = useQueryState(api.deploy.detail, { id });
  const reconcile = useMutation(api.deploy.reconcile);
  const cancel = useMutation(api.deploy.cancel);
  const [open, setOpen] = useState(false);
  const r: any = d.data;
  if (!r) return null;
  const who = r.initiatedBy.type === "eve" ? `EVE${r.initiatedBy.onBehalfOf ? ` for ${r.initiatedBy.onBehalfOf.id.replace(/^.*:/, "")}` : ""}` : (r.initiatedBy.name ?? r.initiatedBy.id);
  return (
    <section className={`ef-deploy ${STATUS[r.status]?.tone ?? ""}`} aria-label="Deployment">
      <div className="ef-request-head">
        <span aria-hidden>{r.target.platform === "vercel" ? "▲" : "⬢"}</span>
        <strong>{r.environment === "production" ? "Production" : r.status === "built" ? "Build" : "Preview"} · {r.target.name}</strong>
        <span className="muted small">{r.target.platform}</span>
        <Pill status={r.status} />
        <span className="grow" />
        {r.status === "unknown" ? <button className="small" onClick={() => void reconcile({ id }).catch(toasts.error)}>Reconcile with {r.target.platform}</button> : null}
        {r.status === "requested" || r.status === "validating" ? <button className="ghost small" onClick={() => void cancel({ id }).catch(toasts.error)}>Cancel</button> : null}
        <button className="ghost small" aria-expanded={open} onClick={() => setOpen(!open)}>{open ? "Less ▴" : "Evidence ▾"}</button>
      </div>
      {r.url ? <p className="ef-deploy-url"><a href={r.url} target="_blank" rel="noreferrer">{r.url.replace(/^https:\/\//, "")}</a>{r.inspectorUrl ? <> · <a href={r.inspectorUrl} target="_blank" rel="noreferrer">inspect</a></> : null}</p> : null}
      {r.failure ? <p className="small error-text">{r.failure.code}: {r.failure.message.split("\n").slice(-2).join(" ")}</p> : null}
      <p className="small muted">Initiated by {who} · artifact {r.source.digest.slice(0, 12)} ({r.source.files.length} files){r.providerDeploymentId ? ` · deployment ${r.providerDeploymentId}` : ""}</p>
      {open ? (
        <dl className="ef-deploy-facts small">
          <dt>Authority</dt><dd>{r.authorization.capability} ({r.authorization.permission}){r.authorization.grantRef ? `, grant ${r.authorization.grantRef}` : ""}{r.authorization.approvalRef ? `, approval ${r.authorization.approvalRef}` : ""}</dd>
          <dt>Operation</dt><dd><code>{r.operation.feltkit}</code></dd>
          <dt>Steps</dt><dd>{r.operation.steps.length ? r.operation.steps.join(" → ") : "—"}</dd>
          <dt>Times</dt><dd>requested {new Date(r.requestedAt).toLocaleTimeString()}{r.submittedAt ? `, submitted ${new Date(r.submittedAt).toLocaleTimeString()}` : ""}{r.completedAt ? `, settled ${new Date(r.completedAt).toLocaleTimeString()}` : ""}{r.reconciledAt ? `, reconciled ${new Date(r.reconciledAt).toLocaleTimeString()}` : ""}</dd>
          <dt>Files</dt><dd>{r.source.files.map((f: any) => <code key={f.path} title={f.sha256}>{f.path} </code>)}</dd>
          {r.log ? <><dt>Log</dt><dd><pre className="ef-pre">{r.log.slice(-3000)}</pre></dd></> : null}
        </dl>
      ) : null}
    </section>
  );
}

/** Under an accepted task: deploy it (the same capability EVE uses), and its deployments so far. */
export function DeployPanel({ taskId, toasts }: { taskId: string; toasts: Toasts }) {
  const auth = useAuth();
  const client = useFeltKit();
  const check = useQueryState(api.deploy.check, { taskId });
  const targets = useQueryState(api.deploy.targets, {});
  const history = useQueryState(api.deploy.history, { taskId });
  const [open, setOpen] = useState(false);
  const [targetId, setTargetId] = useState("");
  const [env, setEnv] = useState<"preview" | "production">("preview");
  const [busy, setBusy] = useState(false);
  if (!auth.can("deploy.preview") && !(history.data ?? []).length) return null;
  const list = (targets.data ?? []) as any[];
  const target = list.find((t) => t.id === targetId) ?? list[0];
  const canProduction = auth.can("deploy.production") && target?.production;
  const go = async () => {
    if (!target) return;
    setBusy(true);
    try {
      const fn = env === "production" ? api.deploy.production : api.deploy.preview;
      const r: any = await client.action(fn, { taskId, targetId: target.id });
      if (r.status === "ready") toasts.info(`Ready: ${r.url}`);
      else if (r.status === "built") toasts.info("Artifact built and verified.");
      setOpen(false);
    } catch (e) {
      toasts.error(e);
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="ef-deploy-panel">
      {(history.data ?? []).map((d: any) => <DeploymentCard key={d.deploymentId} id={d.deploymentId} toasts={toasts} />)}
      {auth.can("deploy.preview") ? (
        open ? (
          <div className="ef-deploy-form">
            {check.data && !check.data.deployable ? <p className="small error-text">{check.data.reason}</p> : null}
            {!list.length ? <p className="small muted">No deploy targets in this workspace yet. An admin adds one in Workspace settings (Vercel is preferred).</p> : (
              <>
                <label className="field">Target
                  <select value={target?.id ?? ""} onChange={(e) => { setTargetId(e.target.value); setEnv("preview"); }}>
                    {list.map((t) => <option key={t.id} value={t.id}>{t.name} · {t.label}{t.preferred ? " (preferred)" : ""}</option>)}
                  </select>
                </label>
                <label className="field">Environment
                  <select value={env} onChange={(e) => setEnv(e.target.value as any)}>
                    {target?.preview ? <option value="preview">{target.platform === "vercel" ? "Preview" : "Build (artifact only)"}</option> : null}
                    {canProduction ? <option value="production">Production</option> : null}
                  </select>
                </label>
                <div className="ef-actions">
                  <button disabled={busy || !check.data?.deployable || (env === "preview" ? !target?.preview : !canProduction)} onClick={() => void go()}>{busy ? "Deploying…" : env === "production" ? "Deploy to production" : target?.platform === "vercel" ? "Deploy preview" : "Build"}</button>
                  <button className="ghost small" onClick={() => setOpen(false)}>Close</button>
                  <span className="small muted">Artifact {check.data?.digest?.slice(0, 12) ?? "…"} · {check.data?.files ?? 0} files</span>
                </div>
              </>
            )}
          </div>
        ) : <button className="small secondary" onClick={() => setOpen(true)}>▲ Deploy…</button>
      ) : null}
    </div>
  );
}

const PLATFORMS: Array<{ id: string; label: string }> = [
  { id: "vercel", label: "Vercel (preferred)" },
  { id: "cloudflare", label: "Cloudflare Containers" },
  { id: "fly", label: "Fly.io" },
  { id: "appboundry", label: "AppBoundry" },
  { id: "container", label: "Container artifact" },
  { id: "hosted", label: "Hosted artifact (Managed FeltDB)" },
  { id: "self-hosted", label: "Self-hosted artifact" },
  { id: "appboundry-self-hosted", label: "AppBoundry self-hosted artifact" },
];

/** Workspace settings: where this workspace may deploy. Admins add and revoke; revoking stops the next deployment. */
export function DeployTargets({ canManage, toasts }: { canManage: boolean; toasts: Toasts }) {
  const targets = useQueryState(api.deploy.targets, {});
  const add = useMutation(api.deploy.addTarget);
  const revoke = useMutation(api.deploy.revokeTarget);
  const [f, setF] = useState<Record<string, string>>({ platform: "vercel", name: "" });
  const [prod, setProd] = useState(false);
  const set = (k: string) => (e: { target: { value: string } }) => setF({ ...f, [k]: e.target.value });
  const submit = async () => {
    try {
      await add({ name: f.name, platform: f.platform as any, allowProduction: prod, ...Object.fromEntries(["projectId", "orgId", "flyOrg", "cloudflareAccountId", "appboundryUrl", "appboundryHost"].filter((k) => f[k]).map((k) => [k, f[k]])) });
      setF({ platform: "vercel", name: "" });
      setProd(false);
    } catch (e) { toasts.error(e); }
  };
  return (
    <section className="fk-section agent-box">
      <h3>Deploy targets</h3>
      <p className="muted small">Where people and EVE may deploy verified work, with FeltKit's own deployment. Vercel is preferred; every FeltKit target is available. Tokens are the environment's (<code>npx feltkit credential set vercel</code>), never stored here.</p>
      <ul className="ef-targets">
        {((targets.data ?? []) as any[]).map((t) => (
          <li key={t.id}><strong>{t.name}</strong> <span className="muted small">{t.label}{t.production ? " · production allowed" : t.preview ? " · previews" : ""}</span>{canManage ? <button className="ghost small" onClick={() => void revoke({ id: t.id }).catch(toasts.error)}>Revoke</button> : null}</li>
        ))}
        {targets.data && !targets.data.length ? <li className="muted small">None yet.</li> : null}
      </ul>
      {canManage ? (
        <div className="ef-target-form">
          <select value={f.platform} onChange={set("platform")} aria-label="Platform">{PLATFORMS.map((p) => <option key={p.id} value={p.id}>{p.label}</option>)}</select>
          <input placeholder="Name (e.g. Launch site)" value={f.name} onChange={set("name")} />
          {f.platform === "vercel" ? <><input placeholder="Vercel project id (prj_…)" value={f.projectId ?? ""} onChange={set("projectId")} /><input placeholder="Vercel team id (team_…)" value={f.orgId ?? ""} onChange={set("orgId")} /></> : null}
          {f.platform === "fly" ? <input placeholder="Fly organization" value={f.flyOrg ?? ""} onChange={set("flyOrg")} /> : null}
          {f.platform === "cloudflare" ? <input placeholder="Cloudflare account id" value={f.cloudflareAccountId ?? ""} onChange={set("cloudflareAccountId")} /> : null}
          {f.platform === "appboundry" ? <><input placeholder="AppBoundry portal (https://…)" value={f.appboundryUrl ?? ""} onChange={set("appboundryUrl")} /><input placeholder="Host (optional)" value={f.appboundryHost ?? ""} onChange={set("appboundryHost")} /></> : null}
          {["vercel", "cloudflare", "fly", "appboundry"].includes(f.platform) ? <label className="small"><input type="checkbox" checked={prod} onChange={(e) => setProd(e.target.checked)} /> Allow production</label> : null}
          <button className="small" disabled={!f.name?.trim()} onClick={() => void submit()}>Add target</button>
        </div>
      ) : null}
    </section>
  );
}

/** Every deployment the caller can see, newest first: the history that outlives the conversation. */
export function DeploymentsScreen({ onBack, toasts }: { onBack: () => void; toasts: Toasts }) {
  const history = useQueryState(api.deploy.history, { limit: 50 });
  return (
    <div className="settings-view foundry">
      <header className="conv-head">
        <button className="icon-btn back" onClick={onBack} aria-label="Back to conversations">‹</button>
        <h1>▲ Deployments</h1>
      </header>
      <div className="foundry-body">
        <p className="muted ef-board-lead">Every deployment you can see (its room's), newest first, by a person or by EVE through the same capability. A deployment is ready only with the URL the platform gave; an unknown outcome waits to be reconciled.</p>
        {history.error ? <p className="error-text">{history.error.message}</p> : null}
        {!history.data ? <p className="muted">Loading…</p> : !history.data.length ? <p className="muted">No deployments yet. Ask <span className="mention">@eve</span> to build, verify and deploy, or deploy an accepted task from its request.</p> : (
          <div className="ef-deploy-list">{history.data.map((d: any) => <DeploymentCard key={d.deploymentId} id={d.deploymentId} toasts={toasts} />)}</div>
        )}
      </div>
    </div>
  );
}

/** The keys this app uses, where each goes, and what it is for. Values are entered in Studio, never here. */
const KEYS: Array<{ id: string; what: string; check: (h: { deployer: any; fleet: any }) => boolean | null }> = [
  { id: "vercel", what: "Vercel token (vercel.com → Account Settings → Tokens). The preferred deploy target.", check: (h) => h.deployer ? h.deployer.checks?.vercel?.state === "ready" : null },
  { id: "deploy-feltdb", what: "The deployed app's FeltDB settings: its URL, application id and token, as the KEY=value lines `npx feltdb init-managed` writes, on one line. Vercel and Cloudflare need them.", check: (h) => h.deployer ? h.deployer.checks?.feltdb?.state === "ready" : null },
  { id: "xai", what: "FX's model key (xAI), for workers that reason instead of running scripts. Or choose an OpenAI-compatible model in Studio → Models.", check: (h) => h.fleet ? h.fleet.checks?.fx?.state === "ready" : null },
  { id: "cloudflare", what: "Cloudflare API token, for Cloudflare targets.", check: (h) => h.deployer ? /cloudflare: set/.test(h.deployer.checks?.other?.detail ?? "") : null },
  { id: "fly", what: "Fly.io API token (fly tokens create deploy), for Fly targets.", check: (h) => h.deployer ? /fly: set/.test(h.deployer.checks?.other?.detail ?? "") : null },
  { id: "appboundry", what: "AppBoundry deploy token, for AppBoundry targets.", check: (h) => h.deployer ? /appboundry: set/.test(h.deployer.checks?.other?.detail ?? "") : null },
];

/**
 * For operators: open Studio, FeltKit's dashboard, where the environment's keys are entered (Services → Credentials →
 * New credential reference) and models chosen (Models). Shows which keys are set, from the components' health.
 */
export function OperatorSetup({ toasts }: { toasts: Toasts }) {
  const auth = useAuth();
  const client = useFeltKit();
  const [health, setHealth] = useState<{ deployer: any; fleet: any }>({ deployer: null, fleet: null });
  const [busy, setBusy] = useState(false);
  const load = async () => {
    const get = (path: string) => fetch(path, { headers: { accept: "application/json" } }).then((r) => (r.ok ? r.json() : null)).catch(() => null);
    setHealth({ deployer: await get("/_deployer/"), fleet: await get("/_fleet/") });
  };
  useEffect(() => { void load(); }, []);
  if (!auth.can("feltkit.operations.read")) return null;
  const open = async () => {
    setBusy(true);
    const tab = window.open("about:blank", "_blank");
    try {
      const r: any = await client.action(api.admin.studio, {}).catch(async (e: any) => {
        if (e?.code !== "FORBIDDEN" || !/passphrase/.test(String(e?.message))) throw e;
        const passphrase = window.prompt("This is a public demo. The owner's passphrase opens Studio:") ?? "";
        return client.action(api.admin.studio, { passphrase });
      });
      if (tab) tab.location.href = r.url; else location.href = r.url;
      toasts.info(`${r.note} In Studio: Services → Credentials → New credential reference.`);
    } catch (e) {
      tab?.close();
      toasts.error(e);
    } finally {
      setBusy(false);
    }
  };
  return (
    <section className="fk-section agent-box">
      <h3>Keys and models (operators)</h3>
      <p className="muted small">The environment's keys live in FeltKit's credential custody, entered in Studio: <strong>Services → Credentials → New credential reference</strong>, then <strong>Set key</strong>. They are never shown again, never sent to EVE's machines, and never stored in this workspace. EVE's own model is set when the server starts (<code>XAI_API_KEY</code> or <code>AI_GATEWAY_API_KEY</code>; without one EVE runs its deterministic controller).</p>
      <table className="ef-keys">
        <tbody>
          {KEYS.map((k) => {
            const ok = k.check(health);
            return (
              <tr key={k.id}>
                <td><code>credential-ref:{k.id}</code></td>
                <td>{ok === null ? <span className="muted small">…</span> : ok ? <span className="ef-pill ok">Set</span> : <span className="ef-pill warn">Not set</span>}</td>
                <td className="small muted">{k.what}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
      <div className="ef-actions">
        <button disabled={busy} onClick={() => void open()}>{busy ? "Opening…" : "Open Studio"}</button>
        <button className="ghost small" onClick={() => void load()}>Refresh status</button>
      </div>
    </section>
  );
}
