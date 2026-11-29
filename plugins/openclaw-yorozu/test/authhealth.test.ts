import assert from "node:assert/strict";
import { subscribe, unsubscribe } from "node:diagnostics_channel";
import { existsSync } from "node:fs";
import { registerHooks } from "node:module";
import { test } from "node:test";
import type { AuthHealth, AuthSource, Eligibility, OfficialAuthSdk } from "../src/authhealth.ts";
registerHooks({ resolve(specifier, context, next) {
  if (specifier.startsWith("./") && specifier.endsWith(".js") && context.parentURL) {
    const ts = new URL(specifier.replace(/\.js$/, ".ts"), context.parentURL);
    if (existsSync(ts)) return next(ts.href, context);
  }
  return next(specifier, context);
} });
const { AUTH_HEALTH, hostSupportsAuthHealth, modelChain, officialAuthSource, prepareAuthHealth, projectAuthHealth, sanitize, watchAuthHealth } =
  await import("../src/authhealth.ts");
const { Hub } = await import("../src/hub.ts");
const { encodeEvent, parseEvent } = await import("../src/envelope.ts");
const { x25519Keypair } = await import("../src/wire.ts");

type Credential = { provider: string; type: "oauth" | "api_key" | "token"; label: string; email: string; access?: string;
  refresh?: string; fence?: "pending" | "failed"; expiring?: boolean; reason?: string };
type Store = { profiles: Record<string, Credential> };

const eligibility = (cred: Credential | undefined): Eligibility => {
  if (!cred) return { eligible: false, reasonCode: "profile_missing" };
  if (cred.reason) return { eligible: false, reasonCode: cred.reason };
  if (cred.fence === "failed") return { eligible: false, reasonCode: "refresh_failed" };
  if (cred.fence === "pending") return { eligible: false, reasonCode: "expired" };
  return { eligible: true, reasonCode: "ok" };
};

function fake(state: { chain: string[]; store: Store; aliases?: Record<string, string>; keys?: string[];
  load?: () => Promise<Store> }): AuthSource<Store> & { loads: number } {
  const source = {
    loads: 0,
    chain: () => state.chain,
    loginId: (ref: string) => {
      const prefix = ref.includes("/") ? ref.slice(0, ref.indexOf("/")) : "";
      return prefix ? state.aliases?.[prefix] ?? prefix : undefined;
    },
    load: () => { source.loads++; return state.load?.() ?? Promise.resolve(structuredClone(state.store)); },
    profiles: (store: Store, provider: string) => Object.keys(store.profiles).filter((id) => store.profiles[id]!.provider === provider),
    eligibility: (store: Store, _provider: string, id: string) => eligibility(store.profiles[id]),
    apiKey: (_store: Store, provider: string) => state.keys?.includes(provider) ?? false,
  };
  return source;
}

const cred = (provider: string, extra: Partial<Credential> = {}): Credential =>
  ({ provider, type: "oauth", label: "Owner Laptop", email: "owner@example.test", access: "secret-access", refresh: "secret-refresh", ...extra });

const ids = (health: AuthHealth) => health.providers.map((p) => p.id);

test("hostVersion gate is 2026.11.10, inclusive, tolerant of suffixes", () => {
  for (const v of ["2026.11.10", "2026.11.10-1", "v2026.11.11", "2026.12.1", "2027.1.1"]) assert.ok(hostSupportsAuthHealth(v), v);
  for (const v of [undefined, "", "2026.11.9", "2026.9.8", "2025.12.31", "next"]) assert.ok(!hostSupportsAuthHealth(v), String(v));
});

test("import failure or hostVersion below 2026.11.10 means no source, so the plugin does not list auth-health", async () => {
  const source = fake({ chain: [], store: { profiles: {} } });
  let imported = 0;
  const importSdk = async () => { imported++; return {}; };
  assert.equal(await prepareAuthHealth({ hostVersion: "2026.11.9", importSdk, source: () => source }), undefined);
  assert.equal(imported, 0);
  assert.equal(await prepareAuthHealth({ hostVersion: undefined, importSdk, source: () => source }), undefined);
  assert.equal(await prepareAuthHealth({ hostVersion: "2026.11.10", importSdk: async () => { throw new Error("ERR_PACKAGE_PATH_NOT_EXPORTED"); },
    source: () => source }), undefined);
  assert.equal(await prepareAuthHealth({ hostVersion: "2026.11.10", importSdk, source: () => undefined }), undefined);
  assert.equal(await prepareAuthHealth({ hostVersion: "2026.11.10", importSdk, source: () => source }), source);
  const partial = { agentRuntime: { parseModelRef: () => null }, providerAuth: {} } as unknown as OfficialAuthSdk<object, Store>;
  assert.equal(officialAuthSource(partial, () => ({}), "main"), undefined);
});

