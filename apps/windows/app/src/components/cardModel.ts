export type Axis = { ticks: number[]; low: number; high: number; scale: number; exponent: number };

const finite = (values: number[]) => values.map(v => Number.isFinite(v) ? v : 0);

export function axis(values: number[]): Axis {
  const clean = finite(values);
  const peak = clean.reduce((m, v) => Math.max(m, Math.abs(v)), 0);
  const exponent = peak > 0 ? Math.max(-300, Math.floor(Math.log10(peak))) : 0;
  const scale = 10 ** exponent;
  const low = clean.reduce((m, v) => Math.min(m, v / scale), 0);
  const high = Math.max(clean.reduce((m, v) => Math.max(m, v / scale), 0), low === 0 ? 1e-9 : 0);
  const count = (s: number) => Math.ceil(high / s - 1e-9) - Math.floor(low / s + 1e-9);
  const step = [0.25, 0.5, 1, 2, 5].find(s => count(s) <= 6) ?? 5;
  const first = Math.floor(low / step + 1e-9), last = Math.max(first + 1, Math.ceil(high / step - 1e-9));
  const ticks = Array.from({ length: last - first + 1 }, (_, i) => Number(((first + i) * step).toFixed(6)));
  return { ticks, low: ticks[0], high: ticks[ticks.length - 1], scale, exponent };
}

export function position(value: number, a: Axis) {
  const v = Number.isFinite(value) ? value / a.scale : 0;
  return (v - a.low) / (a.high - a.low);
}

export function tickLabel(tick: number, a: Axis) {
  const value = Number((tick * a.scale).toPrecision(12));
  return Number.isFinite(value) ? value.toLocaleString() : `${tick}e${a.exponent}`;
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

export function chartTable(chart: ChartData) {
  const x = chart.xLabel ?? "Category", y = chart.yLabel ?? "Value";
  if (chart.chartType === "pie") {
    return { headers: [x, y], rows: (chart.segments ?? []).map(s => [s.label, s.value.toLocaleString()]) };
  }
  const series = chart.series ?? [];
  return {
    headers: [x, ...series.map(s => s.name)],
    rows: (chart.categories ?? []).map((c, i) => [c, ...series.map(s => (s.values[i] ?? 0).toLocaleString())]),
  };
}

export type Inline = { kind: "text" | "strong" | "em" | "code" | "del"; text: string };
export type MdBlock =
  | { kind: "paragraph"; text: Inline[] }
  | { kind: "heading"; level: number; text: Inline[] }
  | { kind: "list"; items: { marker: string; blocks: MdBlock[] }[] }
  | { kind: "quote"; blocks: MdBlock[] }
  | { kind: "code"; language?: string; code: string }
  | { kind: "rule" };

const fence = /^ {0,3}(`{3,}|~{3,})\s*([^\s`]*)/;
const heading = /^ {0,3}(#{1,6})(?:\s+(.*?))?(?:\s+#+)?\s*$/;
const rule = /^ {0,3}([-*_])(?:\s*\1){2,}\s*$/;
const quote = /^ {0,3}> ?/;
const item = /^( {0,3})([-*+]|\d{1,9}[.)])(\s+|$)(.*)$/;
const starts = (line: string) => fence.test(line) || heading.test(line) || rule.test(line) || quote.test(line) || item.test(line);
const inlinePattern = /`([^`]+)`|\*\*(.+?)\*\*|__(.+?)__|~~(.+?)~~|\*([^*\s](?:.*?[^*\s])?)\*|\b_([^_\s](?:.*?[^_\s])?)_\b|!?\[([^\]]*)\]\([^)\s]*(?:\s+"[^"]*")?\)|<(https?:[^>\s]+)>/g;

export function inline(text: string): Inline[] {
  const out: Inline[] = [];
  let last = 0;
  for (const m of text.matchAll(inlinePattern)) {
    if (m.index > last) out.push({ kind: "text", text: text.slice(last, m.index) });
    const [, code, strong1, strong2, del, em1, em2, label, url] = m;
    if (code !== undefined) out.push({ kind: "code", text: code });
    else if ((strong1 ?? strong2) !== undefined) out.push({ kind: "strong", text: (strong1 ?? strong2)! });
    else if (del !== undefined) out.push({ kind: "del", text: del });
    else if ((em1 ?? em2) !== undefined) out.push({ kind: "em", text: (em1 ?? em2)! });
    else out.push({ kind: "text", text: label ?? url ?? "" });
    last = m.index + m[0].length;
  }
  if (last < text.length) out.push({ kind: "text", text: text.slice(last) });
  return out.filter(part => part.text !== "");
}

export function markdown(source: string): MdBlock[] {
  const lines = source.replace(/\r\n?/g, "\n").split("\n");
  const out: MdBlock[] = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    let m: RegExpExecArray | null;
    if (!line.trim()) { i++; continue; }
    if ((m = fence.exec(line))) {
      const close = m[1], body: string[] = [];
      for (i++; i < lines.length && !lines[i].trimStart().startsWith(close); i++) body.push(lines[i]);
      i++;
      out.push({ kind: "code", language: m[2] || undefined, code: body.join("\n") });
    } else if ((m = heading.exec(line))) {
      out.push({ kind: "heading", level: m[1].length, text: inline(m[2] ?? "") });
      i++;
    } else if (rule.test(line)) {
      out.push({ kind: "rule" });
      i++;
    } else if (quote.test(line)) {
      const body: string[] = [];
      for (; i < lines.length && quote.test(lines[i]); i++) body.push(lines[i].replace(quote, ""));
      out.push({ kind: "quote", blocks: markdown(body.join("\n")) });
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
        items.push({ marker: ordered ? `${number++}.` : "•", blocks: markdown(body.join("\n")) });
        while (i < lines.length && !lines[i].trim() && i + 1 < lines.length && item.test(lines[i + 1])) i++;
      }
      out.push({ kind: "list", items });
    } else {
      const body: string[] = [];
      for (; i < lines.length && lines[i].trim() && (body.length === 0 || !starts(lines[i])); i++) body.push(lines[i].trim());
      out.push({ kind: "paragraph", text: inline(body.join(" ")) });
    }
  }
  return out;
}
