import type { Log } from "./hub.js";

export const AUTH_HEALTH = "auth-health";
export const AUTH_HEALTH_HOST_MIN = "2026.11.10";
export const AUTH_HEALTH_MAX = 8;
export const AUTH_HEALTH_INTERVAL_MS = 60_000;
export const AUTH_HEALTH_DEADLINE_MS = 20_000;
export const AUTH_HEALTH_FAILURES = 3;
export const AUTH_ID = /^[a-z0-9][a-z0-9._-]{0,63}$/;

export type AuthHealthProvider = { id: string; status: "expired" };
export type AuthHealth = { providers: AuthHealthProvider[] };
export type Eligibility = { eligible: boolean; reasonCode: string };

export type AuthSource<Store = unknown> = {
  chain: () => string[];
  loginId: (ref: string) => string | undefined;
  load: () => Promise<Store>;
  profiles: (store: Store, provider: string) => string[];
  eligibility: (store: Store, provider: string, profileId: string) => Eligibility;
  apiKey: (store: Store, provider: string) => boolean | Promise<boolean>;
};

const numbers = (version: string | undefined): number[] | undefined => {
  const match = /^v?(\d+)\.(\d+)\.(\d+)/.exec(version?.trim() ?? "");
  return match ? match.slice(1).map(Number) : undefined;
};

export function hostSupportsAuthHealth(hostVersion: string | undefined): boolean {
  const have = numbers(hostVersion);
  const need = numbers(AUTH_HEALTH_HOST_MIN)!;
  if (!have) return false;
  for (let i = 0; i < 3; i++) if (have[i] !== need[i]) return have[i]! > need[i]!;
  return true;
}

export async function prepareAuthHealth<Sdk, Store>(opts: {
  hostVersion: string | undefined;
  importSdk: () => Promise<Sdk>;
  source: (sdk: Sdk) => AuthSource<Store> | undefined;
}): Promise<AuthSource<Store> | undefined> {
  if (!hostSupportsAuthHealth(opts.hostVersion)) return undefined;
  try {
    return opts.source(await opts.importSdk());
  } catch {
    return undefined;
  }
}

export function sanitize(ids: Iterable<string>): AuthHealth {
  const unique = [...new Set(ids)].filter((id) => AUTH_ID.test(id)).sort();
  return { providers: unique.slice(0, AUTH_HEALTH_MAX).map((id) => ({ id, status: "expired" })) };
}

export async function projectAuthHealth<Store>(source: AuthSource<Store>): Promise<AuthHealth> {
  const providers = new Set<string>();
  for (const ref of source.chain()) {
    const id = source.loginId(ref);
    if (id) providers.add(id);
  }
  if (!providers.size) return sanitize([]);
  const store = await source.load();
  const expired: string[] = [];
  for (const provider of providers) {
    if (await source.apiKey(store, provider)) continue;
    const results = source.profiles(store, provider).map((profileId) => source.eligibility(store, provider, profileId));
    const knownUnusable = new Set([
      "refresh_failed", "missing_credential", "profile_missing", "setup_inactive",
      "invalid_expires", "unresolved_ref", "malformed_api_key", "provider_mismatch", "mode_mismatch",
    ]);
    const usable = results.some((result) =>
      result.eligible === true || result.reasonCode === "expired" || !knownUnusable.has(result.reasonCode));
    const failed = results.some((result) => result.eligible === false && result.reasonCode === "refresh_failed");
    if (!usable && failed) expired.push(provider);
  }
  return sanitize(expired);
}

export const authHealthKey = (health: AuthHealth): string =>
  JSON.stringify(health.providers.map(({ id, status }) => [id, status]));

const errorClass = (error: unknown): string => {
  const name = error instanceof Error ? error.name : typeof error;
  return /^\w{1,40}$/.test(name) ? name : "Error";
};

export function watchAuthHealth<Store>(opts: {
  source: AuthSource<Store>;
  changed: (health: AuthHealth) => void;
  log?: Log;
  intervalMs?: number;
  deadlineMs?: number;
}): () => void {
  let stopped = false;
  let running = false;
  let previous: string | undefined;
  let failures = 0;
  const check = async () => {
    if (stopped || running) return;
    running = true;
    const load = projectAuthHealth(opts.source);
    load.then(() => { running = false; }, () => { running = false; });
    let timer: NodeJS.Timeout | undefined;
    try {
      const health = await Promise.race([load, new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(Object.assign(new Error("deadline"), { name: "Timeout" })), opts.deadlineMs ?? AUTH_HEALTH_DEADLINE_MS);
        timer.unref();
      })]);
      if (stopped) return;
      failures = 0;
      const key = authHealthKey(health);
      if (key === previous) return;
      previous = key;
      opts.changed(health);
    } catch (error) {
      if (stopped) return;
      failures++;
      opts.log?.warn(`yorozu: auth health check failed (${errorClass(error)})`);
      if (failures === AUTH_HEALTH_FAILURES) opts.log?.warn("yorozu: auth health checks keep failing; the sign-in banner may be stale");
    } finally {
      clearTimeout(timer);
    }
  };
  void check();
  const interval = setInterval(() => void check(), opts.intervalMs ?? AUTH_HEALTH_INTERVAL_MS);
  interval.unref();
  return () => {
    stopped = true;
    clearInterval(interval);
  };
}

