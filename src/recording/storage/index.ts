import type { StorageConfig } from "../../config/index.js";
import { DirStore } from "./dir.js";
import { S3Store } from "./s3.js";
import type { ObjectStore } from "./types.js";

export { DirStore } from "./dir.js";
export { amzDateOf, encodeKey, S3Store, s3Target, signV4 } from "./s3.js";
export { StoreHttpError, type ObjectStore, type PutOptions } from "./types.js";

/** Builds the store of `recording.storage`. Keys already carry the configured prefix (the recorder adds it). */
export function createObjectStore(storage: StorageConfig): ObjectStore {
  if (storage.type === "dir") return new DirStore(storage.path);
  return new S3Store(storage);
}
