import { mkdir, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve, sep } from "node:path";
import { randomBytes } from "node:crypto";
import type { ObjectStore, PutOptions } from "./types.js";

/** P10 D13: writes `<path>/<key>` through a temporary file in the same directory and a rename (development and tests). */
export class DirStore implements ObjectStore {
  private readonly root: string;

  constructor(path: string) {
    this.root = resolve(path);
  }

  async put(key: string, body: Buffer, opts: PutOptions): Promise<void> {
    opts.signal?.throwIfAborted();
    const segments = key.split("/");
    if (key === "" || key.startsWith("/") || key.includes("\0") || key.includes("\\") || segments.some((s) => s === "" || s === "." || s === "..")) {
      throw new Error(`invalid object key: ${JSON.stringify(key)}`);
    }
    const dest = resolve(join(this.root, key));
    if (!dest.startsWith(this.root + sep)) throw new Error(`invalid object key: ${JSON.stringify(key)}`);
    const dir = dirname(dest);
    await mkdir(dir, { recursive: true });
    opts.signal?.throwIfAborted();
    const tmp = join(dir, `.${randomBytes(8).toString("hex")}.tmp`);
    try {
      await writeFile(tmp, body, opts.signal === undefined ? {} : { signal: opts.signal });
      opts.signal?.throwIfAborted();
      await rename(tmp, dest);
    } catch (e) {
      await rm(tmp, { force: true }).catch(() => {});
      throw e;
    }
  }
}
