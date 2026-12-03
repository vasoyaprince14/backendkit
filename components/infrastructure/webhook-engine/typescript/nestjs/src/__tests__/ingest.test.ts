// bkit:managed webhook-engine@0.1.0
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { WebhookIngest } from '../ingest';
import { computeSignature } from '../signature';
import { FakeWebhookRepository } from './fake-repository';
import type { IncomingEvent } from '../types';

const SECRET = 'whsec_test_secret';
const NOW_SECONDS = 1_767_225_600;
const now = () => NOW_SECONDS * 1000;

function body(eventId: string, occurredAt = NOW_SECONDS): string {
  return JSON.stringify({
    id: eventId,
    type: 'customer.subscription.updated',
    created: occurredAt,
    data: { object: { id: 'sub_123' } },
  });
}

function sign(raw: string): string {
  return `t=${NOW_SECONDS},v1=${computeSignature(NOW_SECONDS, raw, SECRET)}`;
}

function parse(raw: Buffer): IncomingEvent {
  const json = JSON.parse(raw.toString('utf8')) as {
    id: string;
    type: string;
    created: number;
    data: { object: { id: string } };
  };
  return {
    source: 'stripe',
    eventId: json.id,
    eventType: json.type,
    resourceId: json.data.object.id,
    occurredAt: new Date(json.created * 1000),
    payload: json,
  };
}

function deliver(ingest: WebhookIngest, raw: string) {
  return ingest.ingest({
    rawBody: Buffer.from(raw, 'utf8'),
    signatureHeader: sign(raw),
    parse,
  });
}

describe('webhook ingest', () => {
  test('accepts and records a valid event', async () => {
    const repository = new FakeWebhookRepository();
    const ingest = new WebhookIngest({ repository, secret: SECRET, now });

    const outcome = await deliver(ingest, body('evt_1'));

    assert.equal(outcome.status, 'accepted');
    assert.equal(repository.all().length, 1);
  });

  // invariant: duplicate-delivery-ignored
  test('records a duplicate event id only once', async () => {
    const repository = new FakeWebhookRepository();
    const ingest = new WebhookIngest({ repository, secret: SECRET, now });
    const raw = body('evt_duplicate');

    const first = await deliver(ingest, raw);
    const second = await deliver(ingest, raw);
    const third = await deliver(ingest, raw);

    assert.equal(first.status, 'accepted');
    assert.equal(second.status, 'duplicate');
    assert.equal(third.status, 'duplicate');
    assert.equal(
      repository.all().length,
      1,
      'at-least-once delivery must not create duplicate rows',
    );
  });

  // invariant: concurrent-duplicate-safe
  test('concurrent deliveries of one event are recorded once', async () => {
    const repository = new FakeWebhookRepository();
    // Force the two callers to interleave at the repository's await point.
    // A check-then-insert in the engine would let both through here.
    repository.insertDelay = 10;

    const ingest = new WebhookIngest({ repository, secret: SECRET, now });
    const raw = body('evt_concurrent');

    const outcomes = await Promise.all([
      deliver(ingest, raw),
      deliver(ingest, raw),
      deliver(ingest, raw),
      deliver(ingest, raw),
    ]);

    const accepted = outcomes.filter((o) => o.status === 'accepted');
    const duplicates = outcomes.filter((o) => o.status === 'duplicate');

    assert.equal(accepted.length, 1, 'exactly one delivery may be accepted');
    assert.equal(duplicates.length, 3);
    assert.equal(repository.all().length, 1);
  });

  // invariant: acknowledged-before-processing
  test('acknowledges before the handler is invoked', async () => {
    const repository = new FakeWebhookRepository();
    const ingest = new WebhookIngest({ repository, secret: SECRET, now });

    const outcome = await deliver(ingest, body('evt_ack'));

    assert.equal(outcome.status, 'accepted');

    // The ingest path has no handler wiring at all — that is the guarantee.
    // The recorded event is still pending, so acknowledgement provably happened
    // before any processing could occur.
    const [stored] = repository.all();
    assert.equal(stored?.status, 'pending');
    assert.equal(stored?.processedAt, null);
    assert.equal(stored?.attempts, 0);
  });

  test('rejects an invalid signature without recording anything', async () => {
    const repository = new FakeWebhookRepository();
    const ingest = new WebhookIngest({ repository, secret: SECRET, now });

    const outcome = await ingest.ingest({
      rawBody: Buffer.from(body('evt_forged'), 'utf8'),
      signatureHeader: `t=${NOW_SECONDS},v1=deadbeef`,
      parse,
    });

    assert.equal(outcome.status, 'rejected');
    assert.equal(
      repository.all().length,
      0,
      'unverified requests must never reach the event store',
    );
  });

  test('rejects an unparseable payload without recording anything', async () => {
    const repository = new FakeWebhookRepository();
    const ingest = new WebhookIngest({ repository, secret: SECRET, now });
    const raw = 'not json at all';

    const outcome = await ingest.ingest({
      rawBody: Buffer.from(raw, 'utf8'),
      signatureHeader: sign(raw),
      parse,
    });

    assert.equal(outcome.status, 'rejected');
    assert.equal(repository.all().length, 0);
  });

  test('treats distinct event ids as distinct events', async () => {
    const repository = new FakeWebhookRepository();
    const ingest = new WebhookIngest({ repository, secret: SECRET, now });

    await deliver(ingest, body('evt_a'));
    await deliver(ingest, body('evt_b'));

    assert.equal(repository.all().length, 2);
  });
});
