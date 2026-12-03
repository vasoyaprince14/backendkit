// bkit:managed webhook-engine@0.1.0
import { verifySignature, type VerificationResult } from './signature';
import type { WebhookRepository } from './repository';
import type { IncomingEvent, IngestOutcome } from './types';

/**
 * The ingest path: verify, record, acknowledge. Nothing else.
 *
 * Invariant `acknowledged-before-processing`: handlers are NOT run here. The
 * sender gets its response as soon as the event is durable. Providers time out
 * in a handful of seconds and treat a slow response as a failed delivery, so
 * doing real work on this path causes redelivery storms precisely when the
 * system is already slow.
 */

export interface IngestOptions {
  repository: WebhookRepository;
  secret: string;
  toleranceSeconds?: number;
  now?: () => number;
  /** Structured logging hook. Defaults to silence. */
  onEvent?: (event: { level: 'info' | 'warn'; message: string; data: unknown }) => void;
}

export interface IngestRequest {
  /** Raw bytes exactly as received. See invariant `raw-body-preserved`. */
  rawBody: Buffer;
  signatureHeader: string;
  /** Parses the raw body into a normalised event. Provider-specific. */
  parse: (rawBody: Buffer) => IncomingEvent;
}

function describeFailure(result: Extract<VerificationResult, { valid: false }>): string {
  switch (result.reason) {
    case 'missing-header':
      return 'signature header absent';
    case 'malformed-header':
      return 'signature header could not be parsed';
    case 'missing-secret':
      return 'no signing secret configured';
    case 'timestamp-outside-tolerance':
      return 'timestamp outside the replay window';
    case 'signature-mismatch':
      return 'signature did not match';
  }
}

export class WebhookIngest {
  // Explicit field assignment rather than a TypeScript parameter property, so
  // this file runs under Node's native type stripping. That is what lets the
  // verification tests run with `node --test` and no build step or test runner.
  private readonly options: IngestOptions;

  constructor(options: IngestOptions) {
    this.options = options;
  }

  async ingest(request: IngestRequest): Promise<IngestOutcome> {
    const { repository, secret, toleranceSeconds, now, onEvent } = this.options;

    const verification = verifySignature({
      rawBody: request.rawBody,
      header: request.signatureHeader,
      secret,
      toleranceSeconds,
      now,
    });

    if (!verification.valid) {
      const reason = describeFailure(verification);
      // An unverified request is never written to the event store. Otherwise
      // anyone who can reach the endpoint can fill the table.
      onEvent?.({
        level: 'warn',
        message: 'webhook rejected',
        data: { reason: verification.reason },
      });
      return { status: 'rejected', reason };
    }

    let incoming: IncomingEvent;
    try {
      incoming = request.parse(request.rawBody);
    } catch (error) {
      return {
        status: 'rejected',
        reason: `payload could not be parsed: ${(error as Error).message}`,
      };
    }

    // Invariants `duplicate-delivery-ignored` and `concurrent-duplicate-safe`.
    //
    // A SELECT-then-INSERT here would be a race: two concurrent deliveries of
    // the same event both see "not present" and both insert. The uniqueness
    // decision is pushed into the database, where it is atomic.
    const inserted = await repository.insertIfAbsent(incoming);

    if (inserted === null) {
      onEvent?.({
        level: 'info',
        message: 'duplicate webhook ignored',
        data: { eventId: incoming.eventId, source: incoming.source },
      });
      // Still a 2xx to the sender: a duplicate is normal at-least-once
      // delivery, and returning an error would make the provider retry again.
      return { status: 'duplicate', eventId: incoming.eventId };
    }

    onEvent?.({
      level: 'info',
      message: 'webhook accepted',
      data: { eventId: incoming.eventId, eventType: incoming.eventType },
    });

    return { status: 'accepted', eventId: incoming.eventId };
  }
}
