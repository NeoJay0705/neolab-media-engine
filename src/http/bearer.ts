import { createHash, timingSafeEqual } from "node:crypto";

const sha256 = (s: string): Buffer => createHash("sha256").update(s).digest();

/** Constant-time check of `Authorization: Bearer <secret>` (design D3). Hashing equalizes the compared lengths. */
export function bearerCheck(secret: string): (header: string | undefined) => boolean {
  const expected = sha256(`Bearer ${secret}`);
  return (header) => timingSafeEqual(sha256(header ?? ""), expected);
}