test("a failed fence is expired; a pending fence, refreshable grant, expiring, or unrecognised reason is not", async () => {
  const store: Store = { profiles: {
    "openai:a": cred("openai", { fence: "failed" }),
    "anthropic:a": cred("anthropic", { fence: "pending" }),
    "google:a": cred("google", { access: undefined }),
    "mistral:a": cred("mistral", { expiring: true }),
    "xai:a": cred("xai", { reason: "someday_reason" }),
    "groq:a": cred("groq", { reason: "missing_credential" }),
    "deepseek:a": cred("deepseek", { reason: "expired" }),
  } };
  const chain = ["openai/gpt-6", "anthropic/claude", "google/gemini", "mistral/large", "xai/grok", "groq/llama", "deepseek/r2"];
  assert.deepEqual(await projectAuthHealth(fake({ chain, store })), { providers: [{ id: "openai", status: "expired" }] });
  const pending = { profiles: { "openai:a": cred("openai", { fence: "pending" }) } };
  assert.deepEqual(await projectAuthHealth(fake({ chain: ["openai/gpt-6"], store: pending })), { providers: [] });
});

test("a failed fence still counts when another profile is only missing a credential", async () => {
  const store: Store = { profiles: {
    "openai:a": cred("openai", { fence: "failed" }),
    "openai:b": cred("openai", { reason: "missing_credential" }),
  } };
  assert.deepEqual(await projectAuthHealth(fake({ chain: ["openai/gpt-6"], store })), {
    providers: [{ id: "openai", status: "expired" }],
  });
});

test("a provider outside the chain, with a usable key, or with any usable profile is omitted", async () => {
  const store: Store = { profiles: {
    "openai:a": cred("openai", { fence: "failed" }),
    "anthropic:a": cred("anthropic", { fence: "failed" }),
    "anthropic:b": cred("anthropic"),
    "google:a": cred("google", { fence: "failed" }),
    "mistral:a": cred("mistral", { fence: "failed" }),
    "groq:a": cred("groq", { fence: "failed" }),
    "groq:b": cred("groq", { fence: "pending" }),
  } };
  const health = await projectAuthHealth(fake({ chain: ["anthropic/claude", "google/gemini", "mistral/large", "groq/llama"], store, keys: ["google"] }));
  assert.deepEqual(ids(health), ["mistral"]);
});

test("an aliased model-ref prefix uses the login id", async () => {
  const store: Store = { profiles: { "openai:a": cred("openai", { fence: "failed" }) } };
  const health = await projectAuthHealth(fake({ chain: ["openai-pool/gpt-6-sol"], store, aliases: { "openai-pool": "openai" } }));
  assert.deepEqual(ids(health), ["openai"]);
  const seen: unknown[] = [];
  const cfg = { agents: { defaults: { model: { primary: "openai-pool/gpt-6-sol" } } }, models: { providers: { "openai-pool": {} } } };
  const source = officialAuthSource(officialSdk(store, cfg, seen), () => cfg, "main")!;
  assert.deepEqual(ids(await projectAuthHealth(source)), ["openai"]);
  assert.deepEqual(seen, [{ config: cfg, readOnly: true, allowKeychainPrompt: false }]);
});

function officialSdk<Cfg>(store: Store, cfg: Cfg, seen: unknown[] = []) {
  return {
    agentRuntime: {
      DEFAULT_PROVIDER: "openai",
      loadAuthProfileStoreForRuntimeAsync: async (_dir: string, options: unknown) => { seen.push(options); return store; },
      listProfilesForProvider: (s: Store, provider: string) => Object.keys(s.profiles).filter((id) => s.profiles[id]!.provider === provider),
      resolveAuthProfileEligibility: ({ store: s, profileId }: { store: Store; profileId: string }) => eligibility(s.profiles[profileId]),
      parseModelRef: (raw: string, defaultProvider: string) =>
        raw.includes("/") ? { provider: raw.split("/")[0]! } : defaultProvider ? { provider: defaultProvider } : null,
      resolveProviderIdForAuth: (provider: string, params?: { config?: unknown }) => params?.config === cfg && provider === "openai-pool" ? "openai" : provider,
      resolveAgentDir: () => "/synthetic/agent",
      resolveAgentConfig: () => undefined,
    },
    providerAuth: { isProviderApiKeyConfiguredAsync: async () => false },
  } as unknown as OfficialAuthSdk<Cfg, Store>;
}

