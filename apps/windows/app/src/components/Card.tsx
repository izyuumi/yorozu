import { useLayoutEffect, useRef, useState } from "react";
import { useI18n } from "../i18n";
import "./card.css";
import { axis, chartTable, estimate, fractions, labelStride, linkText, markdown, position, tickLabel, yInset, type Inline, type Measure, type MdBlock } from "./cardModel";

type Cell = number | string;
type Table = { caption?: string; headers: string[]; rows: Cell[][]; rowHeaderColumnIndex?: number };
type Chart = {
  title?: string; chartType: "pie" | "bar" | "line" | "area";
  segments?: { label: string; value: number }[]; categories?: string[]; series?: { name: string; values: number[] }[];
  xLabel?: string; yLabel?: string;
};
type Block =
  | { type: "text" | "context"; text: string }
  | { type: "divider" }
  | ({ type: "table"; alt?: string } & Table)
  | ({ type: "chart"; alt?: string } & Chart)
  | { type: "unknown"; alt?: string };
type Tone = "info" | "success" | "warning" | "danger" | "neutral";
export type Presentation = { title?: string; tone?: Tone; blocks: Block[] };

const tones: Record<Exclude<Tone, "neutral">, { name: string; icon: string }> = {
  info: { name: "Info", icon: "M12 2a10 10 0 1 0 0 20 10 10 0 0 0 0-20Zm1 15h-2v-6h2v6Zm0-8h-2V7h2v2Z" },
  success: { name: "Success", icon: "M12 2a10 10 0 1 0 0 20 10 10 0 0 0 0-20Zm-1.5 14.5-4-4 1.4-1.4 2.6 2.6 5.6-5.6 1.4 1.4-7 7Z" },
  warning: { name: "Warning", icon: "M12 2 1 21h22L12 2Zm1 16h-2v-2h2v2Zm0-4h-2v-5h2v5Z" },
  danger: { name: "Danger", icon: "M8.3 2h7.4L22 8.3v7.4L15.7 22H8.3L2 15.7V8.3L8.3 2ZM13 17v-2h-2v2h2Zm0-4V7h-2v6h2Z" },
};
const palette = ["#1f77d4", "#2ca02c", "#ff7f0e", "#9467bd", "#d62728", "#17becf", "#e377c2", "#8c564b", "#bcbd22", "#7f7f7f", "#4b6fd1", "#b8860b"];
const chartHeight = 220;

export function Card({ card }: { card: Presentation }) {
  const { t } = useI18n();
  const title = card.title || undefined;
  const tone = card.tone && card.tone !== "neutral" ? { key: card.tone, ...tones[card.tone] } : undefined;
  const toneName = tone && t(tone.name);
  const icon = tone && <svg className={`card-tone tone-${tone.key}`} aria-label={toneName} role="img" viewBox="0 0 24 24" width="18" height="18"><path fill="currentColor" d={tone.icon} /></svg>;
  return <div className="card">
    {(title || tone) && <h3 className={title ? "card-title" : `card-title tone-${tone!.key}`}>{icon}{title ?? toneName}</h3>}
    {card.blocks.map((block, index) => <CardBlock key={index} block={block} />)}
  </div>;
}

function CardBlock({ block }: { block: Block }) {
  switch (block.type) {
    case "text": return <div className="card-text"><Markdown blocks={markdown(block.text)} /></div>;
    case "context": return <p className="card-context">{block.text}</p>;
    case "divider": return <hr className="card-divider" />;
    case "table": return <CardTable table={block} />;
    case "chart": return <CardChart chart={block} alt={block.alt} />;
    default: return block.alt ? <p className="card-text">{block.alt}</p> : null;
  }
}

function Inlines({ parts }: { parts: Inline[] }) {
  return <>{parts.map((part, i) => part.kind === "strong" ? <strong key={i}>{part.text}</strong>
    : part.kind === "em" ? <em key={i}>{part.text}</em>
    : part.kind === "code" ? <code key={i}>{part.text}</code>
    : part.kind === "del" ? <del key={i}>{part.text}</del>
    : part.kind === "link" ? linkText(part)
    : part.text)}</>;
}

