// Load-test viewer process (P4 design §5.3, Shield model): hosts many viewers, one per stream. Started by run.mjs with
// an IPC channel; not meant to be run by hand.
//
// Per stream: GET llhls.m3u8; then repeat: read (msn, index) from the latest playlist's EXT-X-PRELOAD-HINT, send the
// blocking reload (_HLS_msn, _HLS_part) and, in parallel, GET the hinted part. No segment fetches. ENDLIST or any
// non-2xx response is a viewer error (the stream's viewer stops).
//
// Part lateness: arrival_k = completion of the part GET; M_k = media time of the parts after the viewer's first received
// part up to and including part k (skipped parts included, durations from EXT-X-PART lines); offset_k = arrival_k - M_k;
// base = min offset over warm-up and window; lateness_k = offset_k - base.
//
// IPC (from run.mjs): {cmd:"init", media:"http://host:port"}, {cmd:"add", streams:[{id,index}]}, {cmd:"warmup_start"},
//   {cmd:"window_start"}, {cmd:"window_end"} -> reply {type:"report", ...}, {cmd:"stop"}.
import http from "node:http";
import { performance } from "node:perf_hooks";

const PART_RE = /^#EXT-X-PART:DURATION=([0-9.]+),URI="part-(\d+)\.(\d+)\.m4s"/;
const HINT_RE = /^#EXT-X-PRELOAD-HINT:TYPE=PART,URI="part-(\d+)\.(\d+)\.m4s"/;
const REQUEST_TIMEOUT_MS = 20000;

let mediaBase = null;
const agent = new http.Agent({ keepAlive: true, maxSockets: Infinity });
const streams = new Map();
let stopping = false;
let windowOpen = false;
let windowStartMs = 0;
let windowParts = 0;
let eluStart = null;
let errorsSinceWarmup = 0;
let errorSamples = [];

/** GET; resolves {status, body (string, when `text`), end (performance.now() at the end of the body)}. */
function get(path, text) {
  return new Promise((resolve, reject) => {
    const req = http.get(`${mediaBase}${path}`, { agent, timeout: REQUEST_TIMEOUT_MS }, (res) => {
      const chunks = [];
      if (text) res.on("data", (c) => chunks.push(c));
      else res.resume();
      res.on("end", () => resolve({ status: res.statusCode, body: text ? Buffer.concat(chunks).toString("utf8") : "", end: performance.now() }));
      res.on("error", reject);
    });
    req.on("timeout", () => req.destroy(new Error(`timeout ${path}`)));
    req.on("error", reject);
  });
}

function parsePlaylist(body) {
  const parts = [];
  let hint = null;
  let ended = false;
  for (const line of body.split("\n")) {
    let m;
    if ((m = PART_RE.exec(line))) parts.push({ duration: Number(m[1]), msn: Number(m[2]), index: Number(m[3]) });
    else if ((m = HINT_RE.exec(line))) hint = { msn: Number(m[1]), index: Number(m[2]) };
    else if (line === "#EXT-X-ENDLIST") ended = true;
  }
  return { parts, hint, ended };
}

function fail(s, message) {
  errorsSinceWarmup++;
  s.stopped = true;
  if (errorSamples.length < 10) errorSamples.push(`${s.id}: ${message}`);
}

async function runStream(s) {
  const base = `/live/${encodeURIComponent(s.id)}`;
  let pl;
  try {
    const r = await get(`${base}/llhls.m3u8`, true);
    if (r.status < 200 || r.status > 299) return fail(s, `playlist status ${r.status}`);
    pl = parsePlaylist(r.body);
  } catch (err) {
    return fail(s, String(err.message ?? err));
  }
  while (!stopping && !s.stopped) {
    if (pl.ended) return fail(s, "ENDLIST");
    if (pl.hint === null) return fail(s, "no preload hint");
    const { msn, index } = pl.hint;
    let reload;
    let part;
    try {
      [reload, part] = await Promise.all([get(`${base}/llhls.m3u8?_HLS_msn=${msn}&_HLS_part=${index}`, true), get(`${base}/part-${msn}.${index}.m4s`, false)]);
    } catch (err) {
      if (stopping) return;
      return fail(s, String(err.message ?? err));
    }
    if (stopping) return;
    if (reload.status < 200 || reload.status > 299) return fail(s, `reload status ${reload.status}`);
    if (part.status < 200 || part.status > 299) return fail(s, `part status ${part.status}`);
    pl = parsePlaylist(reload.body);
    if (pl.ended) return fail(s, "ENDLIST");
    // Media time since the first received part, up to and including this part, from the reload's EXT-X-PART lines.
    const cur = pl.parts.findIndex((p) => p.msn === msn && p.index === index);
    if (cur === -1) return fail(s, `part ${msn}.${index} not in the reloaded playlist`);
    if (s.last === null) {
      s.media = 0;
    } else {
      const prev = pl.parts.findIndex((p) => p.msn === s.last.msn && p.index === s.last.index);
      if (prev === -1) return fail(s, `lost position after part ${s.last.msn}.${s.last.index}`);
      for (let i = prev + 1; i <= cur; i++) s.media += pl.parts[i].duration;
    }
    s.last = { msn, index };
    const offset = part.end - s.media * 1000;
    if (offset < s.minOffset) s.minOffset = offset;
    if (windowOpen) {
      s.windowOffsets.push(offset);
      windowParts++;
    }
  }
}

function addStreams(list) {
  for (const { id, index } of list) {
    if (streams.has(id)) continue;
    const s = { id, index, last: null, media: 0, minOffset: Infinity, windowOffsets: [], stopped: false };
    streams.set(id, s);
    void runStream(s);
  }
}

function report() {
  windowOpen = false;
  const elu = performance.eventLoopUtilization(eluStart);
  const lateness = [];
  for (const s of streams.values()) {
    for (const o of s.windowOffsets) lateness.push(Math.round((o - s.minOffset) * 100) / 100);
    s.windowOffsets = [];
  }
  return {
    type: "report",
    streams: streams.size,
    parts: windowParts,
    errors: errorsSinceWarmup,
    errorSamples,
    latenessMs: lateness,
    elu: elu.utilization,
    windowMs: performance.now() - windowStartMs,
    stoppedStreams: [...streams.values()].filter((s) => s.stopped).length,
  };
}

process.on("message", (msg) => {
  switch (msg.cmd) {
    case "init":
      mediaBase = msg.media;
      break;
    case "add":
      addStreams(msg.streams);
      break;
    case "warmup_start":
      errorsSinceWarmup = 0;
      errorSamples = [];
      for (const s of streams.values()) s.minOffset = Infinity;
      break;
    case "window_start":
      windowOpen = true;
      windowParts = 0;
      windowStartMs = performance.now();
      eluStart = performance.eventLoopUtilization();
      for (const s of streams.values()) s.windowOffsets = [];
      break;
    case "window_end":
      process.send({ ...report(), reqId: msg.reqId });
      break;
    case "stop":
      stopping = true;
      agent.destroy();
      process.exit(0);
  }
});
process.on("disconnect", () => process.exit(0));
process.send({ type: "started" });
