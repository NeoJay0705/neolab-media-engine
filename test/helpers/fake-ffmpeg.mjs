#!/usr/bin/env node
// A stand-in for FFmpeg that misbehaves on purpose (P9c T8a session tests). The behavior comes from FAKE_FFMPEG (a JSON object):
//   mode "ok"       reads stdin to its end, writes a valid 64x64 H.264 FLV on every `pipe:N` output (config, then a frame every
//                   `intervalMs` ms, a keyframe every `gop` frames) and exits 0 at the end of the input
//   mode "exit"     writes `lines` lines to stderr and exits with `code` (default 3) right away
//   mode "stall"    like "ok", but output fd `fd` writes nothing after its first frame
//   mode "badflv"   writes garbage on the first output
//   mode "noread"   never reads stdin (its pipe fills up) but keeps its outputs alive
//   mode "hang"     like "ok", but ignores the end of stdin and never exits (`ignoreTerm`: also ignores SIGTERM)
//   mode "silent"   reads stdin, writes the FLV header and the configuration, then nothing (a stalled encoder)
//   mode "truncate" like "ok", but exits 0 at the end of the input with a half tag on the first output
import { createWriteStream } from "node:fs";

const cfg = JSON.parse(process.env.FAKE_FFMPEG ?? "{}");
const mode = cfg.mode ?? "ok";
const fds = process.argv.filter((a) => /^pipe:[3-9]$/.test(a)).map((a) => Number(a.slice(5)));
const AVCC = Buffer.from("0142c00affe100166742c00ada109b0110000003001000000303c0f1226a01000468ce0fc8", "hex");

const tag = (type, ts, body) => {
  const h = Buffer.alloc(11);
  h[0] = type;
  h.writeUIntBE(body.length, 1, 3);
  h.writeUIntBE(ts & 0xffffff, 4, 3);
  h[7] = (ts >>> 24) & 0xff;
  const t = Buffer.alloc(4);
  t.writeUInt32BE(11 + body.length);
  return Buffer.concat([h, body, t]);
};
const HEADER = Buffer.from("464c56010100000009" + "00000000", "hex");
const config = () => tag(9, 0, Buffer.concat([Buffer.from([0x17, 0, 0, 0, 0]), AVCC]));
const frame = (ts, key) => tag(9, ts, Buffer.concat([Buffer.from([key ? 0x17 : 0x27, 1, 0, 0, 0, 0, 0, 0, 2, key ? 0x65 : 0x41, 0x88])]));

if (mode === "exit") {
  for (let i = 0; i < (cfg.lines ?? 30); i++) process.stderr.write(`fake ffmpeg line ${i}\n`);
  process.exit(cfg.code ?? 3);
}

const outs = fds.map((fd) => createWriteStream(null, { fd, autoClose: true }));
for (const o of outs) o.on("error", () => {});
if (mode === "badflv") outs[0].write(Buffer.from("this is not an FLV header at all\n"));
else for (const o of outs) o.write(Buffer.concat([HEADER, config()]));

if (cfg.stderr) process.stderr.write(cfg.stderr + "\n");
if (mode === "hang" && cfg.ignoreTerm) process.on("SIGTERM", () => {});

let n = 0;
let stdinEnded = false;
const interval = cfg.intervalMs ?? 20;
const gop = cfg.gop ?? 25;
const timer = setInterval(() => {
  if (mode === "silent" || mode === "badflv") return;
  if (stdinEnded && mode !== "hang") return;
  const ts = n * interval;
  const key = n % gop === 0;
  outs.forEach((o, i) => {
    if (mode === "stall" && fds[i] === (cfg.fd ?? 4) && n > 0) return;
    o.write(frame(ts, key));
  });
  n++;
}, interval);

const finish = () => {
  clearInterval(timer);
  if (mode === "truncate") outs[0].write(frame(n * interval, true).subarray(0, 14));
  let left = outs.length;
  if (left === 0) process.exit(0);
  for (const o of outs) o.end(() => {
    if (--left === 0) process.exit(cfg.exitCode ?? 0);
  });
};

if (mode === "noread") {
  setInterval(() => {}, 1000);
} else {
  process.stdin.on("data", () => {});
  process.stdin.on("end", () => {
    stdinEnded = true;
    if (mode === "hang") return;
    finish();
  });
}
