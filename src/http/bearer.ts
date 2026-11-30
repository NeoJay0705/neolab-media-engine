import { createHash, timingSafeEqual } from "node:crypto";

const sha256 = (s: string): Buffer => createHash("sha256").update(s).digest();

/**
 * Constant-time check of `Authorization: Bearer <secret>` against a list of accepted secrets (P7 design D3, R9.7).
 * The SHA-256 of the header is compared with the SHA-256 of every accepted value using `timingSafeEqual`, without an
 * early exit; hashing equalizes the compared lengths.
 */
export function bearerCheck(secrets: readonly string[]): (header: string | undefined) => boolean {
  const expected = secrets.map((s) => sha256(`Bearer ${s}`));
  return (header) => {
    const got = sha256(header ?? "");
    let ok = false;
    for (const e of expected) if (timingSafeEqual(got, e)) ok = true;
    return ok;
  };
}
