import crypto from "crypto";
import { ValidationError } from "@bhookbox/shared-utils";

const PRIVATE_IP_PATTERNS = [
  /^localhost$/i,
  /^127\./,
  /^10\./,
  /^192\.168\./,
  /^169\.254\./,
  /^172\.(1[6-9]|2\d|3[01])\./,
  /^0\.0\.0\.0$/,
  /^::1$/,
  /^\[::1\]$/,
  /^fc00:/i,
  /^fe80:/i,
];

/**
 * Defense-in-depth SSRF Guard (complementing Squid Forward Proxy ACLs):
 * Rejects webhook URLs pointing to loopback, cloud metadata (169.254.169.254),
 * or RFC1918 private internal networks.
 */
export function assertSafeWebhookUrl(rawUrl: string, allowLocalhostForTests = false): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new ValidationError("Invalid webhook URL");
  }

  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new ValidationError("Webhook URL must use http or https");
  }

  const host = parsed.hostname.toLowerCase();
  const isPrivate = PRIVATE_IP_PATTERNS.some((re) => re.test(host));
  if (isPrivate && !allowLocalhostForTests) {
    throw new ValidationError(
      `SSRF protection blocked webhook target '${host}' (private/loopback/metadata IP not allowed)`
    );
  }
  return parsed;
}

/**
 * Signs an outbound BhookBox partner webhook payload with HMAC-SHA256:
 * Header: `X-BhookBox-Signature: t=<unix>,v1=<hex>`
 */
export function signWebhookPayload(rawBody: string, secret: string, timestamp?: number): string {
  const ts = timestamp ?? Math.floor(Date.now() / 1000);
  const sig = crypto.createHmac("sha256", secret).update(`${ts}.${rawBody}`).digest("hex");
  return `t=${ts},v1=${sig}`;
}

export function verifyWebhookSignature(
  rawBody: string,
  signatureHeader: string | undefined,
  secret: string
): boolean {
  if (!signatureHeader) return false;
  const parts = Object.fromEntries(
    signatureHeader.split(",").map((kv) => {
      const idx = kv.indexOf("=");
      return idx === -1 ? [kv.trim(), ""] : [kv.slice(0, idx).trim(), kv.slice(idx + 1).trim()];
    })
  );
  if (!parts.t || !parts.v1) return false;
  const expected = crypto.createHmac("sha256", secret).update(`${parts.t}.${rawBody}`).digest("hex");
  const a = Buffer.from(expected, "hex");
  const b = Buffer.from(parts.v1, "hex");
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
