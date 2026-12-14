import assert from "node:assert/strict";
import test from "node:test";
import { highlightParts, hitTime, searchTerms, seekStep } from "../src/screens/search.ts";

test("empty quotes have no terms so the sidebar keeps the chat list", () => {
  for (const query of ["\"\"", "「」", "“”", " \"  \" 「　」 "]) assert.deepEqual(searchTerms(query), [], query);
  assert.deepEqual(searchTerms("  alpha \"two words\" 「日本 語」 “x” "), ["alpha", "two words", "日本 語", "x"]);
  assert.deepEqual(searchTerms("「\"」"), ["\""]);
});

test("terms split on Unicode whitespace exactly like the core, next line included", () => {
  for (const space of ["\u0085", " ", " ", " ", " ", " ", "　"]) {
    assert.deepEqual(searchTerms(space), [], JSON.stringify(space));
    assert.deepEqual(searchTerms(`a${space}b`), ["a", "b"]);
    assert.deepEqual(searchTerms(`"${space}"`), []);
  }
  assert.deepEqual(searchTerms(" \u0085　 "), []);
  assert.deepEqual(searchTerms("﻿"), ["﻿"]);
});

test("highlights split the snippet at UTF-16 offsets and skip bad ranges", () => {
  assert.deepEqual(highlightParts("🙂 CAFÉ x", [[3, 7]]), [{ text: "🙂 ", mark: false }, { text: "CAFÉ", mark: true }, { text: " x", mark: false }]);
  assert.deepEqual(highlightParts("ﬀ", [[0, 1]]), [{ text: "ﬀ", mark: true }]);
  assert.deepEqual(highlightParts("abc", [[2, 9], [1, 1]]), [{ text: "abc", mark: false }]);
  assert.deepEqual(highlightParts("abcd", [[0, 2], [1, 3], [3, 4]]), [{ text: "ab", mark: true }, { text: "c", mark: false }, { text: "d", mark: true }]);
});

test("hit times show the clock today and the date otherwise", () => {
  const now = new Date(2026, 11, 6, 15, 0);
  assert.equal(hitTime(new Date(2026, 11, 6, 9, 5).getTime(), now), new Date(2026, 11, 6, 9, 5).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" }));
  assert.equal(hitTime(new Date(2026, 0, 2).getTime(), now), new Date(2026, 0, 2).toLocaleDateString([], { year: "numeric", month: "short", day: "numeric" }));
});

test("seeking a hit waits for the newest page, then pages older until found or stuck", () => {
  const base = { items: 3, found: false, fresh: false, olderMore: true, loading: false, stalled: false };
  assert.equal(seekStep({ ...base, fresh: true }), "wait");
  assert.equal(seekStep({ ...base, found: true, fresh: true }), "scroll");
  assert.equal(seekStep({ ...base, found: true }), "scroll-done");
  assert.equal(seekStep(base), "load");
  assert.equal(seekStep({ ...base, loading: true }), "wait");
  assert.equal(seekStep({ ...base, stalled: true }), "done");
  assert.equal(seekStep({ ...base, olderMore: false }), "done");
  assert.equal(seekStep({ ...base, items: 0 }), "done");
});

test("a cached search hit centers once, then settles if refresh is unavailable", () => {
  const pending = { items: 3, found: true, fresh: true, olderMore: false, loading: false, stalled: false };
  assert.equal(seekStep({ ...pending, centered: true }), "wait");
  assert.equal(seekStep({ ...pending, centered: true, abandoned: true }), "done");
  assert.equal(seekStep({ ...pending, abandoned: true }), "scroll-done");
  assert.equal(seekStep({ ...pending, found: false, abandoned: true }), "done");
});

test("a non-overlapping replacement can still page and center a newly mounted search hit", () => {
  const page = { items: 3, found: false, fresh: false, olderMore: true, loading: false, stalled: false };
  assert.equal(seekStep(page), "load");
  assert.equal(seekStep({ ...page, found: true }), "scroll-done");
});
