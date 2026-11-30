import type { Config } from "../config/index.js";

/** The shared secrets in use (P7 design D4). Secrets only: TLS material is replaced on the servers (D8). */
export interface CredentialSnapshot {
  /** Outbound: admission hook calls and event deliveries. */
  readonly hookSecret: string;
  readonly controlSecrets: readonly string[];
  /** Absent: the Shield credential check is off. */
  readonly shieldSecrets?: readonly string[];
  readonly metadataSecrets: readonly string[];
}

export function snapshotOf(config: Config): CredentialSnapshot {
  return {
    hookSecret: config.hook.secret,
    controlSecrets: config.control.secret,
    ...(config.http.shieldSecret === undefined ? {} : { shieldSecrets: config.http.shieldSecret }),
    metadataSecrets: config.metadata.secret,
  };
}

/** Owns the current snapshot. Users read `current` at use time; a reload replaces it in one assignment. */
export class Credentials {
  private snap: CredentialSnapshot;
  constructor(initial: CredentialSnapshot) {
    this.snap = initial;
  }

  get current(): CredentialSnapshot {
    return this.snap;
  }

  replace(next: CredentialSnapshot): void {
    this.snap = next;
  }

  static fromConfig(config: Config): Credentials {
    return new Credentials(snapshotOf(config));
  }
}
