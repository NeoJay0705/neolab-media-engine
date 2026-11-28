import { ConfigError, loadConfig, type Config } from "./config/index.js";
import { HlsStore } from "./hls/store.js";
import { createHttpServer } from "./http/server.js";
import { newBootId } from "./identity/index.js";
import { createLogger } from "./log/index.js";
import { createMediaPipeline } from "./media/pipeline.js";
import { createRtmpServer } from "./rtmp/server.js";

function configPathFromArgv(argv: readonly string[]): string | undefined {
  const i = argv.indexOf("--config");
  const v = i === -1 ? undefined : argv[i + 1];
  return v === undefined || v.startsWith("--") ? undefined : v;
}

async function run(config: Config): Promise<void> {
  const logger = createLogger();
  const bootId = newBootId();
  logger.info("engine starting", { nodeId: config.nodeId, bootId });

  const store = new HlsStore({ hls: config.hls, logger });
  const http = createHttpServer({ config, logger, store });
  const rtmp = createRtmpServer({
    config,
    nodeId: config.nodeId,
    bootId,
    logger,
    sinkFactory: (info, ctl) => createMediaPipeline({ hls: config.hls, logger, output: store.output(info.connectionId) }, ctl),
  });

  const h = await http.listen();
  logger.info("http listening", { host: h.host, port: h.port });
  const r = await rtmp.listen();
  logger.info("rtmp listening", { host: config.rtmp.host, port: r.port });

  let stopping = false;
  const stop = (signal: string): void => {
    if (stopping) return;
    stopping = true;
    logger.info("engine stopping", { signal });
    void Promise.all([rtmp.close(), http.close()]).then(() => {
      store.close();
      process.exit(0);
    });
  };
  process.on("SIGINT", () => stop("SIGINT"));
  process.on("SIGTERM", () => stop("SIGTERM"));
}

const path = configPathFromArgv(process.argv.slice(2));
if (path === undefined) {
  process.stderr.write("error: missing --config <path>\n");
  process.exit(1);
}
let config: Config;
try {
  config = loadConfig(path);
} catch (e) {
  if (e instanceof ConfigError) {
    process.stderr.write(`${e.message}\n`);
    process.exit(1);
  }
  throw e;
}
run(config).catch((e: unknown) => {
  process.stderr.write(`error: ${e instanceof Error ? e.message : String(e)}\n`);
  process.exit(1);
});
