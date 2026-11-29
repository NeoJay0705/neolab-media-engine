// Load-test metadata subscriber process (P4 design §5.4): one subscription, shard {k:0, n:1} (all streams). Started by
// run.mjs with an IPC channel; not meant to be run by hand.
// IPC (from run.mjs): {cmd:"init", control:"http://host:port", secret}, {cmd:"window_start"}, {cmd:"window_end"} -> reply
//   {type:"report", ...}, {cmd:"stop"}. A message {type:"ended", reason} is sent when the subscription ends.
import http from "node:http";
import { performance } from "node:perf_hooks";

let open = false;
let startMs = 0;
let eluStart = null;
let batches = 0;
let messages = 0;
let maxBatch = 0;
let totalBatches = 0;
let totalMessages = 0;
let stopping = false;
let ended = null;

function onLine(line) {
  if (line === "") return;
  const batch = JSON.parse(line);
  if (!Array.isArray(batch)) throw new Error("batch is not an array");
  totalBatches++;
  totalMessages += batch.length;
  if (open) {
    batches++;
    messages += batch.length;
    if (batch.length > maxBatch) maxBatch = batch.length;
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
        rest += chunk;
        let nl;
        while ((nl = rest.indexOf("\n")) !== -1) {
          const line = rest.slice(0, nl);
          rest = rest.slice(nl + 1);
          try {
            onLine(line);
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
      subscribe(msg.control, msg.secret);
      break;
    case "window_start":
      open = true;
      startMs = performance.now();
      eluStart = performance.eventLoopUtilization();
      batches = 0;
      messages = 0;
      maxBatch = 0;
      break;
    case "window_end": {
      open = false;
      const seconds = (performance.now() - startMs) / 1000;
      process.send({
        type: "report",
        reqId: msg.reqId,
        batches,
        messages,
        windowS: seconds,
        batchesPerS: batches / seconds,
        messagesPerS: messages / seconds,
        meanBatch: batches === 0 ? 0 : messages / batches,
        maxBatch,
        elu: performance.eventLoopUtilization(eluStart).utilization,
        totalBatches,
        totalMessages,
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