type ModelConfig = string | { primary?: unknown; fallbacks?: unknown } | undefined;
type ChainConfig = {
  agents?: { defaults?: { model?: ModelConfig; utilityModel?: ModelConfig } };
};
type AgentEntry = { model?: ModelConfig; utilityModel?: ModelConfig } | undefined;

const primary = (value: ModelConfig): string | undefined =>
  typeof value === "string" ? value : typeof value?.primary === "string" ? value.primary : undefined;
const fallbacks = (value: ModelConfig): string[] | undefined =>
  value && typeof value === "object" && Array.isArray(value.fallbacks)
    ? value.fallbacks.filter((ref): ref is string => typeof ref === "string") : undefined;

export function modelChain(cfg: ChainConfig, entry: AgentEntry): string[] {
  const defaults = cfg.agents?.defaults;
  const utility = entry?.utilityModel ?? defaults?.utilityModel;
  return [
    primary(entry?.model) ?? primary(defaults?.model),
    ...(fallbacks(entry?.model) ?? fallbacks(defaults?.model) ?? []),
    primary(utility),
    ...(fallbacks(utility) ?? []),
  ].map((ref) => ref?.trim() ?? "").filter(Boolean);
}

export type OfficialAuthSdk<Cfg, Store> = {
  agentRuntime: {
    DEFAULT_PROVIDER: string;
    loadAuthProfileStoreForRuntimeAsync: (agentDir: string, options: { config?: Cfg; readOnly: true; allowKeychainPrompt: false }) => Promise<Store>;
    listProfilesForProvider: (store: Store, provider: string) => string[];
    resolveAuthProfileEligibility: (params: { cfg?: Cfg; store: Store; provider: string; profileId: string }) => Eligibility;
    parseModelRef: (raw: string, defaultProvider: string) => { provider: string } | null;
    resolveProviderIdForAuth: (provider: string, params?: { config?: Cfg }) => string;
    resolveAgentDir: (cfg: Cfg, agentId: string) => string;
    resolveAgentConfig: (cfg: Cfg, agentId: string) => AgentEntry;
  };
  providerAuth: {
    isProviderApiKeyConfiguredAsync: (params: { provider: string; cfg?: Cfg; store?: Store }) => Promise<boolean>;
  };
};

const SDK_FUNCTIONS = {
  agentRuntime: ["loadAuthProfileStoreForRuntimeAsync", "listProfilesForProvider", "resolveAuthProfileEligibility", "parseModelRef",
    "resolveProviderIdForAuth", "resolveAgentDir", "resolveAgentConfig"],
  providerAuth: ["isProviderApiKeyConfiguredAsync"],
} as const;

export function officialAuthSource<Cfg, Store>(
  sdk: OfficialAuthSdk<Cfg, Store>, config: () => Cfg, agent: string,
): AuthSource<Store> | undefined {
  for (const [part, names] of Object.entries(SDK_FUNCTIONS)) {
    const mod = sdk[part as keyof typeof SDK_FUNCTIONS] as Record<string, unknown> | undefined;
    if (!mod || names.some((name) => typeof mod[name] !== "function")) return undefined;
  }
  const { agentRuntime: rt, providerAuth } = sdk;
  if (typeof rt.DEFAULT_PROVIDER !== "string") return undefined;
  let cfg = config();
  return {
    chain: () => {
      cfg = config();
      return modelChain(cfg as ChainConfig, rt.resolveAgentConfig(cfg, agent));
    },
    loginId: (ref) => {
      const provider = rt.parseModelRef(ref, rt.DEFAULT_PROVIDER)?.provider;
      return provider ? rt.resolveProviderIdForAuth(provider, { config: cfg }) : undefined;
    },
    load: () => rt.loadAuthProfileStoreForRuntimeAsync(rt.resolveAgentDir(cfg, agent), { config: cfg, readOnly: true, allowKeychainPrompt: false }),
    profiles: (store, provider) => rt.listProfilesForProvider(store, provider),
    eligibility: (store, provider, profileId) => rt.resolveAuthProfileEligibility({ cfg, store, provider, profileId }),
    apiKey: (store, provider) => providerAuth.isProviderApiKeyConfiguredAsync({ provider, cfg, store }),
  };
}
