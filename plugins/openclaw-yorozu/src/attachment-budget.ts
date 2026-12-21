export const MAX_EARLIER_IMAGES = 4;
export const MAX_EARLIER_IMAGE_CHARS = 8_000_000;
export const MAX_EARLIER_FILE_CHARS = 40_000;
export const MAX_SCAN_CHARS = 64_000_000;
export const MAX_COMPARE_CHARS = 256_000_000;
export const MAX_FILE_BLOCKS = 50_000;
export const MAX_IMAGES = 4_000;

type Obj = Record<string, unknown>;
type SessionCtx = { agentId?: string; sessionKey?: string };
type ModelRequest = { runtime?: unknown; requestKind?: unknown; payload?: unknown; messages?: readonly unknown[] };
type Token = readonly [kind: "t" | "i", value: string];
type Container = "messages" | "input";
type Cut = { start: number; end: number; name: string };
type Item = { size: number; drop(): void };

const OPEN = "<file ";
const CLOSE = "</file>";
const HEAD = /<file name="([^"<>]*)"(?: mime="[^"<>]*")?>/y;
const TOOL_IMAGES = /^Image\(s\) from tool result #\d+/;
const DATA_URL = /^data:(image\/[\w.+-]+)(?:;[\w.+-]+=[^;,]*)*;base64,/;
const MAX_JOIN_GAP = 2;
const SAMPLES = 8;
const SAMPLE = 16;

const isObj = (value: unknown): value is Obj => typeof value === "object" && value !== null && !Array.isArray(value);
const str = (value: unknown) => (typeof value === "string" && value ? value : undefined);

const imageNote = (label: string) =>
  `[Earlier attachment omitted from this request: ${label}. It is saved on the host; open it with your file tools if needed.]`;
const fileNote = (name: string) =>
  `[Earlier file omitted from this request: ${name}. It is saved on the host; open it with your file tools if needed.]`;

const work = { chars: 0, blocks: 0, compared: 0, images: 0 };

function spend(chars: number) {
  work.chars += chars;
  if (work.chars > MAX_SCAN_CHARS) throw new Error("scan budget");
}

function same(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  work.compared += a.length;
  if (work.compared > MAX_COMPARE_CHARS) throw new Error("compare budget");
  return a === b;
}

function countImage(data: string): string {
  if (++work.images > MAX_IMAGES) throw new Error("image budget");
  return data;
}

function fingerprint(s: string): string {
  const out = [String(s.length)];
  const span = Math.max(0, s.length - SAMPLE);
  for (let k = 0; k < SAMPLES; k += 1) {
    const at = Math.floor((span * k) / (SAMPLES - 1));
    out.push(s.slice(at, at + SAMPLE));
  }
  return out.join("\u0000");
}

class Index<V> {
  readonly buckets = new Map<string, { key: string; value: V }[]>();

  find(key: string): V | undefined {
    for (const entry of this.buckets.get(fingerprint(key)) ?? []) if (same(entry.key, key)) return entry.value;
    return undefined;
  }

  get(key: string, make: () => V): V {
    const print = fingerprint(key);
    const bucket = this.buckets.get(print) ?? [];
    for (const entry of bucket) if (same(entry.key, key)) return entry.value;
    const value = make();
    bucket.push({ key, value });
    this.buckets.set(print, bucket);
    return value;
  }
}

function fileBlocks(text: string): Cut[] {
  spend(text.length);
  const out: Cut[] = [];
  let close = -1;
  let start = text.indexOf(OPEN);
  while (start >= 0) {
    const next = text.indexOf(OPEN, start + OPEN.length);
    HEAD.lastIndex = start;
    const head = HEAD.exec(text);
    if (head) {
      const body = start + head[0].length;
      if (close < body) close = text.indexOf(CLOSE, body);
      if (close < 0) break;
      if (next < 0 || next > close) {
        if (++work.blocks > MAX_FILE_BLOCKS) throw new Error("block budget");
        out.push({ start, end: close + CLOSE.length, name: head[1] || "file" });
      }
    }
    start = next;
  }
  return out;
}

