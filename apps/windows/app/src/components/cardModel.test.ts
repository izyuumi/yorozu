import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import { axis, chartTable, estimate, fractions, labelStride, markdown, maxDepth, position, tickLabel, yInset, type Measure, type MdBlock } from "./cardModel.ts";

test("tiny all-negative data stays inside the axis domain with a visible extent", () => {
  for (const values of [[-1e-315], [-5e-324, -1e-320], [-0.0002, -0.0001], [-1e-300, -3e-300]]) {
    const a = axis(values);
    for (const v of values) {
      const p = position(v, a);
      assert.ok(p >= 0 && p <= 1, `${values}: ${v} at ${p}`);
    }
    assert.equal(position(0, a), 1);
    assert.ok(position(Math.min(...values), a) <= 0.5, `${values} has no height`);
  }
});

const decimal = new Intl.NumberFormat().formatToParts(0.5).find(p => p.type === "decimal")!.value;
const local = (s: string) => s === "0" ? s : s.replace(/\d/g, d => Number(d).toLocaleString()).replace(".", decimal);

test("fractional ticks and table cells keep their digits and units", () => {
  const a = axis([0.0001, 0.0002]);
  const labels = a.ticks.map(t => tickLabel(t, a));
  assert.deepEqual(labels, ["0", "0.00005", "0.0001", "0.00015", "0.0002"].map(local));
  assert.equal(new Set(labels).size, labels.length);
  const b = axis([0.25, 1.75]);
  assert.ok(b.ticks.map(t => tickLabel(t, b)).includes(local("0.5")));
  const line = { chartType: "line", categories: ["Mon", "Tue"], series: [{ name: "Rate", values: [0.0001, 0.0002] }], yLabel: "mm/s" };
  assert.deepEqual(chartTable(line), { headers: ["Category", "Rate (mm/s)"], rows: [["Mon", local("0.0001")], ["Tue", local("0.0002")]] });
  const pie = { chartType: "pie", segments: [{ label: "A", value: 0.0001 }, { label: "B", value: 1e-9 }, { label: "C", value: 1234.5 }] };
  assert.deepEqual(chartTable(pie).rows, [
    ["A", local("0.0001")],
    ["B", (1e-9).toLocaleString(undefined, { notation: "scientific" })],
    ["C", (1234.5).toLocaleString()],
  ]);
  assert.ok(chartTable(pie).rows[2][1].endsWith(local("4.5")));
});

test("text blocks keep safe link destinations and drop unsafe ones", () => {
  const [p] = markdown("See [the report](https://example.com/r?id=1) or <https://example.com/x>, not [this](javascript:void).");
  assert.deepEqual(p, { kind: "paragraph", text: [
    { kind: "text", text: "See " }, { kind: "link", text: "the report", href: "https://example.com/r?id=1" },
    { kind: "text", text: " or " }, { kind: "link", text: "https://example.com/x", href: "https://example.com/x" },
    { kind: "text", text: ", not " }, { kind: "text", text: "this" }, { kind: "text", text: "." },
  ] });
});

test("links in a rendered text card are plain paragraph text that shows the destination once", async () => {
  const reactUrl = import.meta.resolve("react");
  const jsxUrl = import.meta.resolve("react/jsx-runtime");
  const coreUrl = new URL("../i18n/core.ts", import.meta.url).href;
  const i18nSource = readFileSync(new URL("../i18n/index.ts", import.meta.url), "utf8");
  const i18nCode = ts.transpileModule(i18nSource, { compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 } }).outputText
    .replace(/from "react"/g, `from "${reactUrl}"`)
    .replace(/from "\.\/core"/g, `from "${coreUrl}"`);
  const i18nUrl = `data:text/javascript,${encodeURIComponent(i18nCode)}`;
  const source = readFileSync(new URL("./Card.tsx", import.meta.url), "utf8");
  const code = ts.transpileModule(source, { compilerOptions: { jsx: ts.JsxEmit.ReactJSX, module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 } }).outputText
    .replace(/^import "\.\/card\.css";$/m, "")
    .replace(/from "react\/jsx-runtime"/g, `from "${jsxUrl}"`)
    .replace(/from "react"/g, `from "${reactUrl}"`)
    .replace(/from "\.\.\/i18n"/g, `from "${i18nUrl}"`)
    .replace(/from "\.\/cardModel"/, `from "${new URL("./cardModel.ts", import.meta.url)}"`);
  const { Card } = await import(`data:text/javascript,${encodeURIComponent(code)}`);
  const text = "[the report](https://example.com/r) and <https://example.com/x> and <https://example.com>";
  const html = renderToStaticMarkup(createElement(Card, { card: { blocks: [{ type: "text", text }] } }));
  assert.deepEqual([...html.matchAll(/<p>(.*?)<\/p>/g)].map(m => m[1]), ["the report (https://example.com/r) and https://example.com/x and https://example.com"]);
  assert.doesNotMatch(html, /<(a|button|span)[\s>]|href=|role=|tabindex=/i);
});

