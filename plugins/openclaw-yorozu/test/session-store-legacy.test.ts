import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test from "node:test";

const legacy = "data:text/javascript," + encodeURIComponent(`
  let entry = { sessionId: "older", label: "Before" };
  export const calls = [];
  export function getSessionEntry(params) { calls.push(["get", params]); return entry; }
  export function listSessionEntries(params) { calls.push(["list", params]); return [{ sessionKey: "thread", entry }]; }
  export function loadTranscriptEventsSync(params) { calls.push(["events", params]); return [{ type: "message" }]; }
  export function readTranscriptStatsSync(params) { calls.push(["stats", params]); return { maxSeq: 3, sizeBytes: 20 }; }
  export async function patchSessionEntry({ update, ...params }) { calls.push(["patch", params]); entry = { ...entry, ...update(entry) }; }
`);
registerHooks({
  resolve(specifier, context, next) {
    return specifier === "openclaw/plugin-sdk/session-store-runtime" ? { url: legacy, shortCircuit: true } : next(specifier, context);
  },
});

test("the session adapter can list, read, inspect and preserve activity on the legacy SDK", async () => {
  const { calls } = await import(legacy);
  const adapter = await import("../src/session-store.ts");
  const scope = { agentId: "fixture", sessionKey: "thread" };
  const transcript = { ...scope, sessionId: "older" };
  assert.deepEqual(await adapter.sessionEntry(scope), { sessionId: "older", label: "Before" });
  assert.equal((await adapter.sessionEntries(scope.agentId))[0]?.sessionKey, scope.sessionKey);
  assert.deepEqual(await adapter.transcriptEvents(transcript), [{ type: "message" }]);
  assert.deepEqual(await adapter.transcriptStats(transcript), { maxSeq: 3, sizeBytes: 20 });
  await adapter.patchEntry({ ...scope, change: () => ({ label: "After" }) });
  assert.equal((await adapter.sessionEntry(scope))?.label, "After");
  assert.deepEqual(calls, [
    ["get", scope], ["list", { agentId: scope.agentId, readOnly: true }], ["events", transcript],
    ["stats", transcript], ["patch", { ...scope, preserveActivity: true }], ["get", scope],
  ]);
});
