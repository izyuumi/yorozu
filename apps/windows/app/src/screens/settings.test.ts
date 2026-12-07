import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const source = readFileSync(new URL("./Settings.tsx", import.meta.url), "utf8");
const tabs = [...(source.match(/const tabs = \[([\s\S]*?)\] as const;/)?.[1] ?? "").matchAll(/name: "([^"]+)"/g)].map(m => m[1]);

test("the Settings window has only General and About tabs", () => {
  assert.deepEqual(tabs, ["General", "About"]);
});

test("Host and Devices live only in the Connection dialog, not in Settings", () => {
  assert.doesNotMatch(source, /"Host"|"Devices"/);
  assert.doesNotMatch(source, /Host details will appear here|Paired devices will appear here/);
});
