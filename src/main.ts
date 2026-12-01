import { DrainState, createControlServer } from "./control/server.js";
import { EventSender } from "./events/index.js";
import { ConfigError, loadConfig, type Config } from "./config/index.js";
import { HlsStore } from "./hls/store.js";
import { createHttpServer } from "./http/server.js";
import { newBootId } from "./identity/index.js";
import { createLogger } from "./log/index.js";
import { createEngineMetrics } from "./metrics/engine.js";
import { createMetricsServer } from "./metrics/server.js";
import { createMediaPipeline } from "./media/pipeline.js";
import { MetadataHub } from "./metadata/index.js";
import { createReloader } from "./reload/index.js";
import { Credentials } from "./reload/credentials.js";
import { Recorder, createObjectStore } from "./recording/index.js";
import { createRtmpServer } from "./rtmp/server.js";
import { checkEncoderAtStart, createTranscodeRuntime, pipelineTranscode } from "./transcode/index.js";
import { loadAllTls } from "./tls/index.js";

function configPathFromArgv(argv: readonly string[]): string | undefined {
  const i = argv.indexOf("--config");
  const v = i === -1 ? undefined : argv[i + 1];
  return v === undefined || v.startsWith("--") ? undefined : v;
}

async function run(config: Config, configPath: string): Promise<void> {
  const logger = createLogger(undefined, undefined, config.log.level);
  const bootId = newBootId();
  logger.info("engine starting", { nodeId: config.nodeId, bootId });

  // Design §2, §4.1 step 1: all TLS material is read and parsed before anything starts; failure exits with code 1.
  const tls = loadAllTls(config);
  const credentials = Credentials.fromConfig(config);
  // P9 design D21: an unusable encoder fails the start (exit code 1, via the caller's catch) with a clear log.
  try {
    await checkEncoderAtStart(config.transcode);
  } catch (e) {
    logger.error("transcode encoder check failed", { encoder: config.transcode.encoder, error: e instanceof Error ? e.message : String(e) });
    throw e;
  }
  // The metrics exist after the runtime (their gauges read it): the hooks look them up when a session fails or restarts.
  const transcode = createTranscodeRuntime(config.transcode, logger, { hooks: { failure: () => metrics?.transcoderFailure(), restart: () => metrics?.transcoderRestart() } });
  if (config.http.shieldSecret === undefined) logger.warn("http.shieldSecret is not set: the Shield credential check is disabled");

  // P4 design §3, §4: absent when disabled, so the hot paths pay nothing.
  const metrics = config.metrics.enabled
    ? createEngineMetrics({ connections: () => rtmp.connectionCount(), drainMode: () => drain.mode, subscriptions: () => metadata.subscriptionMetrics(), maxStreams: () => rtmp.maxStreams(), transcode: { inUse: () => transcode.capacity.inUse, limit: () => transcode.capacity.limit }, ...(config.recording.storage === undefined ? {} : { recording: { bufferBytes: () => recorder?.bufferBytes() ?? 0, limitBytes: () => config.recording.maxBufferBytes } }) })
    : undefined;
  // Design §4.1: node_up is queued first (seq 1); the sender starts only after every listener is bound.
  const events = new EventSender(config.events, { nodeId: config.nodeId, bootId, secret: () => credentials.current.hookSecret, logger, ...(metrics === undefined ? {} : { onDropped: metrics.eventsDropped, onDeliveryFailed: metrics.eventDeliveryFailed }) });
  events.nodeUp({ media: config.advertise.mediaUrl, control: config.advertise.controlUrl, metadata: new URL("/v1/metadata/subscribe", config.advertise.controlUrl).href });

  const store = new HlsStore({ hls: config.hls, logger });
  // P3 design §6: the hub observes the store before any listener starts.
  const metadata = new MetadataHub({ nodeId: config.nodeId, bootId, metadata: config.metadata, store, logger });
  // P10 D1: with storage configured, the recorder observes the same store; ONE observer calls the hub, then the recorder.
  const recorder = config.recording.storage === undefined
    ? undefined
    : new Recorder({
        store,
        objectStore: createObjectStore(config.recording.storage),
        prefix: config.recording.storage.prefix,
        recording: config.recording,
        nodeId: config.nodeId,
        bootId,
        notify: (connectionId, streamId, message) => metadata.recording(connectionId, streamId, message),
        onDropped: () => metrics?.recordingSegmentDropped(),
        onUploadFailure: () => metrics?.recordingUploadFailure(),
        logger,
      });
  // Each target in its own try/catch: an error in one must not skip the other.
  const guarded = (what: string, fn: () => void): void => {
    try {
      fn();
    } catch (e) {
      logger.error("store observer failed", { target: what, error: e instanceof Error ? e.message : String(e) });
    }
  };
  store.setObserver({
    change: (connectionId, streamId, ver, change) => {
      guarded("metadata", () => metadata.change(connectionId, streamId, ver, change));
      if (recorder !== undefined) guarded("recorder", () => recorder.change(connectionId, streamId, ver, change));
    },
    removed: (connectionId, streamId) => {
      guarded("metadata", () => metadata.removed(connectionId, streamId));
      if (recorder !== undefined) guarded("recorder", () => recorder.removed(connectionId, streamId));
    },
  });
  const http = createHttpServer({ config, logger, store, credentials, ...(metrics === undefined ? {} : { metrics }), ...(tls.http === undefined ? {} : { tls: tls.http }) });
  const drain = new DrainState((mode) => rtmp.setDraining(mode !== null));
  const rtmp = createRtmpServer({
    config,
    credentials,
    nodeId: config.nodeId,
    bootId,
    logger,
    ...(metrics === undefined ? {} : { onIngestBytes: metrics.ingestBytes, onTcpRejected: metrics.tcpRejected, onAdmission: metrics.admission }),
    ...(tls.rtmps === undefined ? {} : { tls: tls.rtmps }),
    transcodeCapacity: transcode.capacity,
    sinkFactory: (info, ctl) => {
      if (info.record === true) recorder?.track(info.connectionId, info.streamId); // before the pipeline can produce changes
      const output = store.output(info.connectionId, info.streamId);
      const t = pipelineTranscode(transcode, info);
      return createMediaPipeline({ hls: config.hls, timestampToleranceMs: config.rtmp.timestampToleranceMs, timestampJumpMs: config.rtmp.timestampJumpMs, logger: logger.child({ connectionId: info.connectionId, streamId: info.streamId }), output, addRendition: output.addRendition, ...(t === undefined ? {} : { transcode: t }) }, ctl);
    },
    observer: {
      ready: (s) => events.ready(s),
      stalled: (s) => events.stalled(s),
      recovered: (s) => events.recovered(s),
      closed: (s, reason) => {
        events.closed(s, reason);
        if (recorder !== undefined) guarded("recorder", () => recorder.closed(s.connectionId));
        metrics?.connectionClosed(reason);
        checkDrained();
      },
    },
  });
  const control = createControlServer({ config, credentials, nodeId: config.nodeId, bootId, logger, rtmp, drain, metadata, ...(metrics === undefined ? {} : { metrics }) });
  const metricsServer = metrics === undefined ? undefined : createMetricsServer({ config: config.metrics, logger, registry: metrics.registry });

  // P7 design D1: installed before the first listener binds (nothing above awaits). The reload runs synchronously.
  const reloader = createReloader({ config, credentials, http, rtmp, logger, ...(metrics === undefined ? {} : { onResult: metrics.configReload }) });
  process.on("SIGHUP", () => void reloader.reload(configPath));

  const h = await http.listen();
  logger.info("http listening", { host: h.host, port: h.port });
  const c = await control.listen();
  logger.info("control listening", { host: c.host, port: c.port });
  if (metricsServer !== undefined) {
    const m = await metricsServer.listen();
    logger.info("metrics listening", { host: m.host, port: m.port });
  }
  const r = await rtmp.listen();
  logger.info("rtmp listening", { host: config.rtmp.host, port: r.port });
  if (config.rtmps !== undefined && r.tlsPort !== undefined) logger.info("rtmps listening", { host: config.rtmps.host, port: r.tlsPort });

  // Design §6.2. Steps 2..6 run once.
  let waitTimer: NodeJS.Timeout | undefined;
  let waitDone = false;
  const closing = async (): Promise<void> => {
    logger.info("engine stopping");
    transcode.probe.stop();
    try {
      await recorder?.close(config.shutdown.recordingFlushTimeoutMs); // P10 D11: before the metadata flush, which delivers the drop notifications
      await metadata.close(config.shutdown.flushTimeoutMs); // P3 design §6.2 step 4a: before the listeners close
      await Promise.all([http.close(), control.close(), rtmp.close(), ...(metricsServer === undefined ? [] : [metricsServer.close()])]);
      await events.flush(config.shutdown.flushTimeoutMs);
      store.close();
    } catch (e) {
      logger.error("shutdown failed", { error: e instanceof Error ? e.message : String(e) });
      process.exit(1);
    }
    process.exit(0);
  };
  const finishWait = (): void => {
    if (waitDone) return;
    waitDone = true;
    if (waitTimer !== undefined) clearTimeout(waitTimer);
    // Step 3: next turn, so in-flight handlers and held playlist releases complete first.
    setImmediate(() => void closing());
  };
  function checkDrained(): void {
    if (drain.mode === "signal" && rtmp.connectionCount() === 0) finishWait();
  }
  const onSignal = (signal: string): void => {
    if (!drain.enterSignal()) return; // further signals are ignored once signal draining has started
    logger.info("engine draining", { signal, connections: rtmp.connectionCount() });
    const max = config.shutdown.maxDrainWaitMs;
    if (max !== undefined) {
      waitTimer = setTimeout(() => {
        logger.warn("drain wait expired", { connections: rtmp.connectionCount() });
        rtmp.shutdownConnections();
        finishWait();
      }, max);
    }
    checkDrained();
  };
  process.on("SIGINT", () => onSignal("SIGINT"));
  process.on("SIGTERM", () => onSignal("SIGTERM"));

  events.start();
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
run(config, path).catch((e: unknown) => {
  process.stderr.write(`error: ${e instanceof Error ? e.message : String(e)}\n`);
  process.exit(1);
});
