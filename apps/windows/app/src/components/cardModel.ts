export type Axis = { ticks: number[]; low: number; high: number; step: number; exponent: number };

const finite = (values: number[]) => values.map(v => Number.isFinite(v) ? v : 0);
const halves = (exponent: number) => [Math.trunc(exponent / 2), exponent - Math.trunc(exponent / 2)];
const normal = (value: number, exponent: number) => {
  const [a, b] = halves(exponent);
  return (Number.isFinite(value) ? value : 0) / 10 ** a / 10 ** b;
};

export function axis(values: number[]): Axis {
  const clean = finite(values);
  const peak = clean.reduce((m, v) => Math.max(m, Math.abs(v)), 0);
  const exponent = peak > 0 ? Math.floor(Math.log10(peak)) : 0;
  const scaled = clean.map(v => normal(v, exponent));
  const low = scaled.reduce((m, v) => Math.min(m, v), 0);
  const high = peak > 0 ? scaled.reduce((m, v) => Math.max(m, v), 0) : 1;
  const count = (s: number) => Math.ceil(high / s) - Math.floor(low / s);
  const step = [0.25, 0.5, 1, 2, 5].find(s => count(s) <= 6) ?? 5;
  const first = Math.floor(low / step), last = Math.max(first + 1, Math.ceil(high / step));
  const ticks = Array.from({ length: last - first + 1 }, (_, i) => (first + i) * step);
  return { ticks, low: ticks[0], high: ticks[ticks.length - 1], step, exponent };
}

export function position(value: number, a: Axis) {
  return (normal(value, a.exponent) - a.low) / (a.high - a.low);
}

const stepDigits = (step: number) => step === 0.25 ? 2 : step === 0.5 ? 1 : 0;

export function tickLabel(tick: number, a: Axis) {
  if (tick === 0) return "0";
  const digits = stepDigits(a.step) - a.exponent;
  if (a.exponent >= -6 && a.exponent <= 14) {
    const [x, y] = halves(a.exponent);
    return (tick * 10 ** x * 10 ** y).toLocaleString(undefined, { maximumFractionDigits: Math.max(0, digits) });
  }
  return `${tick.toLocaleString(undefined, { maximumFractionDigits: stepDigits(a.step) })}e${a.exponent}`;
}

export function formatValue(value: number) {
  if (!Number.isFinite(value)) return String(value);
  const size = Math.abs(value);
  const scientific = size !== 0 && (size < 1e-6 || size >= 1e15);
  return value.toLocaleString(undefined, scientific
    ? { notation: "scientific", maximumSignificantDigits: 12 }
    : { maximumSignificantDigits: 15 });
}

export type Measure = (text: string) => number;
export const estimate: Measure = text => [...text].length * 6.5;
const widest = (labels: string[], measure: Measure) => labels.reduce((m, l) => Math.max(m, measure(l)), 0);

export function labelStride(labels: string[], width: number, measure: Measure = estimate, gap = 8) {
  const slot = widest(labels, measure) + gap;
  return Math.max(1, Math.ceil((labels.length * slot) / Math.max(1, width)));
}

export function yInset(labels: string[], measure: Measure = estimate, gap = 6) {
  return Math.ceil(widest(labels, measure)) + gap + 4;
}

export function fractions(values: number[]) {
  const clean = finite(values).map(v => Math.max(0, v));
  const peak = Math.max(0, ...clean);
  if (peak === 0) return clean.map(() => 0);
  const scaled = clean.map(v => v / peak);
  const total = scaled.reduce((sum, v) => sum + v, 0);
  return scaled.map(v => v / total);
}

export type ChartData = {
  chartType: string; segments?: { label: string; value: number }[]; categories?: string[];
  series?: { name: string; values: number[] }[]; xLabel?: string; yLabel?: string;
};

export function chartTable(chart: ChartData, defaults?: { category?: string; value?: string }) {
  const x = chart.xLabel ?? defaults?.category ?? "Category";
  const y = chart.yLabel ?? defaults?.value ?? "Value";
  if (chart.chartType === "pie") {
    return { headers: [x, y], rows: (chart.segments ?? []).map(s => [s.label, formatValue(s.value)]) };
  }
  const series = chart.series ?? [];
  return {
    headers: [x, ...series.map(s => chart.yLabel ? `${s.name} (${chart.yLabel})` : s.name)],
    rows: (chart.categories ?? []).map((c, i) => [c, ...series.map(s => formatValue(s.values[i] ?? 0))]),
  };
}

export type Inline = { kind: "text" | "strong" | "em" | "code" | "del"; text: string } | { kind: "link"; text: string; href: string };
export type Align = "left" | "center" | "right" | undefined;
export type MdBlock =
  | { kind: "paragraph"; text: Inline[] }
  | { kind: "literal"; text: string }
  | { kind: "table"; header: Inline[][]; align: Align[]; rows: Inline[][][] }
  | { kind: "heading"; level: number; text: Inline[] }
  | { kind: "list"; items: { marker: string; blocks: MdBlock[] }[] }
  | { kind: "quote"; blocks: MdBlock[] }
  | { kind: "code"; language?: string; code: string }
  | { kind: "rule" };

