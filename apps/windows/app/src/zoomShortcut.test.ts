import assert from "node:assert/strict";
import test from "node:test";
import { installZoomShortcut } from "./zoomShortcut.ts";

test("the focused Windows app keeps Ctrl+= without stealing other chords", () => {
  const target = new EventTarget();
  let count = 0;
  installZoomShortcut(target, () => { count++; });

  const press = (overrides: Partial<KeyboardEvent> = {}) => {
    const event = Object.assign(new Event("keydown", { cancelable: true }), {
      key: "=", ctrlKey: true, ...overrides,
    });
    target.dispatchEvent(event);
    return event.defaultPrevented;
  };

  assert.equal(press(), true);
  assert.equal(press({ repeat: true }), true);
  assert.equal(press({ key: "+", shiftKey: true }), false);
  assert.equal(press({ ctrlKey: false }), false);
  assert.equal(press({ altKey: true }), false);
  assert.equal(press({ metaKey: true }), false);
  assert.equal(press({ isComposing: true }), false);
  assert.equal(press({ key: "-" }), false);
  assert.equal(count, 2);
});
