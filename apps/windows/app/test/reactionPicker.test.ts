import assert from "node:assert/strict";
import test from "node:test";
import { closedPicker, holdFocus, menuItemTabIndex, menuKey, picker, type PickerEvent } from "../src/components/reactionPicker.ts";

const run = (...events: PickerEvent[]) => events.reduce(picker, closedPicker);

test("losing reaction capability closes the open picker without refocusing", () => {
  const lost = run({ type: "toggle" }, { type: "available", canReact: false });
  assert.deepEqual(lost, { open: false, refocus: false });
  assert.deepEqual(picker(lost, { type: "available", canReact: true }), { open: false, refocus: false });
});

test("capability updates leave a closed or still-available picker alone", () => {
  const open = run({ type: "toggle" });
  assert.equal(picker(open, { type: "available", canReact: true }), open);
  const dismissed = run({ type: "toggle" }, { type: "close", refocus: true });
  assert.equal(picker(dismissed, { type: "available", canReact: false }), dismissed);
});

test("explicit dismissal refocuses the trigger and blur does not", () => {
  assert.deepEqual(run({ type: "toggle" }, { type: "close", refocus: true }), { open: false, refocus: true });
  assert.deepEqual(run({ type: "toggle" }, { type: "close", refocus: false }), { open: false, refocus: false });
  assert.deepEqual(run({ type: "toggle" }, { type: "close", refocus: true }, { type: "toggle" }), { open: true, refocus: false });
});

test("pressing inside the menu keeps focus where it is", () => {
  let prevented = 0;
  holdFocus({ preventDefault: () => { prevented += 1; } });
  assert.equal(prevented, 1);
});

test("menu items leave the tab order so one Tab leaves the menu without refocusing the trigger", () => {
  assert.equal(menuItemTabIndex, -1);
  assert.equal(menuKey("Tab", 0, 7), undefined);
  assert.equal(menuKey("Tab", 6, 7), undefined);
  assert.deepEqual(run({ type: "toggle" }, { type: "close", refocus: false }), { open: false, refocus: false });
});

test("arrow keys move focus around the menu and Escape dismisses it", () => {
  assert.deepEqual(menuKey("ArrowRight", 0, 7), { type: "focus", index: 1 });
  assert.deepEqual(menuKey("ArrowRight", 6, 7), { type: "focus", index: 0 });
  assert.deepEqual(menuKey("ArrowLeft", 0, 7), { type: "focus", index: 6 });
  assert.deepEqual(menuKey("ArrowRight", -1, 7), { type: "focus", index: 0 });
  assert.deepEqual(menuKey("ArrowLeft", -1, 7), { type: "focus", index: 6 });
  assert.deepEqual(menuKey("Escape", 3, 7), { type: "dismiss" });
});

test("clicking the trigger again closes the menu and refocuses the trigger", () => {
  assert.deepEqual(run({ type: "toggle" }, { type: "toggle" }), { open: false, refocus: true });
});