function cut(text: string, cuts: Cut[]): string {
  const out: string[] = [];
  let at = 0;
  for (const c of [...cuts].sort((a, b) => a.start - b.start)) {
    out.push(text.slice(at, c.start), fileNote(c.name));
    at = c.end;
  }
  out.push(text.slice(at));
  return out.join("");
}

const worthCutting = (block: Cut) => block.end - block.start > fileNote(block.name).length;

function budget(items: Item[], maxCount: number, maxSize: number): boolean {
  let count = 0;
  let size = 0;
  let full = false;
  for (const item of [...items].reverse()) {
    if (!full && count < maxCount && size + item.size <= maxSize) {
      count += 1;
      size += item.size;
      continue;
    }
    full = true;
    item.drop();
  }
  return full;
}

const isHuman = (m: unknown): m is Obj =>
  isObj(m) && m.role === "user" && m.synthetic !== true && !m.runtimeContextCarrier && m.runtimeContext === undefined && m.operatorMessage === undefined;

const partsOf = (message: Obj): unknown[] =>
  typeof message.content === "string" ? [{ type: "text", text: message.content }] : Array.isArray(message.content) ? message.content : [];

const historyImages = (message: Obj): Obj[] =>
  partsOf(message).filter((p): p is Obj => isObj(p) && p.type === "image" && typeof p.data === "string");

function historyTokens(message: Obj): Token[] {
  return partsOf(message).flatMap((p): Token[] => {
    if (!isObj(p)) return [];
    if (p.type === "text" && typeof p.text === "string" && p.text) return [["t", p.text]];
    if (p.type === "image" && typeof p.data === "string") return [["i", countImage(p.data)]];
    return [];
  });
}

const textParts = (message: Obj) =>
  partsOf(message).flatMap((p) => (isObj(p) && p.type === "text" && typeof p.text === "string" && p.text ? [p.text] : []));

const sameTokens = (a: readonly Token[], b: readonly Token[]) =>
  a.length === b.length && a.every((t, i) => t[0] === b[i]![0] && same(t[1], b[i]![1]));

function imageData(part: Obj, key: Container): { data: string; mime?: string } | undefined {
  if (key === "messages" && part.type === "image" && isObj(part.source) && part.source.type === "base64" && typeof part.source.data === "string") {
    return { data: part.source.data, mime: str(part.source.media_type) };
  }
  const url = key === "messages" && part.type === "image_url" && isObj(part.image_url)
    ? part.image_url.url
    : key === "input" && part.type === "input_image" ? part.image_url : undefined;
  if (typeof url !== "string") return undefined;
  const head = DATA_URL.exec(url.slice(0, 256));
  return head ? { data: url.slice(head[0].length), mime: head[1] } : undefined;
}

const isUserItem = (item: unknown): item is Obj =>
  isObj(item) && item.role === "user" && (item.type === undefined || item.type === "message");

const isToolImages = (item: Obj) =>
  Array.isArray(item.content) && item.content.some((p) => isObj(p) && typeof p.text === "string" && TOOL_IMAGES.test(p.text));

const FOREIGN: Record<Container, readonly unknown[]> = {
  messages: ["input_text", "input_image", "input_file"],
  input: ["text", "image", "image_url"],
};

function consistentShape(list: unknown[], key: Container): boolean {
  const kinds = new Set<unknown>();
  for (const item of list) {
    if (!isUserItem(item) || !Array.isArray(item.content)) continue;
    for (const part of item.content) {
      if (!isObj(part)) continue;
      if (FOREIGN[key].includes(part.type)) return false;
      if (part.type === "image" || part.type === "image_url") kinds.add(part.type);
    }
  }
  return kinds.size <= 1;
}

function textsOf(item: Obj, textType: string): [string, string][] {
  if (typeof item.content === "string") return [["-1", item.content]];
  if (!Array.isArray(item.content)) return [];
  return item.content.flatMap((part, j): [string, string][] =>
    isObj(part) && part.type === textType && typeof part.text === "string" ? [[String(j), part.text]] : []);
}

const IMAGE_TYPES: readonly unknown[] = ["image", "image_url", "input_image"];

