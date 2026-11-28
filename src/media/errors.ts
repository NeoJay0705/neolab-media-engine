/** A media-level protocol violation. `detail` is the string passed to SinkControl.fail(). */
export class MediaError extends Error {
  readonly detail: string;
  constructor(detail: string) {
    super(detail);
    this.name = "MediaError";
    this.detail = detail;
  }
}
