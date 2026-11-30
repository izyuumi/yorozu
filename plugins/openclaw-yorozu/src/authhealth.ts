import type { Log } from "./hub.js";

export const AUTH_HEALTH = "auth-health";
export const AUTH_LOGIN = "auth-login";
export const AUTH_HEALTH_HOST_MIN = "2026.11.10";
export const AUTH_HEALTH_MAX = 8;
export const AUTH_HEALTH_INTERVAL_MS = 60_000;
export const AUTH_HEALTH_DEADLINE_MS = 20_000;
export const AUTH_HEALTH_FAILURES = 3;
export const AUTH_ID = /^[a-z0-9][a-z0-9._-]{0,63}$/;

type LoginInfo = { label?: string; login?: { kind: "chat"; command: string }; hostHint?: string };
export type AuthHealthProvider = { id: string; status: "expired"; hostStep?: "old-profile-first" } & LoginInfo;
export type AuthHealth = { providers: AuthHealthProvider[] };
export type Eligibility = { eligible: boolean; reasonCode: string };
type ModelChain = { primaryAndFallbacks: string[]; utility: string[] };

export type AuthSource<Store = unknown> = {
  chain: () => ModelChain;
  providerId: (provider: string) => string;
  loginId: (ref: string) => string | undefined;
  load: () => Promise<Store>;
  profiles: (store: Store, provider: string) => string[];
  eligibility: (store: Store, provider: string, profileId: string) => Eligibility;
  apiKey: (store: Store, provider: string) => boolean | Promise<boolean>;
};

const LOGIN_INFO = new Map<string, LoginInfo>([
  ["openai", { label: "ChatGPT", login: { kind: "chat", command: "/login codex" } }],
  ["claude-cli", { label: "Claude", hostHint: "claude auth login" }],
  ["anthropic", { label: "Claude", hostHint: "openclaw models auth login --provider anthropic" }],
]);

export function authCapabilities(health: boolean, allowFrom?: readonly (string | number)[]): string[] {
  if (!health) return [];
  const owner = allowFrom?.some((entry) => {
    const value = String(entry).trim();
    const separator = value.indexOf(":");
    return value === "owner" || (separator > 0 &&
      value.slice(0, separator).toLowerCase() === "yorozu" && value.slice(separator + 1) === "owner");
  });
  return owner ? [AUTH_HEALTH, AUTH_LOGIN] : [AUTH_HEALTH];
}

export function authHealthForPeer({ providers }: AuthHealth, login: boolean): AuthHealth {
  return {
    providers: providers.map(({ id, status, hostStep }) => ({
      id, status, ...(login && { ...LOGIN_INFO.get(id), ...(hostStep && { hostStep }) }),
    })),
  };
}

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

const UNUSABLE = new Set([
  "expired", "refresh_failed", "missing_credential", "profile_missing", "setup_inactive",
  "invalid_expires", "unresolved_ref", "malformed_api_key", "provider_mismatch", "mode_mismatch",
]);

type Observation = { pending: boolean; failed: boolean; usable: boolean; missing: boolean };
type Fault = { pendingSince?: number; cleared?: boolean };
type ModelCall = { provider: string; sessionKey?: string; outcome: string };

async function observeAuthHealth<Store>(source: AuthSource<Store>): Promise<Map<string, Observation>> {
  const loginIds = (refs: string[]) => new Set(refs.map(source.loginId).filter((id): id is string => !!id && AUTH_ID.test(id)));
  const models = source.chain();
  const chain = loginIds(models.primaryAndFallbacks);
  const providers = new Set([...chain, ...loginIds(models.utility)]);
  const observations = new Map<string, Observation>();
  if (!providers.size) return observations;
  const store = await source.load();
  for (const provider of providers) {
    if (await source.apiKey(store, provider)) continue;
    const results = source.profiles(store, provider).map((profileId) => source.eligibility(store, provider, profileId));
    const has = (reason: string) => results.some((result) => !result.eligible && result.reasonCode === reason);
    observations.set(provider, {
      pending: has("expired"),
      failed: has("refresh_failed"),
      usable: results.some((result) => result.eligible || !UNUSABLE.has(result.reasonCode)),
      missing: chain.has(provider) && has("missing_credential"),
    });
  }
  return observations;
}

