/*
 * Minimal metrics registry with Prometheus text format 0.0.4 exposition (P4 design §1 D1, D3): push counters,
 * histograms, and counters/gauges whose samples are read from a callback at scrape time.
 */

export type Labels = Readonly<Record<string, string>>;

export interface Sample {
  readonly labels?: Labels;
  readonly value: number;
}

export interface Counter {
  inc(n?: number): void;
}

export interface HistogramSeries {
  observe(value: number): void;
}

export interface Histogram {
  /** The series for these label values (created on first use); callers on the hot path keep the returned object. */
  labels(values: Labels): HistogramSeries;
}

interface Family {
  render(out: string[]): void;
}

const NAME_RE = /^[a-zA-Z_:][a-zA-Z0-9_:]*$/;
const LABEL_NAME_RE = /^[a-zA-Z_][a-zA-Z0-9_]*$/;

export const escapeLabelValue = (v: string): string => v.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\n/g, "\\n");
const escapeHelp = (v: string): string => v.replace(/\\/g, "\\\\").replace(/\n/g, "\\n");

export function formatValue(v: number): string {
  if (Number.isNaN(v)) return "NaN";
  if (v === Infinity) return "+Inf";
  if (v === -Infinity) return "-Inf";
  return String(v);
}

function labelPairs(labels: Labels | undefined, extra?: [string, string]): string {
  const parts: string[] = [];
  for (const [k, v] of Object.entries(labels ?? {})) {
    if (!LABEL_NAME_RE.test(k)) throw new Error(`invalid label name: ${k}`);
    parts.push(`${k}="${escapeLabelValue(v)}"`);
  }
  if (extra !== undefined) parts.push(`${extra[0]}="${escapeLabelValue(extra[1])}"`);
  return parts.length === 0 ? "" : `{${parts.join(",")}}`;
}

export class Registry {
  private readonly families = new Map<string, Family>();

  private add(name: string, help: string, type: string, f: (out: string[]) => void): void {
    if (!NAME_RE.test(name)) throw new Error(`invalid metric name: ${name}`);
    if (this.families.has(name)) throw new Error(`duplicate metric: ${name}`);
    this.families.set(name, {
      render: (out) => {
        out.push(`# HELP ${name} ${escapeHelp(help)}`, `# TYPE ${name} ${type}`);
        f(out);
      },
    });
  }

  /** A counter incremented by the caller. */
  counter(name: string, help: string): Counter {
    let value = 0;
    this.add(name, help, "counter", (out) => out.push(`${name} ${formatValue(value)}`));
    return {
      inc(n = 1): void {
        value += n;
      },
    };
  }

  /** A counter or gauge whose samples are read from `collect` at every scrape. */
  collected(type: "counter" | "gauge", name: string, help: string, collect: () => Iterable<Sample>): void {
    this.add(name, help, type, (out) => {
      for (const s of collect()) out.push(`${name}${labelPairs(s.labels)} ${formatValue(s.value)}`);
    });
  }

  histogram(name: string, help: string, labelNames: readonly string[], buckets: readonly number[]): Histogram {
    for (let i = 0; i < buckets.length; i++) {
      if (!Number.isFinite(buckets[i]!) || (i > 0 && buckets[i]! <= buckets[i - 1]!)) throw new Error(`histogram buckets must be finite and ascending: ${name}`);
    }
    interface Series {
      labels: Labels;
      /** Non-cumulative; the last slot is +Inf. */
      counts: number[];
      sum: number;
      count: number;
    }
    const series = new Map<string, Series>();
    this.add(name, help, "histogram", (out) => {
      for (const s of series.values()) {
        let cum = 0;
        for (let i = 0; i < buckets.length; i++) {
          cum += s.counts[i]!;
          out.push(`${name}_bucket${labelPairs(s.labels, ["le", formatValue(buckets[i]!)])} ${cum}`);
        }
        out.push(`${name}_bucket${labelPairs(s.labels, ["le", "+Inf"])} ${s.count}`);
        out.push(`${name}_sum${labelPairs(s.labels)} ${formatValue(s.sum)}`);
        out.push(`${name}_count${labelPairs(s.labels)} ${s.count}`);
      }
    });
    return {
      labels(values: Labels): HistogramSeries {
        const labels: Record<string, string> = {};
        for (const n of labelNames) labels[n] = values[n] ?? "";
        const key = labelNames.map((n) => labels[n]).join("\u0000");
        let s = series.get(key);
        if (s === undefined) {
          s = { labels, counts: new Array<number>(buckets.length + 1).fill(0), sum: 0, count: 0 };
          series.set(key, s);
        }
        const st = s;
        return {
          observe(v: number): void {
            let i = 0;
            while (i < buckets.length && v > buckets[i]!) i++;
            st.counts[i]!++;
            st.sum += v;
            st.count++;
          },
        };
      },
    };
  }

  /** Text format 0.0.4. */
  render(): string {
    const out: string[] = [];
    for (const f of this.families.values()) f.render(out);
    return out.join("\n") + "\n";
  }
}
