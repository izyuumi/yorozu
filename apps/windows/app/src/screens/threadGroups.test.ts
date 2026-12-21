import assert from "node:assert/strict";
import test from "node:test";
import type { Item } from "../api.ts";
import { messageGroups, senderBadge, threadGroups } from "./threadGroups.ts";

const devices = ["a", "b"].map(id => ({ id, name: "Desk", pairedAt: 1, push: true, current: id === "a" }));
const messages: Item[] = ["a", "b", undefined].map((senderDeviceId, i) => ({
  kind: "user", id: String(i), senderDeviceId, senderDeviceName: "Old", text: "", tools: [], mark: null, runFailed: false,
}));

test("device filters use origin for threads and sender for messages even with duplicate display names", () => {
  const rows = [{ convId: "1", title: "New", section: "Work", originDeviceId: "a" }, { convId: "2", title: "Old" }];
  assert.deepEqual(threadGroups(rows, "all", devices)[0].rows, rows);
  assert.deepEqual(threadGroups(rows, "sections", devices).map(g => g.title), ["Work", "Other / Unattributed"]);
  assert.deepEqual(threadGroups(rows, "devices", devices).map(g => g.title), ["Desk", "Other / Unattributed"]);
  assert.deepEqual(threadGroups(rows, ["b"], devices)[0].rows, []);
  assert.deepEqual(threadGroups(rows, ["b", "a"], devices)[0].rows, [rows[0]]);
  assert.deepEqual(messageGroups(messages, ["b"], devices)[0].rows, [messages[1]]);
  assert.deepEqual(messageGroups(messages, "devices", devices).map(g => g.title), ["Desk", "Desk", "Other / Unattributed"]);
  assert.equal(senderBadge(devices, messages[0]), "Desk");
  assert.equal(senderBadge(devices.slice(1), messages[0]), undefined);
  assert.equal(senderBadge(devices, messages[2]), undefined);
  assert.equal(senderBadge(devices, { ...messages[0], senderDeviceId: "removed" }), "Old");
});
