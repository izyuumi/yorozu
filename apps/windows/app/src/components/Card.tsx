import { useLayoutEffect, useRef, useState } from "react";
import "./card.css";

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
  const title = card.title || undefined;
  const tone = card.tone && card.tone !== "neutral" ? { key: card.tone, ...tones[card.tone] } : undefined;
  const icon = tone && <svg className={`card-tone tone-${tone.key}`} aria-label={tone.name} role="img" viewBox="0 0 24 24" width="18" height="18"><path fill="currentColor" d={tone.icon} /></svg>;
  return <div className="card">
    {(title || tone) && <h3 className={title ? "card-title" : `card-title tone-${tone!.key}`}>{icon}{title ?? tone!.name}</h3>}
    {card.blocks.map((block, index) => <CardBlock key={index} block={block} />)}
  </div>;
}

function CardBlock({ block }: { block: Block }) {
  switch (block.type) {
    case "text": return <p className="card-text">{block.text}</p>;
    case "context": return <p className="card-context">{block.text}</p>;
    case "divider": return <hr className="card-divider" />;
    case "table": return <CardTable table={block} />;
    case "chart": return <CardChart chart={block} alt={block.alt} />;
    default: return block.alt ? <p className="card-text">{block.alt}</p> : null;
  }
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

function ticks(low: number, high: number) {
  const span = high - low || Math.abs(high) || 1;
  const raw = span / 4, power = 10 ** Math.floor(Math.log10(raw));
  const step = [1, 2, 5, 10].map(f => f * power).find(s => s >= raw) ?? power * 10;
  const out: number[] = [];
  for (let v = Math.floor(low / step) * step; v <= high + step / 2; v += step) out.push(Number(v.toPrecision(12)));
  return out.length > 1 ? out : [out[0] ?? 0, (out[0] ?? 0) + step];
}

function CardChart({ chart, alt }: { chart: Chart; alt?: string }) {
  const [ref, width] = useWidth();
  const pie = chart.chartType === "pie";
  const series = chart.series ?? [];
  const names = pie ? (chart.segments ?? []).map(s => s.label) : series.map(s => s.name);
  const legend = pie || series.length > 1;
  return <div className="card-section">
    {chart.title && <h4>{chart.title}</h4>}
    <div ref={ref} className="card-chart">
      {width > 0 && <svg role="img" aria-label={alt ?? chart.title ?? ""} width={width} height={chartHeight} viewBox={`0 0 ${width} ${chartHeight}`}>
        {pie ? <Pie chart={chart} width={width} /> : <Plot chart={chart} width={width} />}
      </svg>}
    </div>
    {legend && <ul className="card-legend" aria-hidden="true">{names.map((name, i) => <li key={i}>
      <svg width="8" height="8" viewBox="0 0 8 8"><circle cx="4" cy="4" r="4" fill={palette[i % palette.length]} /></svg>{name}
    </li>)}</ul>}
  </div>;
}

function Pie({ chart, width }: { chart: Chart; width: number }) {
  const segments = chart.segments ?? [];
  const total = segments.reduce((sum, s) => sum + s.value, 0);
  const r = chartHeight / 2 - 4, cx = width / 2, cy = chartHeight / 2;
  let angle = -Math.PI / 2;
  return <g>{segments.map((s, i) => {
    const sweep = (s.value / total) * Math.PI * 2, start = angle;
    angle += sweep;
    const fill = palette[i % palette.length];
    if (sweep >= Math.PI * 2 - 1e-9) return <circle key={i} cx={cx} cy={cy} r={r} fill={fill} />;
    const x0 = cx + r * Math.cos(start), y0 = cy + r * Math.sin(start), x1 = cx + r * Math.cos(angle), y1 = cy + r * Math.sin(angle);
    return <path key={i} fill={fill} d={`M${cx},${cy}L${x0},${y0}A${r},${r} 0 ${sweep > Math.PI ? 1 : 0} 1 ${x1},${y1}Z`} />;
  })}</g>;
}

function Plot({ chart, width }: { chart: Chart; width: number }) {
  const categories = chart.categories ?? [], series = chart.series ?? [];
  const values = series.flatMap(s => s.values);
  const axis = ticks(Math.min(0, ...values), Math.max(0, ...values));
  const low = axis[0], high = axis[axis.length - 1];
  const left = 44 + (chart.yLabel ? 16 : 0), right = 8, top = 8, bottom = 22 + (chart.xLabel ? 16 : 0);
  const plotWidth = Math.max(1, width - left - right), plotHeight = chartHeight - top - bottom;
  const y = (v: number) => top + plotHeight * (1 - (v - low) / (high - low));
  const band = plotWidth / Math.max(1, categories.length);
  const x = (i: number) => left + band * (i + 0.5);
  const format = (v: number) => v.toLocaleString();
  const line = (s: { values: number[] }) => s.values.map((v, i) => `${i ? "L" : "M"}${x(i)},${y(v)}`).join("");
  return <g className="card-plot">
    {axis.map(v => <g key={v}>
      <line className="card-grid" x1={left} x2={left + plotWidth} y1={y(v)} y2={y(v)} />
      <text className="card-axis" x={left - 6} y={y(v)} textAnchor="end" dominantBaseline="middle">{format(v)}</text>
    </g>)}
    {categories.map((c, i) => <text key={i} className="card-axis" x={x(i)} y={top + plotHeight + 14} textAnchor="middle">{c}</text>)}
    {chart.xLabel && <text className="card-axis" x={left + plotWidth / 2} y={chartHeight - 4} textAnchor="middle">{chart.xLabel}</text>}
    {chart.yLabel && <text className="card-axis" transform={`translate(12 ${top + plotHeight / 2}) rotate(-90)`} textAnchor="middle">{chart.yLabel}</text>}
    {series.map((s, n) => {
      const color = palette[n % palette.length];
      if (chart.chartType === "bar") {
        const bar = (band * 0.7) / series.length, zero = y(Math.max(low, Math.min(high, 0)));
        return <g key={n} fill={color}>{s.values.map((v, i) => <rect key={i}
          x={left + band * i + band * 0.15 + bar * n} width={Math.max(1, bar - 1)}
          y={Math.min(y(v), zero)} height={Math.abs(zero - y(v))} rx={2} />)}</g>;
      }
      if (chart.chartType === "area") {
        const zero = y(Math.max(low, Math.min(high, 0)));
        return <path key={n} fill={color} opacity={0.5} d={`${line(s)}L${x(s.values.length - 1)},${zero}L${x(0)},${zero}Z`} />;
      }
      return <path key={n} fill="none" stroke={color} strokeWidth={2} d={line(s)} />;
    })}
  </g>;
}