function payloadTokens(item: Obj, key: Container, textType: string): Token[] | undefined {
  if (typeof item.content === "string") return item.content ? [["t", item.content]] : [];
  if (!Array.isArray(item.content)) return [];
  const out: Token[] = [];
  for (const p of item.content) {
    if (!isObj(p)) continue;
    if (p.type === textType && typeof p.text === "string") {
      if (p.text) out.push(["t", p.text]);
      continue;
    }
    const image = imageData(p, key);
    if (image) out.push(["i", countImage(image.data)]);
    else if (IMAGE_TYPES.includes(p.type)) return undefined;
  }
  return out;
}

const isInstructionItem = (item: unknown): item is Obj =>
  isObj(item) && (item.role === "developer" || item.role === "system") && (item.type === undefined || item.type === "message");

function projections(tokens: Token[], instruction: boolean): Token[][] {
  const texts = tokens.filter((t) => t[0] === "t");
  const out = [tokens];
  if (instruction && texts.length && texts.length < tokens.length) out.push(texts);
  if (texts.length > 1 && texts.length === tokens.length) out.push([["t", texts.map((t) => t[1]).join("\n")]]);
  return out;
}

const matches = (tokens: Token[] | undefined, options: Token[][]) =>
  !!tokens?.length && options.some((o) => sameTokens(tokens, o));

function align(list: unknown[], key: Container, textType: string, history: Obj[], expected: Token[][]): number[] | undefined {
  const out: number[] = [];
  let i = 0;
  for (const [k, message] of history.entries()) {
    const human = isHuman(message);
    const options = human ? [expected[k]!] : projections(expected[k]!, false);
    const instructions = human ? [] : projections(expected[k]!, true);
    let found = -1;
    for (; i < list.length && found < 0; i += 1) {
      const item = list[i];
      if (isInstructionItem(item)) {
        if (!human && matches(payloadTokens(item, key, textType), instructions)) found = i;
        continue;
      }
      if (!isUserItem(item) || isToolImages(item)) continue;
      const content = Array.isArray(item.content) ? item.content : [];
      const results = content.filter((p) => isObj(p) && p.type === "tool_result").length;
      if (results && results < content.length) return undefined;
      if (results) continue;
      if (!matches(payloadTokens(item, key, textType), options)) return undefined;
      found = i;
    }
    if (found < 0) return undefined;
    out.push(found);
  }
  for (; i < list.length; i += 1) {
    const item = list[i];
    if (!isUserItem(item) || isToolImages(item)) continue;
    const content = Array.isArray(item.content) ? item.content : [];
    if (!content.length || content.some((p) => !isObj(p) || p.type !== "tool_result")) return undefined;
  }
  return out;
}

