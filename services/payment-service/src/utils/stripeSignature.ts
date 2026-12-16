import crypto from "crypto";
import { ValidationError } from "@bhookbox/shared-utils";

/**
 * Generates a standard Stripe `Stripe-Signature` header (`t=<unix>,v1=<hmac_sha256>`).
 */
export function signStripePayload(rawBody: string | Buffer, secret: string, timestamp?: number): string {
  const ts = timestamp ?? Math.floor(Date.now() / 1000);
  const payloadStr = Buffer.isBuffer(rawBody) ? rawBody.toString("utf8") : rawBody;
  const sig = crypto.createHmac("sha256", secret).update(`${ts}.${payloadStr}`).digest("hex");
  return `t=${ts},v1=${sig}`;
}

/**
 * Verifies Stripe HMAC-SHA256 webhook signature using constant-time comparison
 * and enforces a 5-minute replay tolerance window.
 */
export function verifyStripeSignature(
  rawBody: string | Buffer,
  signatureHeader: string | undefined,
  secret: string,
  toleranceSeconds = 300
): void {
  if (!signatureHeader) {
    throw new ValidationError("Missing Stripe-Signature header");
  }

  const parts = Object.fromEntries(
    signatureHeader.split(",").map((kv) => {
      const idx = kv.indexOf("=");
      return idx === -1 ? [kv.trim(), ""] : [kv.slice(0, idx).trim(), kv.slice(idx + 1).trim()];
    })
  );

  const ts = Number(parts.t);
  const v1 = parts.v1;
  if (!ts || !v1) {
    throw new ValidationError("Malformed Stripe-Signature header");
  }

  const age = Math.abs(Math.floor(Date.now() / 1000) - ts);
  if (age > toleranceSeconds) {
    throw new ValidationError("Stripe webhook timestamp outside tolerance window");
  }

  const payloadStr = Buffer.isBuffer(rawBody) ? rawBody.toString("utf8") : rawBody;
  const expected = crypto.createHmac("sha256", secret).update(`${ts}.${payloadStr}`).digest("hex");

  const expectedBuf = Buffer.from(expected, "hex");
  const receivedBuf = Buffer.from(v1, "hex");
  if (expectedBuf.length !== receivedBuf.length || !crypto.timingSafeEqual(expectedBuf, receivedBuf)) {
    throw new ValidationError("Invalid Stripe webhook signature");
  }
}
