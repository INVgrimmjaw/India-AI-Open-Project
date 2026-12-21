import { createHmac, timingSafeEqual } from "node:crypto";
import { AppError } from "../../http/errors.ts";

/** How far the signed timestamp may be from our clock. Older signatures are treated as replays. */
export const TOLERANCE_SECONDS = 300;

function hmac(secret: string, timestamp: string, rawBody: string | Buffer): Buffer {
  return createHmac("sha256", secret).update(`${timestamp}.`).update(rawBody).digest();
}

/** Builds the X-Signature header. Used by the mock payment provider and the tests. */
export function signPayload(secret: string, rawBody: string, unixSeconds = Math.floor(Date.now() / 1000)): string {
  return `t=${unixSeconds},v1=${hmac(secret, String(unixSeconds), rawBody).toString("hex")}`;
}

/**
 * Throws unless `header` is a fresh signature of exactly these bytes.
 * It needs the raw body: parsing the JSON and serialising it again can change the bytes.
 */
export function verifySignature(
  header: string | undefined,
  rawBody: Buffer,
  secret: string,
  nowSeconds = Date.now() / 1000,
): void {
  const [, timestamp, signature] = /^t=(\d{1,12}),v1=([0-9a-f]{64})$/i.exec(header ?? "") ?? [];
  if (!timestamp || !signature) {
    throw new AppError(401, "INVALID_SIGNATURE", "X-Signature must look like t=<unix seconds>,v1=<hex HMAC-SHA256>.");
  }
  // timingSafeEqual takes the same time wherever the bytes differ, so it tells a forger nothing.
  if (!timingSafeEqual(hmac(secret, timestamp, rawBody), Buffer.from(signature, "hex"))) {
    throw new AppError(401, "INVALID_SIGNATURE", "The signature does not match the body.");
  }
  if (Math.abs(nowSeconds - Number(timestamp)) > TOLERANCE_SECONDS) {
    throw new AppError(401, "SIGNATURE_EXPIRED", "The signature timestamp is too far from the current time.");
  }
}
