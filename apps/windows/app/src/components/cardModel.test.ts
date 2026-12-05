import assert from "node:assert/strict";
import { test } from "node:test";
import { axis, chartTable, fractions, markdown, position, tickLabel } from "./cardModel.ts";

test("axis ticks cover both extrema with a bounded count and finite positions", () => {
  const cases = [[21], [120, 80], [-5, 3], [0], [], [0.003], [5e-324], [-Number.MAX_VALUE, Number.MAX_VALUE], [Number.MAX_VALUE], [1e-300, -7]];
  for (const values of cases) {
    const a = axis(values);
    assert.ok(a.ticks.length >= 2 && a.ticks.length <= 8, `${values}: ${a.ticks}`);
    assert.ok(a.ticks.every(Number.isFinite), `${values}`);
    for (const v of [...values, 0]) {
      const p = position(v, a);
      assert.ok(Number.isFinite(p) && p >= -1e-9 && p <= 1 + 1e-9, `${values}: ${v} at ${p}`);
    }
    assert.ok(a.ticks.every(t => tickLabel(t, a) !== ""), `${values}`);
  }
  assert.ok(axis([21]).ticks.map(t => t * axis([21]).scale).at(-1)! >= 21);
  assert.deepEqual(axis([120, 80]).ticks.map(t => tickLabel(t, axis([120, 80]))), ["0", "25", "50", "75", "100", "125"]);
});

test("pie fractions stay finite when the total overflows", () => {
  assert.deepEqual(fractions([Number.MAX_VALUE, Number.MAX_VALUE]), [0.5, 0.5]);
  assert.deepEqual(fractions([3, 1]), [0.75, 0.25]);
});

test("chart table pairs categories with each series value", () => {
  const bar = { chartType: "bar", title: "Paid", categories: ["Traveler A", "Traveler B"], series: [{ name: "Paid", values: [120, 80] }] };
  assert.deepEqual(chartTable(bar), { headers: ["Category", "Paid"], rows: [["Traveler A", "120"], ["Traveler B", "80"]] });
  const pie = { chartType: "pie", segments: [{ label: "Rent", value: 2 }], xLabel: "Kind", yLabel: "Share" };
  assert.deepEqual(chartTable(pie), { headers: ["Kind", "Share"], rows: [["Rent", "2"]] });
});

test("markdown keeps headings, lists, quotes and code structure", () => {
  const blocks = markdown("# Plan\n\nSome **bold** and `code` and [link](https://example.com).\n\n- one\n- two\n  - nested\n\n1. first\n2. second\n\n> quoted\n\n```swift\nlet x = 1\n```\n\n---");
  assert.deepEqual(blocks.map(b => b.kind), ["heading", "paragraph", "list", "list", "quote", "code", "rule"]);
  assert.deepEqual(blocks[0], { kind: "heading", level: 1, text: [{ kind: "text", text: "Plan" }] });
  assert.deepEqual(blocks[1], { kind: "paragraph", text: [
    { kind: "text", text: "Some " }, { kind: "strong", text: "bold" }, { kind: "text", text: " and " },
    { kind: "code", text: "code" }, { kind: "text", text: " and " }, { kind: "text", text: "link" }, { kind: "text", text: "." },
  ] });
  const list = blocks[2] as Extract<(typeof blocks)[number], { kind: "list" }>;
  assert.deepEqual(list.items.map(i => i.marker), ["•", "•"]);
  assert.equal(list.items[1].blocks[1].kind, "list");
  assert.deepEqual((blocks[3] as typeof list).items.map(i => i.marker), ["1.", "2."]);
  assert.deepEqual(blocks[5], { kind: "code", language: "swift", code: "let x = 1" });
});

test("markdown leaves plain text and snake_case alone", () => {
  assert.deepEqual(markdown("As of today, snake_case_name and 2 * 3 * 4."), [
    { kind: "paragraph", text: [{ kind: "text", text: "As of today, snake_case_name and 2 * 3 * 4." }] },
  ]);
});