test("pipe tables keep rows, columns and alignment beside literal text", () => {
  const blocks = markdown("Totals:\n| Name | Paid |\n|:---|---:|\n| A | **120** |\n| B \\| C | 80 |\n| D |\n\nAfter.");
  assert.deepEqual(blocks.map(b => b.kind), ["paragraph", "table", "paragraph"]);
  assert.deepEqual(blocks[1], { kind: "table",
    header: [[{ kind: "text", text: "Name" }], [{ kind: "text", text: "Paid" }]], align: ["left", "right"],
    rows: [
      [[{ kind: "text", text: "A" }], [{ kind: "strong", text: "120" }]],
      [[{ kind: "text", text: "B | C" }], [{ kind: "text", text: "80" }]],
      [[{ kind: "text", text: "D" }]],
    ] });
  assert.equal(markdown("a | b\nplain")[0].kind, "paragraph");
});

test("sparse wide tables keep only the cells each row supplies", () => {
  const width = 2000;
  const source = `|${" h |".repeat(width)}\n|${"---|".repeat(width)}\n${"| x |\n".repeat(2000)}| a | b | c |`;
  const [table] = markdown(source);
  assert.ok(table.kind === "table");
  assert.equal(table.header.length, width);
  assert.equal(table.rows.length, 2001);
  assert.equal(table.rows.reduce((sum, row) => sum + row.length, 0), 2003);
  assert.deepEqual(markdown("| a | b |\n|---|---|\n| 1 | 2 | 3 |")[0], { kind: "table",
    header: [[{ kind: "text", text: "a" }], [{ kind: "text", text: "b" }]], align: [undefined, undefined],
    rows: [[[{ kind: "text", text: "1" }], [{ kind: "text", text: "2" }]]] });
});

test("deep quotes and lists stop nesting at the bound and keep the rest as literal text", () => {
  for (const prefix of [">", "- "]) {
    const blocks = markdown(`${prefix.repeat(100000)} bottom`);
    let depth = 0, node: MdBlock | undefined = blocks[0];
    while (node && (node.kind === "quote" || node.kind === "list")) {
      node = node.kind === "quote" ? node.blocks[0] : node.items[0].blocks[0];
      depth++;
    }
    assert.equal(depth, maxDepth, prefix);
    assert.ok(node?.kind === "literal" && node.text.endsWith("bottom"), prefix);
  }
});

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
  assert.ok(axis([21]).ticks.map(t => t * 10 ** axis([21]).exponent).at(-1)! >= 21);
  assert.deepEqual(axis([120, 80]).ticks.map(t => tickLabel(t, axis([120, 80]))), ["0", "25", "50", "75", "100", "125"].map(local));
});

test("pie fractions stay finite when the total overflows", () => {
  assert.deepEqual(fractions([Number.MAX_VALUE, Number.MAX_VALUE]), [0.5, 0.5]);
  assert.deepEqual(fractions([3, 1]), [0.75, 0.25]);
});

test("chart table pairs categories with each series value", () => {
  const bar = { chartType: "bar", title: "Paid", categories: ["Traveler A", "Traveler B"], series: [{ name: "Paid", values: [120, 80] }] };
  assert.deepEqual(chartTable(bar), { headers: ["Category", "Paid"], rows: [["Traveler A", local("120")], ["Traveler B", local("80")]] });
  const pie = { chartType: "pie", segments: [{ label: "Rent", value: 2 }], xLabel: "Kind", yLabel: "Share" };
  assert.deepEqual(chartTable(pie), { headers: ["Kind", "Share"], rows: [["Rent", local("2")]] });
});

test("dense category labels thin out to fit the plot width", () => {
  const days = Array.from({ length: 30 }, (_, i) => `2026-11-${String(i + 1).padStart(2, "0")}`);
  const stride = labelStride(days, 300);
  assert.ok(stride > 1);
  assert.ok(Math.ceil(days.length / stride) * (10 * 6.5 + 8) <= 300);
  assert.equal(labelStride(["Mon", "Tue"], 300), 1);
  assert.equal(labelStride([], 0), 1);
  const line = { chartType: "line", categories: days, series: [{ name: "n", values: days.map((_, i) => i) }] };
  assert.equal(chartTable(line).rows.length, 30);
});

