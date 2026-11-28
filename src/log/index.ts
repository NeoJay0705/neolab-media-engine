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
}

const stdoutSink: LogSink = (line) => {
  process.stdout.write(line);
};

/** Field names that must never reach a log line (secrets). */
const REDACTED_KEYS: ReadonlySet<string> = new Set(["streamKey", "secret", "hookSecret", "shieldSecret", "controlSecret", "metadataSecret", "authorization"]);

/**
 * JSON-lines logger. ts, level and msg always win over caller-supplied fields of the same name.
 * Secret fields (REDACTED_KEYS) are dropped at any depth.
 */
export function createLogger(sink: LogSink = stdoutSink, now: () => Date = () => new Date()): Logger {
  const log = (level: LogLevel, msg: string, fields?: LogFields): void => {
    const ts = now().toISOString();
    const record = Object.assign({ ts, level, msg }, fields, { ts, level, msg });
    sink(JSON.stringify(record, (k, v) => (REDACTED_KEYS.has(k) ? undefined : v)) + "\n");
  };
  return {
    log,
    debug: (m, f) => log("debug", m, f),
    info: (m, f) => log("info", m, f),
    warn: (m, f) => log("warn", m, f),
    error: (m, f) => log("error", m, f),
  };
}