function Markdown({ blocks }: { blocks: MdBlock[] }) {
  return <>{blocks.map((block, i) => {
    switch (block.kind) {
      case "paragraph": return <p key={i}><Inlines parts={block.text} /></p>;
      case "heading": return <p key={i} role="heading" aria-level={block.level} className={`md-heading md-h${Math.min(block.level, 3)}`}><Inlines parts={block.text} /></p>;
      case "list": return <ul key={i} className="md-list">{block.items.map((item, n) => <li key={n}>
        <span className="md-marker" aria-hidden="true">{item.marker}</span><div><Markdown blocks={item.blocks} /></div>
      </li>)}</ul>;
      case "quote": return <blockquote key={i} className="md-quote"><Markdown blocks={block.blocks} /></blockquote>;
      case "code": return <figure key={i} className="md-code">
        {block.language && <figcaption>{block.language}</figcaption>}
        <pre tabIndex={0}><code>{block.code}</code></pre>
      </figure>;
      case "rule": return <hr key={i} className="card-divider" />;
      case "literal": return <p key={i} className="md-literal">{block.text}</p>;
      case "table": return <div key={i} className="card-table-scroll" tabIndex={0}>
        <table className="card-table">
          <thead><tr>{block.header.map((cell, c) => <th key={c} scope="col" className={block.align[c] && `align-${block.align[c]}`}><Inlines parts={cell} /></th>)}</tr></thead>
          <tbody>{block.rows.map((row, r) => <tr key={r}>{row.map((cell, c) => <td key={c} className={block.align[c] && `align-${block.align[c]}`}><Inlines parts={cell} /></td>)}</tr>)}</tbody>
        </table>
      </div>;
    }
  })}</>;
}

function CardTable({ table }: { table: Table }) {
  const numeric = table.headers.map((_, column) => table.rows.every(row => typeof row[column] === "number"));
  const align = (column: number) => numeric[column] ? "numeric" : undefined;
  return <div className="card-section">
    {table.caption && <h4>{table.caption}</h4>}
    <div className="card-table-scroll" tabIndex={0}>
      <table className="card-table">
        <thead><tr>{table.headers.map((header, column) => <th key={column} scope="col" className={align(column)}>{header}</th>)}</tr></thead>
        <tbody>{table.rows.map((row, r) => <tr key={r}>{row.map((cell, column) => column === table.rowHeaderColumnIndex
          ? <th key={column} scope="row">{String(cell)}</th>
          : <td key={column} className={align(column)}>{String(cell)}</td>)}</tr>)}</tbody>
      </table>
    </div>
  </div>;
}

function useWidth() {
  const ref = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(0);
  useLayoutEffect(() => {
    const node = ref.current;
    if (!node) return;
    const observer = new ResizeObserver(([entry]) => setWidth(Math.floor(entry.contentRect.width)));
    observer.observe(node);
    return () => observer.disconnect();
  }, []);
  return [ref, width] as const;
}

function CardChart({ chart, alt }: { chart: Chart; alt?: string }) {
  const { t } = useI18n();
  const [ref, width] = useWidth();
  const pie = chart.chartType === "pie";
  const series = chart.series ?? [];
  const names = pie ? (chart.segments ?? []).map(s => s.label) : series.map(s => s.name);
  const legend = pie || series.length > 1;
  const data = chartTable(chart, { category: t("Category"), value: t("Value") });
  return <div className="card-section">
    {chart.title && <h4>{chart.title}</h4>}
    <div ref={ref} className="card-chart" aria-hidden="true">
      {width > 0 && <svg width={width} height={chartHeight} viewBox={`0 0 ${width} ${chartHeight}`}>
        {pie ? <Pie chart={chart} width={width} /> : <Plot chart={chart} width={width} />}
      </svg>}
    </div>
    <table className="visually-hidden">
      <caption>{alt ?? chart.title ?? ""}</caption>
      <thead><tr>{data.headers.map((header, i) => <th key={i} scope="col">{header}</th>)}</tr></thead>
      <tbody>{data.rows.map((row, r) => <tr key={r}>{row.map((cell, i) => i === 0
        ? <th key={i} scope="row">{cell}</th> : <td key={i}>{cell}</td>)}</tr>)}</tbody>
    </table>
    {legend && <ul className="card-legend" aria-hidden="true">{names.map((name, i) => <li key={i}>
      <svg width="8" height="8" viewBox="0 0 8 8"><circle cx="4" cy="4" r="4" fill={palette[i % palette.length]} /></svg>{name}
    </li>)}</ul>}
  </div>;
}

