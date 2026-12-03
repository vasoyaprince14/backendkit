// bkit:managed webhook-engine@0.1.0
import {
  Controller,
  Headers,
  HttpCode,
  Post,
  Req,
  Inject,
  BadRequestException,
} from '@nestjs/common';
import type { Request } from 'express';
import { WebhookIngest } from './ingest';
import type { IncomingEvent } from './types';

/** Express augmented by the raw-body middleware. See README step 2. */
interface RawBodyRequest extends Request {
  rawBody?: Buffer;
}

/**
 * Normalise a provider payload into the engine's shape.
 *
 * Shown for a Stripe-shaped event. Adapt `resourceId` to whatever your
 * ordering unit is — it is the key out-of-order protection is scoped to, so
 * getting it wrong silently disables that invariant.
 */
function parseStripeEvent(rawBody: Buffer): IncomingEvent {
  const parsed = JSON.parse(rawBody.toString('utf8')) as {
    id?: string;
    type?: string;
    created?: number;
    data?: { object?: { id?: string } };
  };

  if (!parsed.id || !parsed.type) {
    throw new Error('payload is missing id or type');
  }

  return {
    source: 'stripe',
    eventId: parsed.id,
    eventType: parsed.type,
    resourceId: parsed.data?.object?.id ?? null,
    // The sender's clock, not ours. Receive order is exactly what we cannot trust.
    occurredAt: new Date((parsed.created ?? Math.floor(Date.now() / 1000)) * 1000),
    payload: parsed,
  };
}

@Controller('webhooks')
export class WebhookController {
  private readonly ingest: WebhookIngest;

  constructor(@Inject(WebhookIngest) ingest: WebhookIngest) {
    this.ingest = ingest;
  }

  @Post('stripe')
  // 202, not 200: we have accepted the event for processing, we have not
  // processed it. Invariant `acknowledged-before-processing`.
  @HttpCode(202)
  async receiveStripe(
    @Req() request: RawBodyRequest,
    @Headers('stripe-signature') signature: string,
  ) {
    // Invariant `raw-body-preserved`. If this is undefined the raw-body
    // middleware is not wired up, and every signature check would fail against
    // a re-serialised body. Fail loudly rather than silently rejecting traffic.
    if (!request.rawBody) {
      throw new Error(
        'Raw request body is unavailable. Enable raw body capture before the JSON ' +
          'parser — see src/webhooks/README.md step 2. Signature verification cannot ' +
          'be performed against a parsed body.',
      );
    }

    const outcome = await this.ingest.ingest({
      rawBody: request.rawBody,
      signatureHeader: signature ?? '',
      parse: parseStripeEvent,
    });

    if (outcome.status === 'rejected') {
      // 400, never 500: a rejected signature is the sender's problem, and a 5xx
      // would make the provider retry a request that can never succeed.
      throw new BadRequestException(outcome.reason);
    }

    // A duplicate is also a success. Returning an error would prompt the
    // provider to redeliver an event we already hold.
    return { received: true, status: outcome.status, eventId: outcome.eventId };
  }
}
