export interface PutOptions {
  readonly contentType: string;
  readonly cacheControl: string;
  /** Aborts the request (P10 D6 request timeout, D11 shutdown). */
  readonly signal?: AbortSignal;
}

/** P10 D12. `put` resolves once the object is stored and rejects on any failure (HTTP status, network, abort). */
export interface ObjectStore {
  put(key: string, body: Buffer, opts: PutOptions): Promise<void>;
}

/** A store request the service answered with a non-2xx status. */
export class StoreHttpError extends Error {
  readonly status: number;
  constructor(message: string, status: number) {
    super(message);
    this.name = "StoreHttpError";
    this.status = status;
  }
}
