// Metadata subscriber of the transcoding load test (P9 V13): one subscription (shard {k:0,n:1}); feeds the D22 latency
// tracker (latency.mjs) with every message and a receive timestamp taken when the chunk carrying it was read.
// IPC (from transcode-run.mjs): {cmd:"init", control, secret}, {cmd:"window_start"}, {cmd:"window_end"} -> {type:"report", ...},
//   {cmd:"stop"}; {type:"ended", reason} is sent when the subscription ends; {type:"started"} when ready.
import { createWriteStream } from "node:fs";
import http from "node:http";
import { performance } from "node:perf_hooks";
import { LatencyTracker } from "./latency.mjs";

let open = false;
let stopping = false;
let ended = null;
let eluStart = null;
let startMs = 0;
let latencies = []; // {label, latencyMs, connectionId}
let segEnds = []; // {label, connectionId, frameRate}
let parts = new Map(); // label -> {count, gaps, mediaSec}
let messages = 0;
let protocolVersion = null;
let dump = null;

const tracker = new LatencyTracker({
  onLatency: (s) => open && latencies.push({ label: s.label, connectionId: s.connectionId, latencyMs: Math.round(s.latencyMs * 100) / 100 }),
  onSegmentEnd: (s) => open && !s.gap && s.frameRate > 0 && segEnds.push({ label: s.label, connectionId: s.connectionId, frameRate: s.frameRate }),
  onPart: (s) => {
    if (!open) return;
    const k = `${s.label}`;
    const e = parts.get(k) ?? { count: 0, gaps: 0, mediaSec: 0 };
    e.count++;
    if (s.gap) e.gaps++;
    else e.mediaSec += s.durationSec;
    parts.set(k, e);
  },
});

function onLine(line, at) {
  if (line === "") return;
  dump?.write(`${at.toFixed(2)} ${line}\n`);
  const batch = JSON.parse(line);
  if (!Array.isArray(batch)) throw new Error("batch is not an array");
  for (const m of batch) {
    if (m.type === "hello") protocolVersion = m.protocolVersion;
    messages++;
    tracker.handle(m, at);
  }
}

function subscribe(control, secret) {
  const body = JSON.stringify({ shard: { k: 0, n: 1 } });
  const req = http.request(
    `${control}/v1/metadata/subscribe`,
    { method: "POST", headers: { Authorization: `Bearer ${secret}`, "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body) } },
    (res) => {
      if (res.statusCode !== 200) {
        ended = `status ${res.statusCode}`;
        process.send({ type: "ended", reason: ended });
        res.resume();
        return;
      }
      res.setEncoding("utf8");
      let rest = "";
      res.on("data", (chunk) => {
        const at = performance.now();
        rest += chunk;
        let nl;
        while ((nl = rest.indexOf("\n")) !== -1) {
          const line = rest.slice(0, nl);
          rest = rest.slice(nl + 1);
          try {
            onLine(line, at);
          } catch (err) {
            ended = `bad line: ${err.message}`;
            process.send({ type: "ended", reason: ended });
            req.destroy();
            return;
          }
        }
      });
      res.on("end", () => {
        if (!stopping && ended === null) {
          ended = "subscription closed by the engine";
          process.send({ type: "ended", reason: ended });
        }
      });
      res.on("error", () => undefined);
    },
  );
  req.on("error", (err) => {
    if (!stopping && ended === null) {
      ended = String(err.message ?? err);
      process.send({ type: "ended", reason: ended });
    }
  });
  req.end(body);
}

process.on("message", (msg) => {
  switch (msg.cmd) {
    case "init":
      if (msg.dump) dump = createWriteStream(msg.dump);
      subscribe(msg.control, msg.secret);
      break;
    case "window_start":
      open = true;
      startMs = performance.now();
      eluStart = performance.eventLoopUtilization();
      latencies = [];
      segEnds = [];
      parts = new Map();
      messages = 0;
      break;
    case "window_end": {
      open = false;
      process.send({
        type: "report",
        reqId: msg.reqId,
        windowS: (performance.now() - startMs) / 1000,
        latencies,
        segEnds,
        parts: Object.fromEntries(parts),
        messages,
        protocolVersion,
        elu: performance.eventLoopUtilization(eluStart).utilization,
        ended,
      });
      break;
    }
    case "stop":
      stopping = true;
      process.exit(0);
  }
});
process.on("disconnect", () => process.exit(0));
process.send({ type: "started" });
