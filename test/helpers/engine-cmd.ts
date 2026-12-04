/**
 * Command used by the black-box tests to start the engine.
 * With `ENGINE_BIN` set the engine is that executable (e.g. the Rust port); otherwise `node dist/main.js` (cwd = repo root).
 * Returns `[command, args]`: `spawn(...engineCmd("--config", cfg), { stdio })`.
 */
export function engineCmd(...engineArgs: string[]): [string, string[]] {
  const bin = process.env.ENGINE_BIN;
  return bin ? [bin, engineArgs] : ["node", ["dist/main.js", ...engineArgs]];
}

/** True when the tests run against an engine executable given by `ENGINE_BIN` instead of the Node engine. */
export const usingEngineBin = (): boolean => Boolean(process.env.ENGINE_BIN);
