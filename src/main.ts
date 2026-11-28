import { ConfigError, loadConfig } from "./config/index.js";
import { newBootId } from "./identity/index.js";
import { createLogger } from "./log/index.js";

function configPathFromArgv(argv: readonly string[]): string | undefined {
  const i = argv.indexOf("--config");
  const v = i === -1 ? undefined : argv[i + 1];
  return v === undefined || v.startsWith("--") ? undefined : v;
}

function main(): void {
  const path = configPathFromArgv(process.argv.slice(2));
  if (path === undefined) {
    process.stderr.write("error: missing --config <path>\n");
    process.exit(1);
  }
  try {
    const config = loadConfig(path);
    const bootId = newBootId();
    createLogger().info("engine starting", { nodeId: config.nodeId, bootId });
  } catch (e) {
    if (e instanceof ConfigError) {
      process.stderr.write(`${e.message}\n`);
      process.exit(1);
    }
    throw e;
  }
}

main();
