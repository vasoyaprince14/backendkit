// bkit:managed webhook-engine@0.1.0

/**
 * Configuration, read once at startup.
 *
 * Fails fast on a missing secret rather than starting and rejecting every
 * inbound webhook at runtime — a misconfigured secret is otherwise invisible
 * until a provider reports delivery failures hours later.
 */

export interface WebhookConfig {
  signingSecret: string;
  toleranceSeconds: number;
  maxAttempts: number;
  batchSize: number;
  /** How often the dispatcher polls for due events. */
  pollIntervalMs: number;
}

function readInt(name: string, fallback: number): number {
  const raw = process.env[name];
  if (!raw) return fallback;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    throw new Error(`${name} must be a positive integer, got "${raw}"`);
  }
  return parsed;
}

export function loadWebhookConfig(env = process.env): WebhookConfig {
  const signingSecret = env['WEBHOOK_SIGNING_SECRET'];
  if (!signingSecret) {
    throw new Error(
      'WEBHOOK_SIGNING_SECRET is not set. Signature verification cannot run without it, ' +
        'and starting without it would mean accepting unverified webhooks.',
    );
  }

  return {
    signingSecret,
    toleranceSeconds: readInt('WEBHOOK_TOLERANCE_SECONDS', 300),
    maxAttempts: readInt('WEBHOOK_MAX_ATTEMPTS', 8),
    batchSize: readInt('WEBHOOK_BATCH_SIZE', 20),
    pollIntervalMs: readInt('WEBHOOK_POLL_INTERVAL_MS', 5_000),
  };
}
