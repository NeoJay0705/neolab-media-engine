#!/usr/bin/env node
// Bridge to the example playlist builder (examples/playlist-builder/state.mjs) for cross-implementation tests.
// A long-running process: one JSON request per stdin line, exactly one JSON response line on stdout (same `id` echoed
// when the request has one). It exits 0 when stdin ends. Bad JSON or an unknown op gives an error response and the
// process keeps running.
//
//   {"id":1,"op":"new"}                                  -> {"id":1,"ok":true,"state":<int handle>}   (holds createState())
//   {"op":"apply","state":h,"message":{...}}             -> {"ok":true,"changed":<bool>}  changed = (result !== previous state object);
//                                                           the result replaces the state. On an exception:
//                                                           {"ok":false,"error":{"name":..,"message":..}} and the state is unchanged.
//   {"op":"render","state":h,"connectionId":c,"rendition":"0","uriPrefix":""}
//                                                        -> {"ok":true,"text":<string|null>}  null when the connection or rendition is missing
//   {"op":"renderMaster","state":h,"connectionId":c,"uriPrefix":""}
//                                                        -> {"ok":true,"text":<string|null>}  null when the connection is missing
//   {"op":"inspect","state":h}                           -> {"ok":true,"value":<state as plain JSON: Maps -> objects, keys preserved>}
//   unknown op, unknown handle or bad JSON               -> {"ok":false,"error":{"name":..,"message":..}}
// `uriPrefix` defaults to "" and `rendition` to "0" when absent.
import { createInterface } from "node:readline";
import { apply, createState, render, renderMaster } from "../../examples/playlist-builder/state.mjs";

const states = new Map();
let nextHandle = 1;

const errorOf = (e) => ({ name: e instanceof Error ? e.name : "Error", message: e instanceof Error ? e.message : String(e) });

/** Maps -> plain objects (keys as strings, insertion order), recursively. */
function plain(v) {
  if (v instanceof Map) return Object.fromEntries([...v].map(([k, x]) => [String(k), plain(x)]));
  if (Array.isArray(v)) return v.map(plain);
  if (v !== null && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, plain(x)]));
  return v;
}

function handle(req) {
  if (req === null || typeof req !== "object" || Array.isArray(req)) throw new Error("request must be a JSON object");
  if (req.op === "new") {
    const h = nextHandle++;
    states.set(h, createState());
    return { state: h };
  }
  if (!["apply", "render", "renderMaster", "inspect"].includes(req.op)) throw new Error(`unknown op ${JSON.stringify(req.op)}`);
  const state = states.get(req.state);
  if (state === undefined) throw new Error(`unknown state handle ${JSON.stringify(req.state)}`);
  const prefix = req.uriPrefix ?? "";
  switch (req.op) {
    case "apply": {
      const next = apply(state, req.message);
      states.set(req.state, next);
      return { changed: next !== state };
    }
    case "render": {
      const rendition = state.connections.get(req.connectionId)?.renditions.get(req.rendition ?? "0");
      return { text: rendition === undefined ? null : render(rendition, prefix) };
    }
    case "renderMaster": {
      const conn = state.connections.get(req.connectionId);
      return { text: conn === undefined ? null : renderMaster(conn, prefix) };
    }
    default:
      return { value: plain(state) };
  }
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  if (line.trim() === "") return;
  let id;
  let out;
  try {
    const req = JSON.parse(line);
    if (req !== null && typeof req === "object" && "id" in req) id = req.id;
    out = { ok: true, ...handle(req) };
  } catch (e) {
    out = { ok: false, error: errorOf(e) };
  }
  process.stdout.write(JSON.stringify(id === undefined ? out : { id, ...out }) + "\n");
});
rl.on("close", () => process.exit(0));