function embedded(payload: unknown, messages: readonly unknown[]): { payload: unknown } | undefined {
  if (!isObj(payload) || ("messages" in payload && "input" in payload)) return undefined;
  const key: Container | undefined = Array.isArray(payload.messages) ? "messages" : Array.isArray(payload.input) ? "input" : undefined;
  if (!key) return undefined;
  const textType = key === "input" ? "input_text" : "text";
  const list = payload[key] as unknown[];
  if (!consistentShape(list, key)) return undefined;
  const history = messages.filter((m): m is Obj => isObj(m) && m.role === "user" && !isToolImages(m));
  const current = history.map((m) => isHuman(m)).lastIndexOf(true);
  if (current < 0) return undefined;
  const expected = history.map(historyTokens);
  const turn = expected[current]!;
  if (!turn.length) return undefined;
  for (const later of expected.slice(current + 1)) if (sameTokens(later, turn)) return undefined;
  const positions = align(list, key, textType, history, expected);
  if (!positions) return undefined;

  const images: Item[] = [];
  const files: Item[] = [];
  const stubs = new Map<string, string>();
  const cuts = new Map<string, Cut[]>();
  for (let k = 0; k < current; k += 1) {
    if (!isHuman(history[k])) continue;
    const i = positions[k]!;
    const item = list[i] as Obj;
    if (Array.isArray(item.content)) {
      const labels = historyImages(history[k]!);
      let n = 0;
      item.content.forEach((part, j) => {
        const image = isObj(part) ? imageData(part, key) : undefined;
        if (!image) return;
        const source = labels[n++];
        const label = str(source?.displayName) ?? str(source?.mimeType) ?? image.mime ?? "image";
        images.push({ size: image.data.length, drop: () => stubs.set(`${i}:${j}`, label) });
      });
    }
    for (const [j, text] of textsOf(item, textType)) {
      const at = `${i}:${j}`;
      for (const block of fileBlocks(text)) {
        if (!worthCutting(block)) continue;
        files.push({
          size: block.end - block.start,
          drop: () => {
            const held = cuts.get(at);
            if (held) held.push(block);
            else cuts.set(at, [block]);
          },
        });
      }
    }
  }
  const trimmedImages = budget(images, MAX_EARLIER_IMAGES, MAX_EARLIER_IMAGE_CHARS);
  const trimmedFiles = budget(files, Infinity, MAX_EARLIER_FILE_CHARS);
  if (!trimmedImages && !trimmedFiles) return undefined;
  const next = list.map((item, i) => {
    if (!isObj(item)) return item;
    const own = cuts.get(`${i}:-1`);
    if (typeof item.content === "string") return own ? { ...item, content: cut(item.content, own) } : item;
    if (!Array.isArray(item.content)) return item;
    let changed = false;
    const content = item.content.map((part, j) => {
      const at = `${i}:${j}`;
      const label = stubs.get(at);
      const partCuts = cuts.get(at);
      if (label === undefined && !partCuts) return part;
      changed = true;
      if (label !== undefined) {
        return { type: textType, text: imageNote(label), ...(isObj(part) && part.cache_control !== undefined && { cache_control: part.cache_control }) };
      }
      return { ...(part as Obj), text: cut((part as Obj).text as string, partCuts!) };
    });
    return changed ? { ...item, content } : item;
  });
  return { payload: { ...payload, [key]: next } };
}

const isSpace = (c: string | undefined) => c !== undefined && /\s/.test(c);
const PROBE = 64;

function startsAt(prompt: string, part: string, at: number): boolean {
  spend(Math.min(PROBE, part.length));
  if (!prompt.startsWith(part.slice(0, PROBE), at)) return false;
  if (part.length <= PROBE) return true;
  spend(part.length);
  return prompt.startsWith(part, at);
}

function locate(prompt: string, parts: string[], from: number): [number, number] | undefined {
  let start = prompt.indexOf(parts[0]!, from);
  while (start >= 0) {
    spend(parts[0]!.length);
    let end = start + parts[0]!.length;
    for (let p = 1; p < parts.length; p += 1) {
      const part = parts[p]!;
      let gap = 0;
      while (gap <= MAX_JOIN_GAP && !startsAt(prompt, part, end + gap)) {
        if (!isSpace(prompt[end + gap])) gap = MAX_JOIN_GAP;
        gap += 1;
      }
      if (gap > MAX_JOIN_GAP) {
        end = -1;
        break;
      }
      end += gap + part.length;
    }
    if (end >= 0) return [start, end];
    start = prompt.indexOf(parts[0]!, start + 1);
  }
  return undefined;
}

function prose(prompt: string, [start, end]: [number, number]): boolean {
  const text = prompt.slice(start, end);
  let at = 0;
  for (const block of fileBlocks(text)) {
    if (/\S/.test(text.slice(at, block.start))) return true;
    at = block.end;
  }
  return /\S/.test(text.slice(at));
}