const fencePattern = /^ {0,3}(`{3,}|~{3,})(.*)$/;
const openFence = (line: string) => {
  const m = fencePattern.exec(line);
  if (!m || (m[1][0] === "`" && m[2].includes("`"))) return null;
  return { open: m[1], language: m[2].trim().split(/\s+/)[0] || undefined };
};
const codeIndent = /^(?: {4}| {0,3}\t)/;
const heading = /^ {0,3}(#{1,6})(?:\s+(.*?))?(?:\s+#+)?\s*$/;
const rule = /^ {0,3}([-*_])(?:\s*\1){2,}\s*$/;
const quote = /^ {0,3}> ?/;
const item = /^( {0,3})([-*+]|\d{1,9}[.)])(\s+|$)(.*)$/;
const starts = (line: string) => !!openFence(line) || heading.test(line) || rule.test(line) || quote.test(line) || item.test(line);
const inlineStyle = /(?<!`)(`+)([^`]|[^`][\s\S]*?[^`])\1(?!`)|\*\*(.+?)\*\*|__(.+?)__|~~(.+?)~~|\*([^*\s](?:.*?[^*\s])?)\*|\b_([^_\s](?:.*?[^_\s])?)_\b/g;

export function safeHref(destination: string) {
  try {
    const url = new URL(destination);
    return ["http:", "https:", "mailto:"].includes(url.protocol) ? url.href : undefined;
  } catch {
    return undefined;
  }
}

export const linkText = (link: { text: string; href: string }) => (link.text === link.href || safeHref(link.text) === link.href) ? link.text : `${link.text} (${link.href})`;

type LinkSpan = { start: number; end: number; labelStart: number; labelEnd: number; hrefStart: number; hrefEnd: number };
const space = (char: string) => /\s/.test(char);

function linkScanner(text: string) {
  const next = (stop: (char: string) => boolean) => {
    let at = 0;
    return (from: number) => {
      at = Math.max(at, from);
      while (at < text.length && !stop(text[at])) at++;
      return at;
    };
  };
  const bracket = next(c => c === "]");
  const destination = next(c => c === ")" || space(c));
  const nonSpace = next(c => !space(c));
  const quoteEnd = next(c => c === '"');
  const angle = next(c => c === ">" || space(c));
  let at = 0;
  return (from: number): LinkSpan | undefined => {
    at = Math.max(at, from);
    while (at < text.length) {
      const start = at++;
      const open = text.startsWith("![", start) ? start + 1 : start;
      if (text[open] === "[") {
        const labelStart = open + 1;
        const labelEnd = bracket(labelStart);
        if (text[labelEnd + 1] !== "(") continue;
        const hrefStart = labelEnd + 2;
        const hrefEnd = destination(hrefStart);
        let close = hrefEnd;
        if (close < text.length && space(text[close])) {
          const title = nonSpace(close);
          if (text[title] !== '"') continue;
          close = quoteEnd(title + 1) + 1;
        }
        if (text[close] === ")") return { start, end: close + 1, labelStart, labelEnd, hrefStart, hrefEnd };
      } else if (text[start] === "<") {
        const hrefStart = start + 1;
        const prefix = text.startsWith("https:", hrefStart) ? 6 : text.startsWith("http:", hrefStart) ? 5 : 0;
        if (!prefix) continue;
        const hrefEnd = angle(hrefStart + prefix);
        if (hrefEnd > hrefStart + prefix && text[hrefEnd] === ">") {
          return { start, end: hrefEnd + 1, labelStart: hrefStart, labelEnd: hrefEnd, hrefStart, hrefEnd };
        }
      }
    }
  };
}

export function inline(text: string): Inline[] {
  const out: Inline[] = [];
  const nextLink = linkScanner(text);
  const styles = new RegExp(inlineStyle);
  let style = styles.exec(text);
  let link = nextLink(0);
  let last = 0;
  while (style || link) {
    if (link && (!style || link.start < style.index)) {
      if (link.start > last) out.push({ kind: "text", text: text.slice(last, link.start) });
      const label = text.slice(link.labelStart, link.labelEnd);
      const href = safeHref(text.slice(link.hrefStart, link.hrefEnd));
      out.push(href ? { kind: "link", text: label || href, href } : { kind: "text", text: label });
      last = link.end;
      link = nextLink(last);
      if (style && style.index < last) {
        styles.lastIndex = last;
        style = styles.exec(text);
      }
    } else if (style) {
      if (style.index > last) out.push({ kind: "text", text: text.slice(last, style.index) });
      const [, , span, strong1, strong2, del, em1, em2] = style;
      const code = span !== undefined && /^ [\s\S]*\S[\s\S]* $/.test(span) ? span.slice(1, -1) : span;
      if (code !== undefined) out.push({ kind: "code", text: code });
      else if ((strong1 ?? strong2) !== undefined) out.push({ kind: "strong", text: (strong1 ?? strong2)! });
      else if (del !== undefined) out.push({ kind: "del", text: del });
      else if ((em1 ?? em2) !== undefined) out.push({ kind: "em", text: (em1 ?? em2)! });
      last = styles.lastIndex;
      style = styles.exec(text);
      if (link && link.start < last) link = nextLink(last);
    }
  }
  if (last < text.length) out.push({ kind: "text", text: text.slice(last) });
  return out.filter(part => part.text !== "");
}

const delimiter = /^ {0,3}\|?\s*:?-+:?\s*(?:\|\s*:?-+:?\s*)*\|?\s*$/;
const cells = (line: string) => {
  const row = line.trim().replace(/^\|/, "").replace(/(?<!\\)\|$/, "");
  return row.split(/(?<!\\)\|/).map(cell => cell.trim().replace(/\\\|/g, "|"));
};
const tableAt = (lines: string[], i: number) =>
  i + 1 < lines.length && lines[i].includes("|") && delimiter.test(lines[i + 1]) && cells(lines[i]).length === cells(lines[i + 1]).length;
const alignOf = (cell: string): Align =>
  cell.startsWith(":") && cell.endsWith(":") ? "center" : cell.endsWith(":") ? "right" : cell.startsWith(":") ? "left" : undefined;
export const maxDepth = 12;

export function markdown(source: string, depth = 0): MdBlock[] {
  if (depth >= maxDepth) return source.trim() ? [{ kind: "literal", text: source }] : [];
  const lines = source.replace(/\r\n?/g, "\n").split("\n");
  const out: MdBlock[] = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    let m: RegExpExecArray | null;
    if (!line.trim()) { i++; continue; }
    const f = openFence(line);
    if (f) {
      const open = f.open, body: string[] = [];
      const closes = (l: string) => {
        const c = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(l);
        return !!c && c[1][0] === open[0] && c[1].length >= open.length;
      };
      for (i++; i < lines.length && !closes(lines[i]); i++) body.push(lines[i]);
      i++;
      out.push({ kind: "code", language: f.language, code: body.join("\n") });
    } else if (codeIndent.test(line)) {
      const body: string[] = [];
      let end = 0;
      for (; i < lines.length && (!lines[i].trim() || codeIndent.test(lines[i])); i++) {
        const content = lines[i].replace(codeIndent, "");
        body.push(content);
        if (content.trim()) end = body.length;
      }
      body.length = end;
      out.push({ kind: "code", code: body.join("\n") });
    } else if ((m = heading.exec(line))) {
      out.push({ kind: "heading", level: m[1].length, text: inline(m[2] ?? "") });
      i++;
    } else if (rule.test(line)) {
      out.push({ kind: "rule" });
      i++;
    } else if (tableAt(lines, i)) {
      const header = cells(line), width = header.length;
      const align = cells(lines[i + 1]).map(alignOf);
      const rows: Inline[][][] = [];
      for (i += 2; i < lines.length && lines[i].trim() && lines[i].includes("|") && !starts(lines[i]); i++) {
        rows.push(cells(lines[i]).slice(0, width).map(inline));
      }
      out.push({ kind: "table", header: header.map(inline), align, rows });
    } else if (quote.test(line)) {
      const body: string[] = [];
      for (; i < lines.length && quote.test(lines[i]); i++) body.push(lines[i].replace(quote, ""));
      out.push({ kind: "quote", blocks: markdown(body.join("\n"), depth + 1) });
    } else if ((m = item.exec(line))) {
      const ordered = /\d/.test(m[2]);
      let number = ordered ? parseInt(m[2], 10) : 0;
      const items: { marker: string; blocks: MdBlock[] }[] = [];
      while (i < lines.length && (m = item.exec(lines[i])) && /\d/.test(m[2]) === ordered) {
        const indent = m[1].length + m[2].length + Math.max(1, Math.min(4, m[3].length));
        const body = [m[4]];
        for (i++; i < lines.length; i++) {
          const next = lines[i];
          if (!next.trim()) {
            if (i + 1 < lines.length && /^\s+\S/.test(lines[i + 1])) { body.push(""); continue; }
            break;
          }
          if (/^\s/.test(next)) body.push(next.replace(new RegExp(`^ {0,${indent}}`), ""));
          else if (starts(next)) break;
          else body.push(next);
        }
        items.push({ marker: ordered ? `${number++}.` : "•", blocks: markdown(body.join("\n"), depth + 1) });
        while (i < lines.length && !lines[i].trim() && i + 1 < lines.length && item.test(lines[i + 1])) i++;
      }
      out.push({ kind: "list", items });
    } else {
      const body: string[] = [];
      for (; i < lines.length && lines[i].trim() && (body.length === 0 || !(starts(lines[i]) || codeIndent.test(lines[i]) || tableAt(lines, i))); i++) body.push(lines[i].trim());
      out.push({ kind: "paragraph", text: inline(body.join(" ")) });
    }
  }
  return out;
}
