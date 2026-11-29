export type LogLevel = "debug" | "info" | "warn" | "error";
export type LogFields = Readonly<Record<string, unknown>>;
/** Receives one complete line, including the trailing newline. */
export type LogSink = (line: string) => void;

export interface Logger {
  log(level: LogLevel, msg: string, fields?: LogFields): void;
  debug(msg: string, fields?: LogFields): void;
  info(msg: string, fields?: LogFields): void;
  warn(msg: string, fields?: LogFields): void;
  error(msg: string, fields?: LogFields): void;
  /** Logger that adds `fields` to every line (call-site fields override them); inherits the level filter. */
  child(fields: LogFields): Logger;
}

const stdoutSink: LogSink = (line) => {
  process.stdout.write(line);
};

/** Field names that must never reach a log line (secrets). */
const REDACTED_KEYS: ReadonlySet<string> = new Set(["streamKey", "secret", "hookSecret", "shieldSecret", "controlSecret", "metadataSecret", "authorization"]);

const LEVEL_ORDER: Readonly<Record<LogLevel, number>> = { debug: 0, info: 1, warn: 2, error: 3 };

/**
 * JSON-lines logger. ts, level and msg always win over caller-supplied fields of the same name.
 * Secret fields (REDACTED_KEYS) are dropped at any depth. Lines below `level` are dropped.
 */
export function createLogger(sink: LogSink = stdoutSink, now: () => Date = () => new Date(), level: LogLevel = "debug"): Logger {
  const min = LEVEL_ORDER[level];
  const make = (base: LogFields): Logger => {
    const log = (lvl: LogLevel, msg: string, fields?: LogFields): void => {
      if (LEVEL_ORDER[lvl] < min) return;
      const ts = now().toISOString();
      const record = Object.assign({ ts, level: lvl, msg }, base, fields, { ts, level: lvl, msg });
      sink(JSON.stringify(record, (k, v) => (REDACTED_KEYS.has(k) ? undefined : v)) + "\n");
    };
    return {
      log,
      debug: (m, f) => log("debug", m, f),
      info: (m, f) => log("info", m, f),
      warn: (m, f) => log("warn", m, f),
      error: (m, f) => log("error", m, f),
      child: (f) => make({ ...base, ...f }),
    };
  };
  return make({});
}