test("a provider-less model ref uses OpenClaw's default provider instead of being skipped", async () => {
  const store: Store = { profiles: { "openai:a": cred("openai", { fence: "failed" }) } };
  const cfg = { agents: { defaults: { model: { primary: "gpt-6" } } } };
  const source = officialAuthSource(officialSdk(store, cfg), () => cfg, "main")!;
  assert.equal(source.loginId("gpt-6"), "openai");
  assert.deepEqual(ids(await projectAuthHealth(source)), ["openai"]);
  const sdk = officialSdk(store, cfg);
  delete (sdk.agentRuntime as { DEFAULT_PROVIDER?: string }).DEFAULT_PROVIDER;
  assert.equal(officialAuthSource(sdk, () => cfg, "main"), undefined);
});

test("the chain is primary, failover and utility, from the agent first", () => {
  const cfg = { agents: { defaults: { model: { primary: "a/1", fallbacks: ["b/1", 3] }, utilityModel: "c/1" } } };
  assert.deepEqual(modelChain(cfg, undefined), ["a/1", "b/1", "c/1"]);
  assert.deepEqual(modelChain(cfg, { model: "d/1" }), ["d/1", "b/1", "c/1"]);
  assert.deepEqual(modelChain(cfg, { model: { primary: "d/1", fallbacks: [] }, utilityModel: "" }), ["d/1"]);
  assert.deepEqual(modelChain({}, undefined), []);
});

test("ids that fail the pattern are dropped, the set is sorted and cut to 8, and only expired is sent", () => {
  const health = sanitize(["zz", "Bad", "-x", "a b", "a".repeat(65), "j", "i", "h", "g", "f", "e", "d", "c", "b", "a", "a"]);
  assert.deepEqual(ids(health), ["a", "b", "c", "d", "e", "f", "g", "h"]);
  assert.ok(health.providers.every((p) => p.status === "expired" && Object.keys(p).join() === "id,status"));
});

test("the serialised payload carries only id and status", async () => {
  const store: Store = { profiles: { "openai:a": cred("openai", { fence: "failed" }) } };
  const health = await projectAuthHealth(fake({ chain: ["openai/gpt-6"], store }));
  const bytes = Buffer.from(encodeEvent({ kind: "auth_health", data: health })).toString("utf8");
  assert.equal(bytes, '{"kind":"auth_health","data":{"providers":[{"id":"openai","status":"expired"}]}}');
  for (const secret of ["Owner Laptop", "owner@example.test", "secret-access", "secret-refresh", "openai:a"]) assert.ok(!bytes.includes(secret));
  assert.deepEqual(parseEvent(Buffer.from(bytes)), { kind: "unknown", name: "auth_health" });
});

const until = async (condition: () => boolean) => {
  for (let i = 0; i < 200 && !condition(); i++) await new Promise((r) => setTimeout(r, 5));
  assert.ok(condition());
};
const settle = () => new Promise((r) => setTimeout(r, 30));

function harness(source: AuthSource<Store>) {
  let health: AuthHealth | undefined;
  const peer = { app: "test", protocolMin: 3, protocolMax: 3, capabilities: [AUTH_HEALTH] };
  const hub = new Hub({ keys: { static: x25519Keypair(), room: "test" }, peerInfo: () => peer,
    staticKeyOf: async () => ({ absent: true }), authHealth: () => health, onMessage: () => {}, dispatch: async () => false });
  const received: Record<string, unknown[]> = {};
  const logs: string[] = [];
  const open = async (key: string, capabilities: string[]) => {
    received[key] = [];
    const entry = { phase: "awaitingPeer" as const, session: { seal: (bytes: Uint8Array) => Buffer.from(bytes).toString() } as any,
      link: { path: "relay" as const, send: (payloads: string[]) => received[key]!.push(...payloads.map((s) => JSON.parse(s))) } };
    hub.served.set(key, entry);
    await hub.handle({ deviceKey: key, entry, plain: encodeEvent({ kind: "peer_info", data: { ...peer, capabilities } }) });
  };
  const start = (deadlineMs = 200) => watchAuthHealth({ source, intervalMs: 10, deadlineMs, log: { info: () => {}, warn: (s) => logs.push(s) },
    changed: (next) => { health = next; hub.broadcast([{ kind: "auth_health", data: next }]); } });
  const events = (key: string) => (received[key] as { kind: string; data: AuthHealth }[]).filter((e) => e.kind === "auth_health").map((e) => e.data);
  return { open, start, events, logs };
}

