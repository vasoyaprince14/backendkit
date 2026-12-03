// bkit:managed webhook-engine@0.1.0

/**
 * Retry scheduling.
 *
 * Invariant `transient-failure-retried` depends on this being *jittered*.
 * Fixed or purely exponential delays cause every worker that failed during the
 * same incident to retry at the same instant, re-flattening the dependency
 * that was just recovering.
 */

export interface BackoffOptions {
  /** Delay before the first retry. */
  baseDelayMs?: number;
  /** Ceiling, so attempt 20 does not schedule a retry three weeks out. */
  maxDelayMs?: number;
  /** Multiplier per attempt. */
  factor?: number;
  /** Injectable for deterministic tests. Returns [0, 1). */
  random?: () => number;
}

export const DEFAULT_BACKOFF: Required<Omit<BackoffOptions, 'random'>> = {
  baseDelayMs: 1_000,
  maxDelayMs: 6 * 60 * 60 * 1_000, // 6 hours
  factor: 2,
};

/**
 * Full-jitter exponential backoff: delay = random(0, min(cap, base * factor^n)).
 *
 * Full jitter rather than equal jitter because retry storms, not latency, are
 * the failure mode that matters here — spreading attempts as widely as possible
 * is worth the occasional early retry.
 */
export function nextRetryDelayMs(attempt: number, options: BackoffOptions = {}): number {
  const { baseDelayMs, maxDelayMs, factor } = { ...DEFAULT_BACKOFF, ...options };
  const random = options.random ?? Math.random;

  const safeAttempt = Math.max(0, attempt);
  const exponential = baseDelayMs * Math.pow(factor, safeAttempt);
  const capped = Math.min(maxDelayMs, Number.isFinite(exponential) ? exponential : maxDelayMs);

  return Math.floor(random() * capped);
}

/**
 * There is deliberately no `nextAttemptAt()` helper returning a Date.
 *
 * Computing an absolute retry deadline in the application and storing it is a
 * clock-skew bug waiting to happen: the deadline is then compared against the
 * database's clock, and any drift between the two shifts every retry. The
 * engine passes a DELAY to the store, which converts it with its own clock.
 * See `WebhookRepository.markFailed` and the `scheduling-immune-to-clock-skew`
 * invariant.
 */

/**
 * Whether an event has exhausted its attempts.
 *
 * Invariant `poison-event-dead-lettered`: this bound is what stops one
 * permanently-broken event from occupying the worker pool indefinitely.
 */
export function shouldDeadLetter(attempts: number, maxAttempts: number): boolean {
  return attempts >= maxAttempts;
}
