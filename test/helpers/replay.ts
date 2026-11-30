import { codecString } from "../../src/media/rendition.js";
import type { InitInfo, PipelineOutput } from "../../src/media/rendition.js";
import type { Configs, Ev } from "./renditions.js";

/** The `InitInfo` the pipeline gives its output for the rig's configurations (the rig's recorder drops it). */
export function infoOf(c: Configs): InitInfo {
  return { codecs: codecString(c.video, c.aac), width: c.video.width, height: c.video.height, channels: c.aac.channels, sampleRate: c.aac.outputSampleRate };
}

/** Applies one recorded event to an output. */
export function applyEv(out: PipelineOutput, e: Ev, info: InitInfo): void {
  switch (e.e) {
    case "init":
      return out.init(e.version, e.bytes, info);
    case "segmentStart": {
      const { e: _e, ...rest } = e;
      return out.segmentStart(rest);
    }
    case "part": {
      const { e: _e, ...rest } = e;
      return out.part(rest);
    }
    case "hint":
      return out.hint({ msn: e.msn, index: e.index });
    case "segmentEnd": {
      const { e: _e, ...rest } = e;
      return out.segmentEnd(rest);
    }
    case "end":
      return out.end();
  }
}

/** Applies `events[from, to)`. */
export function replay(out: PipelineOutput, events: readonly Ev[], info: InitInfo, from = 0, to = events.length): void {
  for (let i = from; i < to; i++) applyEv(out, events[i]!, info);
}