test("expired provider: one event at session open after the first check, one more on change, none when unchanged, cleared on recovery", async () => {
  const state = { chain: ["openai/gpt-6", "anthropic/claude"], store: { profiles: { "openai:a": cred("openai", { fence: "failed" }) } } as Store };
  const source = fake(state);
  const h = harness(source);
  const stop = h.start();
  try {
    await until(() => source.loads >= 1);
    await settle();
    await h.open("new", [AUTH_HEALTH]);
    await h.open("old", []);
    assert.deepEqual(h.events("new"), [{ providers: [{ id: "openai", status: "expired" }] }]);
    assert.deepEqual(h.events("old"), []);
    const loads = source.loads;
    await until(() => source.loads >= loads + 3);
    assert.equal(h.events("new").length, 1, "no event when unchanged");
    state.store = { profiles: { ...state.store.profiles, "anthropic:a": cred("anthropic", { fence: "failed" }) } };
    await until(() => h.events("new").length === 2);
    assert.deepEqual(ids(h.events("new")[1]!), ["anthropic", "openai"]);
    state.store = { profiles: {} };
    await until(() => h.events("new").length === 3);
    assert.deepEqual(h.events("new")[2], { providers: [] });
    assert.deepEqual(h.events("old"), []);
    assert.deepEqual(h.logs, []);
  } finally { stop(); }
});

test("the first successful check is always sent, including an empty set", async () => {
  const source = fake({ chain: ["openai/gpt-6"], store: { profiles: { "openai:a": cred("openai") } } });
  const h = harness(source);
  await h.open("new", [AUTH_HEALTH]);
  assert.deepEqual(h.events("new"), [], "a session before the first check gets nothing");
  const stop = h.start();
  try {
    await until(() => h.events("new").length === 1);
    assert.deepEqual(h.events("new"), [{ providers: [] }]);
    await h.open("later", [AUTH_HEALTH]);
    assert.deepEqual(h.events("later"), [{ providers: [] }]);
  } finally { stop(); }
});

test("a failed first check sends nothing until a later success; a later failure sends no empty state", async () => {
  let fail = 3;
  const store: Store = { profiles: { "openai:a": cred("openai", { fence: "failed" }) } };
  const state = { chain: ["openai/gpt-6"], store, load: async () => { if (fail > 0) { fail--; throw new Error("synthetic"); } return store; } };
  const source = fake(state);
  const h = harness(source);
  await h.open("new", [AUTH_HEALTH]);
  const stop = h.start();
  try {
    await until(() => h.events("new").length === 1);
    assert.ok(source.loads >= 4);
    assert.deepEqual(h.events("new"), [{ providers: [{ id: "openai", status: "expired" }] }]);
    assert.deepEqual(h.logs, [...Array(3).fill("yorozu: auth health check failed (Error)"),
      "yorozu: auth health checks keep failing; the sign-in banner may be stale"]);
    fail = 100;
    const loads = source.loads;
    await until(() => source.loads >= loads + 3);
    assert.equal(h.events("new").length, 1);
    await h.open("later", [AUTH_HEALTH]);
    assert.deepEqual(h.events("later"), [{ providers: [{ id: "openai", status: "expired" }] }]);
    assert.ok(h.logs.every((s) => !s.includes("synthetic") && !s.includes("owner")));
  } finally { stop(); }
});

test("past its deadline a check has failed, but no second load starts until the hung one settles; stop does not wait", async () => {
  let hang = true;
  let release: (store: Store) => void = () => {};
  const store: Store = { profiles: {} };
  const state = { chain: ["openai/gpt-6"], store,
    load: () => hang ? new Promise<Store>((resolve) => { release = resolve; }) : Promise.resolve(store) };
  const source = fake(state);
  const h = harness(source);
  await h.open("new", [AUTH_HEALTH]);
  const stop = h.start(20);
  try {
    await until(() => h.logs.length >= 1);
    assert.equal(h.logs[0], "yorozu: auth health check failed (Timeout)");
    assert.deepEqual(h.events("new"), []);
    hang = false;
    await settle();
    assert.equal(source.loads, 1, "timeout does not start a second load while the first is still pending");
    assert.deepEqual(h.logs, ["yorozu: auth health check failed (Timeout)"]);
    release(store);
    await until(() => h.events("new").length === 1);
    assert.ok(source.loads >= 2);
    assert.deepEqual(h.events("new"), [{ providers: [] }]);
  } finally { stop(); }
  hang = true;
  const stuck = fake({ ...state, load: () => new Promise<Store>(() => {}) });
  const before = Date.now();
  const halt = watchAuthHealth({ source: stuck, intervalMs: 10, deadlineMs: 10_000, changed: () => assert.fail("sent") });
  await until(() => stuck.loads === 1);
  halt();
  assert.ok(Date.now() - before < 1_000);
  await settle();
  assert.equal(stuck.loads, 1, "no further checks after stop");
});

test("a check starts no child process", async () => {
  const spawned: unknown[] = [];
  const listener = (message: unknown) => spawned.push(message);
  subscribe("child_process", listener);
  try {
    const store: Store = { profiles: { "openai:a": cred("openai", { fence: "failed" }) } };
    await projectAuthHealth(fake({ chain: ["openai/gpt-6"], store }));
  } finally { unsubscribe("child_process", listener); }
  assert.deepEqual(spawned, []);
});