test("wide labels thin out by their measured width", () => {
  const kanji = Array.from({ length: 6 }, (_, i) => "東京都渋谷区".slice(0, 5) + String(i));
  const wide: Measure = text => [...text].length * 11;
  const stride = labelStride(kanji, 300, wide);
  assert.ok(Math.ceil(kanji.length / stride) * (wide(kanji[0]) + 8) <= 300);
});

test("the y-axis inset fits every tick label", () => {
  const scale = axis([1e14, 3e13]);
  const labels = scale.ticks.map(t => tickLabel(t, scale));
  assert.equal(new Set(labels).size, labels.length);
  const inset = yInset(labels);
  for (const label of labels) assert.ok(inset >= estimate(label) + 6, label);
  assert.ok(yInset(labels) > 38);
});

test("inline code spans keep their backticks paired and fences need a clean info string", () => {
  assert.deepEqual(markdown("```npm install```\n\nMore text."), [
    { kind: "paragraph", text: [{ kind: "code", text: "npm install" }] },
    { kind: "paragraph", text: [{ kind: "text", text: "More text." }] },
  ]);
  assert.deepEqual(markdown("Run `` a`b `` now")[0], { kind: "paragraph", text: [
    { kind: "text", text: "Run " }, { kind: "code", text: "a`b" }, { kind: "text", text: " now" },
  ] });
  assert.deepEqual(markdown("``a`")[0], { kind: "paragraph", text: [{ kind: "text", text: "``a`" }] });
  assert.deepEqual(markdown("~~~ sh `x`\necho\n~~~")[0], { kind: "code", language: "sh", code: "echo" });
});

test("a fenced block closes only on a bare fence of the same kind and length", () => {
  const body = "Example:\n```swift\nlet x = 1\n  ```inner\n~~~\n``\n";
  assert.deepEqual(markdown("````md\n" + body + "````\nAfter."), [
    { kind: "code", language: "md", code: body.slice(0, -1) },
    { kind: "paragraph", text: [{ kind: "text", text: "After." }] },
  ]);
  assert.deepEqual(markdown("```\na\n````  \nb")[0], { kind: "code", language: undefined, code: "a" });
  assert.deepEqual(markdown("~~~\na\n```\n    ~~~\n~~~")[0], { kind: "code", language: undefined, code: "a\n```\n    ~~~" });
});

test("markdown keeps headings, lists, quotes and code structure", () => {
  const blocks = markdown("# Plan\n\nSome **bold** and `code` and [link](https://example.com).\n\n- one\n- two\n  - nested\n\n1. first\n2. second\n\n> quoted\n\n```swift\nlet x = 1\n```\n\n---");
  assert.deepEqual(blocks.map(b => b.kind), ["heading", "paragraph", "list", "list", "quote", "code", "rule"]);
  assert.deepEqual(blocks[0], { kind: "heading", level: 1, text: [{ kind: "text", text: "Plan" }] });
  assert.deepEqual(blocks[1], { kind: "paragraph", text: [
    { kind: "text", text: "Some " }, { kind: "strong", text: "bold" }, { kind: "text", text: " and " },
    { kind: "code", text: "code" }, { kind: "text", text: " and " }, { kind: "link", text: "link", href: "https://example.com/" }, { kind: "text", text: "." },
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

test("indented card code preserves line breaks and interior indentation", () => {
  const blocks = markdown("Commands:\n    echo one\n      echo two\n\n    echo three\nAfter.");
  assert.deepEqual(blocks.map(block => block.kind), ["paragraph", "code", "paragraph"]);
  assert.deepEqual(blocks[1], { kind: "code", code: "echo one\n  echo two\n\necho three" });
});

test("inline titles, images and code keep their established link text behavior", () => {
  const [p] = markdown('Read **the overview**, [the report](https://example.com/r "Title"), ![diagram](https://example.com/d), and `<https://example.com/code>`.');
  assert.deepEqual(p, { kind: "paragraph", text: [
    { kind: "text", text: "Read " }, { kind: "strong", text: "the overview" }, { kind: "text", text: ", " },
    { kind: "link", text: "the report", href: "https://example.com/r" }, { kind: "text", text: ", " },
    { kind: "link", text: "diagram", href: "https://example.com/d" }, { kind: "text", text: ", and " },
    { kind: "code", text: "<https://example.com/code>" }, { kind: "text", text: "." },
  ] });
});
