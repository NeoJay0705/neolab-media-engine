/**
 * Transcoding capacity (P9 design D20). The unit is an encoder: one per transcoded or compatibility video rendition and
 * one for the AAC encoder. The limit is `transcode.maxEncoders` (0 for `encoder: none`), and 0 while the encoder is
 * unusable (D21: a failed probe).
 */
export class TranscodeCapacity {
  private used = 0;
  private usable = true;

  constructor(private readonly maxEncoders: number) {}

  /** The effective limit. */
  get limit(): number {
    return this.usable ? this.maxEncoders : 0;
  }

  get inUse(): number {
    return this.used;
  }

  get free(): number {
    return Math.max(0, this.limit - this.used);
  }

  /** D21: false while the encoder probe fails (the effective limit is 0 and nothing new fits; running leases stay). */
  setUsable(usable: boolean): void {
    this.usable = usable;
  }

  get isUsable(): boolean {
    return this.usable;
  }

  /** Reserves `units` (may be 0); undefined when fewer than `units` are free. */
  lease(units: number): TranscodeLease | undefined {
    if (units > this.free) return undefined;
    this.used += units;
    return new TranscodeLease(this, units, (n) => void (this.used -= n));
  }

  /** @internal */
  tryGrow(n: number): boolean {
    if (n > this.free) return false;
    this.used += n;
    return true;
  }
}

/** The units one connection holds. */
export class TranscodeLease {
  private held: number;
  private open = true;

  constructor(
    private readonly capacity: TranscodeCapacity,
    units: number,
    private readonly give: (n: number) => void,
  ) {
    this.held = units;
  }

  get units(): number {
    return this.held;
  }

  get released(): boolean {
    return !this.open;
  }

  /** T2: the actual need replaces the reservation. False (nothing changed) when an increase does not fit or the lease is released. */
  resize(units: number): boolean {
    if (!this.open) return false;
    if (units > this.held) {
      if (!this.capacity.tryGrow(units - this.held)) return false;
    } else this.give(this.held - units);
    this.held = units;
    return true;
  }

  /** A planned rendition was removed (D20): gives `n` units back. */
  releaseUnits(n = 1): void {
    if (!this.open) return;
    const k = Math.min(n, this.held);
    this.held -= k;
    this.give(k);
  }

  /** Connection close: gives everything back. Idempotent. */
  release(): void {
    if (!this.open) return;
    this.open = false;
    this.give(this.held);
    this.held = 0;
  }
}
