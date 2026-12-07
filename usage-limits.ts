/**
 * Subscription usage for the active model: Anthropic and OpenAI Codex.
 * One status slot, percentages USED, and time until each window resets.
 * Install in ~/.pi/agent/extensions, then /reload. /limits shows details.
 * Uses Pi's OAuth credentials read-only; Pi remains responsible for refresh.
 */
import { getAgentDir, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const STATUS_ID = "limits";
const POLL_MS = 300_000;
const MIN_REFRESH_MS = 20_000;
const MAX_AGE_MS = 1_800_000;
const MIN_BACKOFF_MS = 300_000;
const MAX_BACKOFF_MS = 1_800_000;
const FETCH_TIMEOUT_MS = 8000;
const AUTH_PATH = join(getAgentDir(), "auth.json");
type Provider = "anthropic" | "openai-codex";
interface Credentials { access: string; accountId?: string }
interface UsageWindow { label: string; used: number; resetsAt?: number; model?: "opus" | "sonnet" }
interface Usage { windows: UsageWindow[]; extra?: number }
interface State {
  snapshot?: Usage;
  fetchedAt?: number;
  lastAttempt?: number;
  failed?: boolean;
  backoffUntil?: number;
  backoffMs?: number;
  inFlight?: Promise<void>;
}

function providerFor(model: { provider: string } | undefined): Provider | undefined {
  return model?.provider === "anthropic" || model?.provider === "openai-codex" ? model.provider : undefined;
}

export default function (pi: ExtensionAPI) {
  const states = new Map<Provider, State>();
  let ctxRef: ExtensionContext | undefined;
  let activeProvider: Provider | undefined;
  let activeModel = "";
  let timer: ReturnType<typeof setInterval> | undefined;
  let ticker: ReturnType<typeof setInterval> | undefined;
  let stopped = false;

  const current = () => {
    const state = activeProvider ? states.get(activeProvider) : undefined;
    return state?.snapshot && Date.now() - (state.fetchedAt ?? 0) <= MAX_AGE_MS ? state : undefined;
  };
  const render = () => {
    if (stopped || !ctxRef?.hasUI) return;
    const state = current();
    const status = state?.snapshot ? formatStatus(state.snapshot, activeModel, !!state.failed, activeProvider) : undefined;
    const limited = !!activeProvider && (states.get(activeProvider)?.backoffUntil ?? 0) > Date.now();
    ctxRef.ui.setStatus(STATUS_ID, status ?? (activeProvider ? (limited ? "usage rate-limited" : "usage unavailable") : undefined));
  };
  const select = (ctx: ExtensionContext, model = ctx.model) => {
    ctxRef = ctx;
    activeProvider = providerFor(model);
    activeModel = model?.id ?? "";
    render(); // Clear the old provider immediately, before awaiting any network request.
  };
  const refresh = (force = false): Promise<void> => {
    const provider = activeProvider;
    if (stopped || !provider) return Promise.resolve();
    let state = states.get(provider);
    if (!state) { state = {}; states.set(provider, state); }
    const target = state;
    if (target.inFlight) return target.inFlight;
    // Rate limited: even forced refreshes wait, or the 429 never clears.
    if (target.backoffUntil !== undefined && Date.now() < target.backoffUntil) return Promise.resolve();
    if (!force && target.lastAttempt !== undefined && Date.now() - target.lastAttempt < MIN_REFRESH_MS) return Promise.resolve();
    target.lastAttempt = Date.now();
    target.inFlight = (async () => {
      // Yield before any early return so finally cannot race the assignment above.
      await Promise.resolve();
      try {
        const credentials = readCredentials(provider);
        if (!credentials) {
          // Logout/expiry must not leave another account's cached quota visible.
          target.snapshot = undefined;
          target.failed = true;
          return;
        }
        const usage = await fetchUsage(provider, credentials);
        target.snapshot = usage;
        target.fetchedAt = Date.now();
        target.failed = false;
        target.backoffMs = target.backoffUntil = undefined;
      } catch (error) {
        if (error instanceof RateLimitError) {
          target.backoffMs = Math.min(MAX_BACKOFF_MS, Math.max(MIN_BACKOFF_MS, (target.backoffMs ?? 0) * 2, error.retryAfterMs));
          target.backoffUntil = Date.now() + target.backoffMs;
        }
        // Cosmetic background work must never interrupt a turn or expose auth details.
        target.failed = true;
      } finally {
        target.inFlight = undefined;
        render(); // Always renders the CURRENT provider, not the one that just completed.
      }
    })();
    return target.inFlight;
  };

  pi.on("session_start", (_event, ctx) => {
    stopped = false;
    select(ctx);
    if (!ctx.hasUI) return;
    void refresh();
    if (!timer) { timer = setInterval(() => void refresh(), POLL_MS); timer.unref?.(); }
    if (!ticker) { ticker = setInterval(render, 30_000); ticker.unref?.(); }
  });
  pi.on("model_select", (event, ctx) => {
    select(ctx, event.model);
    if (ctx.hasUI) void refresh();
  });
  pi.on("agent_settled", (_event, ctx) => {
    select(ctx);
    if (ctx.hasUI) void refresh();
  });
  pi.on("session_shutdown", () => {
    stopped = true;
    if (timer) clearInterval(timer);
    if (ticker) clearInterval(ticker);
    timer = ticker = undefined;
    if (ctxRef?.hasUI) ctxRef.ui.setStatus(STATUS_ID, undefined);
  });
  pi.registerCommand("limits", {
    description: "Show subscription usage for the active model (percent used and resets)",
    handler: async (_args, ctx) => {
      select(ctx);
      const provider = activeProvider;
      await refresh(true);
      const state = current();
      const report = !provider
        ? `Subscription usage is not supported for ${ctx.model?.provider ?? "the active model"}.`
        : state?.snapshot
          ? formatReport(provider, state.snapshot, !!state.failed)
          : `Subscription usage unavailable for ${provider}. Requires a valid Pi OAuth login and a reachable usage API.`;
      if (ctx.hasUI) ctx.ui.notify(report, "info");
      else console.log(report);
    },
  });
}

function readCredentials(provider: Provider): Credentials | undefined {
  try {
    const creds = JSON.parse(readFileSync(AUTH_PATH, "utf8"))?.[provider];
    if (creds?.type !== "oauth" || typeof creds.access !== "string" || !creds.access) return undefined;
    if (typeof creds.expires === "number" && creds.expires <= Date.now()) return undefined;
    return { access: creds.access, accountId: typeof creds.accountId === "string" ? creds.accountId : undefined };
  } catch { return undefined; }
}

async function fetchUsage(provider: Provider, creds: Credentials): Promise<Usage> {
  const headers: Record<string, string> = { Authorization: `Bearer ${creds.access}`, Accept: "application/json" };
  if (provider === "anthropic") headers["anthropic-beta"] = "oauth-2025-04-20";
  else if (creds.accountId) headers["ChatGPT-Account-Id"] = creds.accountId;
  const response = await fetch(provider === "anthropic"
    ? "https://api.anthropic.com/api/oauth/usage"
    : "https://chatgpt.com/backend-api/wham/usage", {
    headers, signal: AbortSignal.timeout(FETCH_TIMEOUT_MS), redirect: "error",
  });
  if (response.status === 429) {
    const retryAfter = Number(response.headers.get("retry-after"));
    throw new RateLimitError(Number.isFinite(retryAfter) ? retryAfter * 1000 : 0);
  }
  if (!response.ok) throw new Error(`Usage HTTP ${response.status}`);
  const data = await response.json();
  const usage = provider === "anthropic" ? normalizeAnthropic(data) : normalizeCodex(data);
  if (!usage.windows.length && usage.extra === undefined) throw new Error("No usage windows reported");
  return usage;
}

class RateLimitError extends Error {
  readonly retryAfterMs: number;
  constructor(retryAfterMs: number) { super("Usage API rate limited"); this.retryAfterMs = retryAfterMs; }
}

function percent(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? Math.max(0, Math.min(100, value)) : undefined;
}

export function normalizeAnthropic(data: any): Usage {
  const windows: UsageWindow[] = [];
  for (const [key, label, model] of [
    ["five_hour", "5h"], ["seven_day", "7d"],
    ["seven_day_opus", "7d opus", "opus"], ["seven_day_sonnet", "7d sonnet", "sonnet"],
  ] as const) {
    const raw = data?.[key];
    const used = percent(raw?.utilization);
    if (used === undefined) continue;
    const reset = typeof raw.resets_at === "string" ? Date.parse(raw.resets_at) : NaN;
    windows.push({ label, used, resetsAt: Number.isFinite(reset) ? reset : undefined, model });
  }
  return { windows, extra: data?.extra_usage?.is_enabled ? percent(data.extra_usage.utilization) : undefined };
}

export function normalizeCodex(data: any): Usage {
  const windows: UsageWindow[] = [];
  for (const [key, fallback] of [["primary_window", "session"], ["secondary_window", "weekly"]]) {
    const raw = data?.rate_limit?.[key];
    const used = percent(raw?.used_percent);
    if (used === undefined) continue;
    const seconds = raw?.limit_window_seconds;
    const label = typeof seconds === "number" && Number.isFinite(seconds) && seconds > 0
      ? seconds % 86400 === 0 ? `${seconds / 86400}d` : seconds % 3600 === 0 ? `${seconds / 3600}h` : `${Math.ceil(seconds / 60)}m`
      : fallback;
    const reset = typeof raw.reset_at === "number" && Number.isFinite(raw.reset_at) ? raw.reset_at * 1000
      : typeof raw.reset_after_seconds === "number" && Number.isFinite(raw.reset_after_seconds) ? Date.now() + raw.reset_after_seconds * 1000 : undefined;
    windows.push({ label, used, resetsAt: reset });
  }
  return { windows };
}

export function formatStatus(usage: Usage, model: string, stale = false, provider?: Provider): string | undefined {
  // Keep scoped quotas and extra spending in /limits, not the compact status.
  const windows = usage.windows.filter(w => !w.model);
  if (!windows.some(w => w.label === "7d")) {
    const scoped = usage.windows.find(w => w.model && model.toLowerCase().includes(w.model));
    if (scoped) windows.push({ ...scoped, label: "7d" });
  }
  if (!windows.length) return undefined;
  const name = provider === "openai-codex" ? "Codex" : "Anthropic";
  const parts = windows.map(w => `${Math.round(w.used)}% ${w.label}`);
  const resets = windows.flatMap(w => w.resetsAt === undefined ? [] : [w.resetsAt]);
  const reset = resets.length ? ` ↻${formatDelta(Math.min(...resets))}` : "";
  return `${name} ${parts.join(" ")}${reset}${stale ? " ~" : ""}`;
}

function formatReport(provider: Provider, usage: Usage, stale: boolean): string {
  const lines = [`${provider} subscription usage${stale ? " (stale; last refresh failed)" : ""}:`];
  for (const w of usage.windows) {
    lines.push(`  ${w.label}: ${Math.round(w.used)}% used${w.resetsAt === undefined ? "" : ` · resets in ${formatDelta(w.resetsAt)} (${new Date(w.resetsAt).toLocaleString()})`}`);
  }
  if (usage.extra !== undefined) lines.push(`  Extra usage: ${Math.round(usage.extra)}% of monthly credit limit`);
  return lines.join("\n");
}

export function formatDelta(resetsAt: number): string {
  const ms = resetsAt - Date.now();
  if (ms <= 0) return "now";
  const mins = Math.ceil(ms / 60_000);
  const days = Math.floor(mins / 1440);
  const hours = Math.floor((mins % 1440) / 60);
  const minutes = mins % 60;
  if (days > 0) return `${days}d${hours ? `${hours}h` : ""}`;
  if (hours > 0) return `${hours}h${minutes ? `${minutes}m` : ""}`;
  return `${minutes}m`;
}
