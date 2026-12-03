// bkit:managed webhook-engine@0.1.0
import { createHmac, timingSafeEqual } from 'node:crypto';

/**
 * Signature verification for inbound webhooks.
 *
 * Deliberately framework-free: it takes raw bytes and a header string, so the
 * same logic is used by the HTTP layer, by the replay tooling, and by tests
 * without standing up an application.
 */

export interface VerifyOptions {
  /**
   * The EXACT bytes received on the wire.
   *
   * Invariant `raw-body-preserved`: this must not be the result of
   * JSON.stringify(req.body). A JSON round-trip re-orders keys and normalises
   * whitespace, producing different bytes than the sender signed, so
   * verification would fail for every legitimate request.
   */
  rawBody: Buffer | string;
  /** Signature header, e.g. `t=1700000000,v1=5257a8...`. */
  header: string;
  secret: string;
  /** Replay window. Defaults to 5 minutes, matching common provider defaults. */
  toleranceSeconds?: number;
  /** Injectable clock, so the replay-window test is deterministic. */
  now?: () => number;
}

export type VerificationFailure =
  | 'missing-header'
  | 'malformed-header'
  | 'missing-secret'
  | 'timestamp-outside-tolerance'
  | 'signature-mismatch';

export type VerificationResult =
  | { valid: true; timestamp: number }
  | { valid: false; reason: VerificationFailure };

const SCHEME = 'v1';

/** Parse `t=<unix>,v1=<hex>[,v1=<hex>]` tolerating whitespace and extra schemes. */
function parseHeader(header: string): { timestamp: number; signatures: string[] } | null {
  let timestamp: number | null = null;
  const signatures: string[] = [];

  for (const part of header.split(',')) {
    const [key, value] = part.split('=').map((s) => s.trim());
    if (!key || !value) continue;
    if (key === 't') {
      const parsed = Number.parseInt(value, 10);
      if (Number.isFinite(parsed)) timestamp = parsed;
    } else if (key === SCHEME) {
      signatures.push(value);
    }
  }

  if (timestamp === null || signatures.length === 0) return null;
  return { timestamp, signatures };
}

/** Compare digests without leaking length or content through timing. */
function constantTimeEquals(a: string, b: string): boolean {
  const bufferA = Buffer.from(a, 'utf8');
  const bufferB = Buffer.from(b, 'utf8');
  // timingSafeEqual throws on length mismatch, which would itself be a timing
  // signal, so compare lengths first and still run the comparison.
  if (bufferA.length !== bufferB.length) {
    timingSafeEqual(bufferA, bufferA);
    return false;
  }
  return timingSafeEqual(bufferA, bufferB);
}

/** Compute the expected signature for a timestamp and body. */
export function computeSignature(
  timestamp: number,
  rawBody: Buffer | string,
  secret: string,
): string {
  const body = Buffer.isBuffer(rawBody) ? rawBody : Buffer.from(rawBody, 'utf8');
  const signedPayload = Buffer.concat([
    Buffer.from(`${timestamp}.`, 'utf8'),
    body,
  ]);
  return createHmac('sha256', secret).update(signedPayload).digest('hex');
}

export function verifySignature(options: VerifyOptions): VerificationResult {
  const {
    rawBody,
    header,
    secret,
    toleranceSeconds = 300,
    now = () => Date.now(),
  } = options;

  if (!secret) return { valid: false, reason: 'missing-secret' };
  if (!header) return { valid: false, reason: 'missing-header' };

  const parsed = parseHeader(header);
  if (!parsed) return { valid: false, reason: 'malformed-header' };

  const expected = computeSignature(parsed.timestamp, rawBody, secret);

  // Invariant `signature-rejected-when-invalid`: check the signature BEFORE the
  // timestamp. Checking the timestamp first would let an attacker use the
  // distinct error responses to probe which part of a forged header was wrong.
  const matches = parsed.signatures.some((candidate) =>
    constantTimeEquals(expected, candidate),
  );
  if (!matches) return { valid: false, reason: 'signature-mismatch' };

  // Invariant `replay-window-enforced`: a valid signature never expires on its
  // own, so a captured request stays replayable forever without this check.
  const ageSeconds = Math.abs(now() / 1000 - parsed.timestamp);
  if (ageSeconds > toleranceSeconds) {
    return { valid: false, reason: 'timestamp-outside-tolerance' };
  }

  return { valid: true, timestamp: parsed.timestamp };
}
