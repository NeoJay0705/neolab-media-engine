/** Strict parser of the Prometheus text format 0.0.4 (as written by src/metrics): throws on anything unexpected. */

export interface PromSample {
  name: string;
  labels: Record<string, string>;
  value: number;
}

export interface PromFamily {
  name: string;
  type: string;
  help: string;
  samples: PromSample[];
}

export interface Prom {
  families: Map<string, PromFamily>;
  samples: PromSample[];
  /** The value of the one sample with this exact name and label set; undefined when absent. */
  get(name: string, labels?: Record<string, string>): number | undefined;
  /** All samples with this name whose labels include `labels`. */
  select(name: string, labels?: Record<string, string>): PromSample[];
}

const NAME = "[a-zA-Z_:][a-zA-Z0-9_:]*";
const VALUE_RE = /^(?:[+-]?(?:[0-9]+(?:\.[0-9]*)?|\.[0-9]+)(?:[eE][+-]?[0-9]+)?|[+-]Inf|NaN)$/;
const LABEL_RE = /^([a-zA-Z_][a-zA-Z0-9_]*)="((?:[^"\\\n]|\\[\\"n])*)"/;

function parseValue(s: string, line: string): number {
  if (!VALUE_RE.test(s)) throw new Error(`bad value in: ${line}`);
  if (s === "+Inf") return Infinity;
  if (s === "-Inf") return -Infinity;
  return Number(s);
}

const unescape = (v: string): string => v.replace(/\\([\\"n])/g, (_m, c: string) => (c === "n" ? "\n" : c));

function parseSample(line: string): PromSample {
  const m = new RegExp(`^(${NAME})(\\{.*\\})? (\\S+)$`).exec(line);
  if (!m) throw new Error(`bad sample line: ${line}`);
  const labels: Record<string, string> = {};
  if (m[2] !== undefined) {
    let rest = m[2].slice(1, -1);
    while (rest !== "") {
      const l = LABEL_RE.exec(rest);
      if (!l) throw new Error(`bad label in: ${line}`);
      if (l[1]! in labels) throw new Error(`duplicate label in: ${line}`);
      labels[l[1]!] = unescape(l[2]!);
      rest = rest.slice(l[0].length);
      if (rest.startsWith(",")) {
        rest = rest.slice(1);
        if (rest === "") throw new Error(`trailing comma in: ${line}`);
      } else if (rest !== "") throw new Error(`bad label separator in: ${line}`);
    }
  }
  return { name: m[1]!, labels, value: parseValue(m[3]!, line) };
}

const key = (s: PromSample): string => `${s.name}${JSON.stringify(Object.entries(s.labels).sort())}`;

export function parseProm(text: string): Prom {
  if (!text.endsWith("\n")) throw new Error("text must end with a newline");
  const families = new Map<string, PromFamily>();
  const samples: PromSample[] = [];
  const seen = new Set<string>();
  const helps = new Map<string, string>();
  let current: PromFamily | undefined;
  for (const line of text.slice(0, -1).split("\n")) {
    if (line === "") throw new Error("blank line");
    let m: RegExpExecArray | null;
    if ((m = new RegExp(`^# HELP (${NAME}) (.*)$`).exec(line))) {
      if (helps.has(m[1]!)) throw new Error(`duplicate HELP: ${m[1]}`);
      if (m[2]!.replace(/\\[\\n]/g, "").includes("\\")) throw new Error(`bad escape in HELP: ${line}`);
      helps.set(m[1]!, m[2]!);
    } else if ((m = new RegExp(`^# TYPE (${NAME}) (counter|gauge|histogram|summary|untyped)$`).exec(line))) {
      if (families.has(m[1]!)) throw new Error(`duplicate TYPE: ${m[1]}`);
      if (!helps.has(m[1]!)) throw new Error(`TYPE without HELP: ${m[1]}`);
      current = { name: m[1]!, type: m[2]!, help: helps.get(m[1]!)!, samples: [] };
      families.set(current.name, current);
    } else if (line.startsWith("#")) {
      throw new Error(`unexpected comment: ${line}`);
    } else {
      const s = parseSample(line);
      const suffixes = current?.type === "histogram" ? ["_bucket", "_sum", "_count"] : [""];
      if (current === undefined || !suffixes.some((x) => s.name === current!.name + x)) throw new Error(`sample outside its family: ${line}`);
      if (seen.has(key(s))) throw new Error(`duplicate series: ${line}`);
      seen.add(key(s));
      current.samples.push(s);
      samples.push(s);
    }
  }
  for (const f of families.values()) if (f.type === "histogram") checkHistogram(f);
  const matches = (s: PromSample, labels: Record<string, string> = {}): boolean => Object.entries(labels).every(([k, v]) => s.labels[k] === v);
  return {
    families,
    samples,
    select: (name, labels) => samples.filter((s) => s.name === name && matches(s, labels)),
    get(name, labels = {}) {
      const r = samples.filter((s) => s.name === name && Object.keys(s.labels).length === Object.keys(labels).length && matches(s, labels));
      if (r.length > 1) throw new Error(`ambiguous: ${name}`);
      return r[0]?.value;
    },
  };
}

/** Per label set: le ascending, cumulative counts non-decreasing, the last bucket is +Inf and equals _count, _sum present. */
function checkHistogram(f: PromFamily): void {
  const groups = new Map<string, PromSample[]>();
  for (const s of f.samples) {
    const { le: _le, ...rest } = s.labels;
    const k = JSON.stringify(Object.entries(rest).sort());
    (groups.get(k) ?? groups.set(k, []).get(k)!).push(s);
  }
  for (const [k, ss] of groups) {
    const buckets = ss.filter((s) => s.name === `${f.name}_bucket`);
    const count = ss.filter((s) => s.name === `${f.name}_count`);
    const sum = ss.filter((s) => s.name === `${f.name}_sum`);
    if (count.length !== 1 || sum.length !== 1 || buckets.length === 0) throw new Error(`incomplete histogram ${f.name} ${k}`);
    let prevLe = -Infinity;
    let prev = 0;
    for (const b of buckets) {
      const le = b.labels.le === undefined ? NaN : parseValue(b.labels.le, "le");
      if (!(le > prevLe)) throw new Error(`le not ascending in ${f.name} ${k}`);
      if (b.value < prev) throw new Error(`bucket not cumulative in ${f.name} ${k}`);
      prevLe = le;
      prev = b.value;
    }
    if (prevLe !== Infinity) throw new Error(`last bucket is not +Inf in ${f.name} ${k}`);
    if (prev !== count[0]!.value) throw new Error(`+Inf bucket != _count in ${f.name} ${k}`);
  }
}
