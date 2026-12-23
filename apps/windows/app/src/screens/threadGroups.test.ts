import assert from "node:assert/strict";
import test from "node:test";
import { originLabel, threadGroups } from "./threadGroups.ts";

const devices = ["a", "b"].map(id => ({ id, name: "Desk", pairedAt: 1, push: true, current: id === "a" }));
test("device grouping and labels use only the thread origin, even with duplicate device display names", () => {
  const rows = [{ convId: "1", title: "New", section: "Work", originDeviceId: "a" }, { convId: "2", title: "Old" }];
  assert.deepEqual(threadGroups(rows, "all", devices)[0].rows, rows);
  assert.deepEqual(threadGroups(rows, "sections", devices).map(g => g.title), ["Work", "Other / Unattributed"]);
  assert.deepEqual(threadGroups(rows, "devices", devices).map(g => g.title), ["Desk", "Other / Unattributed"]);
  assert.deepEqual(threadGroups(rows, ["b"], devices)[0].rows, []);
  assert.deepEqual(threadGroups(rows, ["b", "a"], devices)[0].rows, [rows[0]]);
  assert.equal(originLabel(devices, rows[0]), "Desk");
  assert.equal(originLabel(devices.slice(1), { ...rows[0], originDeviceName: "Retired" }), "Retired");
  assert.equal(originLabel(devices, rows[1]), undefined);
});