function project(observations: Map<string, Observation>, faults: Map<string, Fault>, now: number): AuthHealth {
  const expired = new Set<string>();
  const hostSteps = new Set<string>();
  for (const id of faults.keys()) {
    const observation = observations.get(id);
    if (!observation?.pending && !observation?.failed) faults.delete(id);
  }
  for (const [id, { pending, failed, usable, missing }] of observations) {
    const previous = faults.get(id);
    const pendingSince = pending ? previous?.pendingSince ?? now : undefined;
    if (pending || failed) faults.set(id, { pendingSince, cleared: previous?.cleared });
    const stuck = pendingSince !== undefined && now - pendingSince >= AUTH_HEALTH_INTERVAL_MS;
    if (!usable && (failed || stuck || missing)) expired.add(id);
    if (usable && (failed || stuck) && !previous?.cleared) {
      expired.add(id);
      hostSteps.add(id);
    }
  }
  const health = sanitize(expired);
  for (const entry of health.providers) {
    if (hostSteps.has(entry.id)) entry.hostStep = "old-profile-first";
  }
  return health;
}

export async function projectAuthHealth<Store>(source: AuthSource<Store>): Promise<AuthHealth> {
  return project(await observeAuthHealth(source), new Map(), Date.now());
}

const errorClass = (error: unknown): string => {
  const name = error instanceof Error ? error.name : typeof error;
  return /^\w{1,40}$/.test(name) ? name : "Error";
};

export function watchAuthHealth<Store>(opts: {
  source: AuthSource<Store>;
  changed: (health: AuthHealth) => void;
  signInSessionKey?: string;
  log?: Log;
  intervalMs?: number;
  deadlineMs?: number;
}) {
  let stopped = false;
  let running = false;
  let trailing = false;
  let previous: string | undefined;
  let failures = 0;
  const faults = new Map<string, Fault>();
  const check = async () => {
    if (stopped || running) return;
    running = true;
    const load = observeAuthHealth(opts.source);
    let timer: NodeJS.Timeout | undefined;
    try {
      const observations = await Promise.race([load, new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(Object.assign(new Error("deadline"), { name: "Timeout" })), opts.deadlineMs ?? AUTH_HEALTH_DEADLINE_MS);
        timer.unref();
      })]);
      if (stopped) return;
      failures = 0;
      const health = project(observations, faults, Date.now());
      const key = JSON.stringify(health);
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
      const next = () => {
        running = false;
        if (!trailing) return;
        trailing = false;
        void check();
      };
      void load.then(next, next);
    }
  };
  const requestCheck = () => {
    if (stopped) return;
    if (running) trailing = true;
    else void check();
  };
  void check();
  const interval = setInterval(() => void check(), opts.intervalMs ?? AUTH_HEALTH_INTERVAL_MS);
  interval.unref();
  return {
    check: requestCheck,
    modelCallEnded({ provider, sessionKey, outcome }: ModelCall) {
      if (stopped || outcome !== "completed" || !sessionKey || sessionKey === opts.signInSessionKey) return;
      const fault = faults.get(opts.source.providerId(provider));
      if (!fault || fault.cleared) return;
      fault.cleared = true;
      requestCheck();
    },
    stop() {
      stopped = true;
      clearInterval(interval);
    },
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

export function modelChain(cfg: ChainConfig, entry: AgentEntry): ModelChain {
  const defaults = cfg.agents?.defaults;
  const utility = entry?.utilityModel ?? defaults?.utilityModel;
  const refs = (values: (string | undefined)[]) => values.map((ref) => ref?.trim() ?? "").filter(Boolean);
  return {
    primaryAndFallbacks: refs([primary(entry?.model) ?? primary(defaults?.model), ...(fallbacks(entry?.model) ?? fallbacks(defaults?.model) ?? [])]),
    utility: refs([primary(utility), ...(fallbacks(utility) ?? [])]),
  };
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
    isProviderApiKeyConfiguredAsync: (params: { provider: string; cfg?: Cfg; store?: Store; profileTypes: ["api_key"] }) => Promise<boolean>;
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
  const providerId = (provider: string) => rt.resolveProviderIdForAuth(provider, { config: cfg });
  return {
    chain: () => {
      cfg = config();
      return modelChain(cfg as ChainConfig, rt.resolveAgentConfig(cfg, agent));
    },
    providerId,
    loginId: (ref) => {
      const provider = rt.parseModelRef(ref, rt.DEFAULT_PROVIDER)?.provider;
      return provider ? providerId(provider) : undefined;
    },
    load: () => rt.loadAuthProfileStoreForRuntimeAsync(rt.resolveAgentDir(cfg, agent), { config: cfg, readOnly: true, allowKeychainPrompt: false }),
    profiles: (store, provider) => rt.listProfilesForProvider(store, provider),
    eligibility: (store, provider, profileId) => rt.resolveAuthProfileEligibility({ cfg, store, provider, profileId }),
    apiKey: (store, provider) => providerAuth.isProviderApiKeyConfiguredAsync({ provider, cfg, store, profileTypes: ["api_key"] }),
  };
}
