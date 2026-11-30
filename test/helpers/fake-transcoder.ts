import type { SchedulerCommand } from "../../src/media/scheduler.js";
import type { TranscoderFactory, TranscoderHost } from "../../src/transcode/types.js";

/** The T7 fake transcoder: records the host of every session, the scheduler commands it receives, and its closes. */
export class FakeTranscoder {
  readonly hosts: TranscoderHost[] = [];
  readonly commands: SchedulerCommand[] = [];
  closes = 0;

  readonly factory: TranscoderFactory = (host) => {
    this.hosts.push(host);
    const unsubscribe = host.scheduler.subscribe((c) => void this.commands.push(c));
    return {
      close: () => {
        this.closes++;
        unsubscribe();
      },
    };
  };
}