function Pie({ chart, width }: { chart: Chart; width: number }) {
  const segments = chart.segments ?? [];
  const shares = fractions(segments.map(s => s.value));
  const r = chartHeight / 2 - 4, cx = width / 2, cy = chartHeight / 2;
  let angle = -Math.PI / 2;
  return <g>{shares.map((share, i) => {
    const sweep = share * Math.PI * 2, start = angle;
    if (sweep <= 0) return null;
    angle += sweep;
    const fill = palette[i % palette.length];
    if (sweep >= Math.PI * 2 - 1e-9) return <circle key={i} cx={cx} cy={cy} r={r} fill={fill} />;
    const x0 = cx + r * Math.cos(start), y0 = cy + r * Math.sin(start), x1 = cx + r * Math.cos(angle), y1 = cy + r * Math.sin(angle);
    return <path key={i} fill={fill} d={`M${cx},${cy}L${x0},${y0}A${r},${r} 0 ${sweep > Math.PI ? 1 : 0} 1 ${x1},${y1}Z`} />;
  })}</g>;
}

let canvas: CanvasRenderingContext2D | null | undefined;
function axisMeasure(): Measure {
  canvas ??= document.createElement("canvas").getContext("2d");
  const context = canvas;
  if (!context) return estimate;
  context.font = `11px ${getComputedStyle(document.body).fontFamily}`;
  return text => context.measureText(text).width;
}

function Plot({ chart, width }: { chart: Chart; width: number }) {
  const categories = chart.categories ?? [], series = chart.series ?? [];
  const values = series.flatMap(s => s.values);
  const scale = axis(values);
  const measure = axisMeasure();
  const left = yInset(scale.ticks.map(t => tickLabel(t, scale)), measure) + (chart.yLabel ? 16 : 0), right = 8, top = 8, bottom = 22 + (chart.xLabel ? 16 : 0);
  const plotWidth = Math.max(1, width - left - right), plotHeight = chartHeight - top - bottom;
  const y = (v: number) => top + plotHeight * (1 - position(v, scale));
  const tickY = (t: number) => top + plotHeight * (1 - (t - scale.low) / (scale.high - scale.low));
  const band = plotWidth / Math.max(1, categories.length);
  const stride = labelStride(categories, plotWidth, measure);
  const x = (i: number) => left + band * (i + 0.5);
  const line = (s: { values: number[] }) => s.values.map((v, i) => `${i ? "L" : "M"}${x(i)},${y(v)}`).join("");
  const zero = y(0);
  return <g className="card-plot">
    {scale.ticks.map(t => <g key={t}>
      <line className="card-grid" x1={left} x2={left + plotWidth} y1={tickY(t)} y2={tickY(t)} />
      <text className="card-axis" x={left - 6} y={tickY(t)} textAnchor="end" dominantBaseline="middle">{tickLabel(t, scale)}</text>
    </g>)}
    {categories.map((c, i) => {
      if (i % stride !== 0) return null;
      const inset = Math.min(width / 2, measure(c) / 2 + 2);
      const center = Math.max(inset, Math.min(width - inset, x(i)));
      return <text key={i} className="card-axis" x={center} y={top + plotHeight + 14} textAnchor="middle">{c}</text>;
    })}
    {chart.xLabel && <text className="card-axis" x={left + plotWidth / 2} y={chartHeight - 4} textAnchor="middle">{chart.xLabel}</text>}
    {chart.yLabel && <text className="card-axis" transform={`translate(12 ${top + plotHeight / 2}) rotate(-90)`} textAnchor="middle">{chart.yLabel}</text>}
    {series.map((s, n) => {
      const color = palette[n % palette.length];
      if (chart.chartType === "bar") {
        const bar = (band * 0.7) / series.length;
        return <g key={n} fill={color}>{s.values.map((v, i) => <rect key={i}
          x={left + band * i + band * 0.15 + bar * n} width={Math.max(1, bar - 1)}
          y={Math.min(y(v), zero)} height={Math.abs(zero - y(v))} rx={2} />)}</g>;
      }
      if (s.values.length === 1) return <circle key={n} cx={x(0)} cy={y(s.values[0])} r={3} fill={color} />;
      if (chart.chartType === "area") {
        return <path key={n} fill={color} opacity={0.5} d={`${line(s)}L${x(s.values.length - 1)},${zero}L${x(0)},${zero}Z`} />;
      }
      return <path key={n} fill="none" stroke={color} strokeWidth={2} d={line(s)} />;
    })}
  </g>;
}