function cliFiles(prompt: string, earlier: Obj[], last: Obj, others: Obj[], cuts: Cut[]): Item[] {
  const blocks = fileBlocks(prompt);
  if (!blocks.length) return [];
  const spans: [number, number][] = [];
  let from = 0;
  for (const message of earlier) {
    const parts = textParts(message);
    if (!parts.length) continue;
    const span = locate(prompt, parts, from);
    if (!span || !prose(prompt, span)) return [];
    spans.push(span);
    from = span[1];
  }
  const now = textParts(last);
  if (!now.length) return [];
  const turn = locate(prompt, now, from);
  if (!turn || locate(prompt, now, turn[0] + 1)) return [];

  const quoted = new Index<true>();
  for (const message of others) {
    const parts = textParts(message);
    for (const text of parts.length > 1 ? [parts.join(""), parts.join("\n"), parts.join("\n\n")] : parts) {
      for (const block of fileBlocks(text)) quoted.get(text.slice(block.start, block.end), () => true);
    }
  }
  const groups = new Index<{ inside: boolean }>();
  let span = 0;
  const placed = blocks.map((block) => {
    while (span < spans.length && spans[span]![1] < block.end) span += 1;
    const inside = span < spans.length && spans[span]![0] <= block.start;
    const group = groups.get(prompt.slice(block.start, block.end), () => ({ inside: true }));
    group.inside &&= inside;
    return { block, inside, group };
  });
  return placed.flatMap(({ block, inside, group }) =>
    inside && group.inside && worthCutting(block) && !quoted.find(prompt.slice(block.start, block.end))
      ? [{ size: block.end - block.start, drop: () => cuts.push(block) }]
      : []);
}

type Seen = { earlier: number; current: number; other: number; payload: number; label?: string };

function cli(payload: unknown, messages: readonly unknown[]): { payload: unknown } | undefined {
  if (!isObj(payload) || typeof payload.prompt !== "string") return undefined;
  if (payload.images !== undefined && !Array.isArray(payload.images)) return undefined;
  const humans = messages.filter(isHuman);
  const last = humans.at(-1);
  if (!last) return undefined;
  const earlier = humans.slice(0, -1);
  const others = messages.filter((m): m is Obj => isObj(m) && !isHuman(m));
  const prompt = payload.prompt;
  const source = (payload.images ?? []) as unknown[];

  const seen = new Index<Seen>();
  const entry = (data: string) => seen.get(countImage(data), () => ({ earlier: 0, current: 0, other: 0, payload: 0 }));
  const note = (list: Obj[], field: "earlier" | "current" | "other") => {
    for (const message of list) {
      for (const part of historyImages(message)) {
        const s = entry(part.data as string);
        s[field] += 1;
        if (field === "earlier") s.label ??= str(part.displayName) ?? str(part.mimeType);
      }
    }
  };
  note(earlier, "earlier");
  note([last], "current");
  note(others, "other");
  const isImage = (image: unknown): image is Obj =>
    isObj(image) && image.type === "image" && typeof image.data === "string" && !!image.data && typeof image.mimeType === "string" && image.mimeType.startsWith("image/");
  for (const image of source) if (isImage(image)) entry(image.data as string).payload += 1;
  const images: Item[] = [];
  const dropped = new Map<number, string>();
  source.forEach((image, i) => {
    if (!isImage(image)) return;
    const s = seen.find(image.data as string)!;
    if (s.current || s.other || s.payload !== s.earlier) return;
    const label = str(image.displayName) ?? s.label ?? str(image.mimeType) ?? "image";
    images.push({ size: (image.data as string).length, drop: () => dropped.set(i, label) });
  });

  const cuts: Cut[] = [];
  const files = cliFiles(prompt, earlier, last, others, cuts);
  const trimmedImages = budget(images, MAX_EARLIER_IMAGES, MAX_EARLIER_IMAGE_CHARS);
  const trimmedFiles = budget(files, Infinity, MAX_EARLIER_FILE_CHARS);
  if (!trimmedImages && !trimmedFiles) return undefined;
  const notes = [...dropped.values()].map(imageNote);
  const text = cut(prompt, cuts);
  return {
    payload: {
      ...payload,
      prompt: notes.length ? `${text}\n\n${notes.join("\n")}` : text,
      ...(payload.images !== undefined && { images: source.filter((_, i) => !dropped.has(i)) }),
    },
  };
}

export function attachmentBudget(own: (ctx: SessionCtx) => boolean) {
  return (event: ModelRequest, ctx: SessionCtx): { payload: unknown } | undefined => {
    try {
      if (event.requestKind !== "turn" || !own(ctx) || !Array.isArray(event.messages)) return undefined;
      work.chars = 0;
      work.blocks = 0;
      work.compared = 0;
      work.images = 0;
      if (event.runtime === "embedded") return embedded(event.payload, event.messages);
      if (event.runtime === "cli") return cli(event.payload, event.messages);
    } catch {}
    return undefined;
  };
}
