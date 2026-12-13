import { createHmac, timingSafeEqual } from 'node:crypto';

/**
 * The fake provider signs each webhook body with HMAC-SHA512, hex-encoded,
 * in the `x-signature` header (the same shape Paystack uses).
 */
export function sign(rawBody: string, secret: string): string {
  return createHmac('sha512', secret).update(rawBody).digest('hex');
}

/** Constant-time comparison, so an attacker can't guess the signature byte by byte. */
export function verifySignature(rawBody: string, signature: string | undefined, secret: string): boolean {
  if (!signature) return false;
  const expected = Buffer.from(sign(rawBody, secret), 'hex');
  const given = Buffer.from(signature, 'hex');
  return expected.length === given.length && timingSafeEqual(expected, given);
}
