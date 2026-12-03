// bkit:managed webhook-engine@0.1.0
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { computeSignature, verifySignature } from '../signature';

const SECRET = 'whsec_test_secret';
const NOW_SECONDS = 1_767_225_600; // 2026-01-01T00:00:00Z
const now = () => NOW_SECONDS * 1000;

function sign(body: string | Buffer, timestamp = NOW_SECONDS): string {
  return `t=${timestamp},v1=${computeSignature(timestamp, body, SECRET)}`;
}

describe('signature verification', () => {
  test('accepts a correctly signed payload', () => {
    const body = '{"id":"evt_1","type":"customer.subscription.updated"}';
    const result = verifySignature({ rawBody: body, header: sign(body), secret: SECRET, now });

    assert.equal(result.valid, true);
  });

  // invariant: raw-body-preserved
  test('verifies against raw bytes, not re-serialised JSON', () => {
    // A body whose key order and whitespace do NOT survive a JSON round-trip.
    const rawBody = '{"b":1,  "a":2}';
    const header = sign(rawBody);

    const rawResult = verifySignature({ rawBody, header, secret: SECRET, now });
    assert.equal(rawResult.valid, true, 'raw bytes must verify');

    // What a handler receives after body parsing, re-serialised. This is the
    // exact mistake that makes signature checks fail for every real request.
    const reSerialised = JSON.stringify(JSON.parse(rawBody));
    assert.notEqual(reSerialised, rawBody, 'test is meaningless if these match');

    const parsedResult = verifySignature({
      rawBody: reSerialised,
      header,
      secret: SECRET,
      now,
    });
    assert.equal(parsedResult.valid, false);
    assert.equal(
      parsedResult.valid === false && parsedResult.reason,
      'signature-mismatch',
      'a re-serialised body must not verify — proving the engine needs the raw bytes',
    );
  });

  // invariant: signature-rejected-when-invalid
  test('rejects a tampered payload', () => {
    const original = '{"id":"evt_1","amount":100}';
    const header = sign(original);
    const tampered = '{"id":"evt_1","amount":999999}';

    const result = verifySignature({ rawBody: tampered, header, secret: SECRET, now });

    assert.equal(result.valid, false);
    assert.equal(result.valid === false && result.reason, 'signature-mismatch');
  });

  test('rejects a signature made with a different secret', () => {
    const body = '{"id":"evt_1"}';
    const header = `t=${NOW_SECONDS},v1=${computeSignature(NOW_SECONDS, body, 'wrong_secret')}`;

    const result = verifySignature({ rawBody: body, header, secret: SECRET, now });

    assert.equal(result.valid, false);
    assert.equal(result.valid === false && result.reason, 'signature-mismatch');
  });

  // invariant: replay-window-enforced
  test('rejects a timestamp outside the tolerance window', () => {
    const body = '{"id":"evt_1"}';
    // Correctly signed, but captured six minutes ago and replayed now.
    const staleTimestamp = NOW_SECONDS - 360;
    const header = sign(body, staleTimestamp);

    const result = verifySignature({
      rawBody: body,
      header,
      secret: SECRET,
      toleranceSeconds: 300,
      now,
    });

    assert.equal(result.valid, false, 'a valid signature must still expire');
    assert.equal(result.valid === false && result.reason, 'timestamp-outside-tolerance');
  });

  test('accepts a timestamp inside the tolerance window', () => {
    const body = '{"id":"evt_1"}';
    const header = sign(body, NOW_SECONDS - 120);

    const result = verifySignature({
      rawBody: body,
      header,
      secret: SECRET,
      toleranceSeconds: 300,
      now,
    });

    assert.equal(result.valid, true);
  });

  test('rejects a future timestamp beyond the tolerance window', () => {
    // Clock skew is bounded in both directions; a far-future timestamp would
    // otherwise create a signature that stays valid for as long as it is ahead.
    const body = '{"id":"evt_1"}';
    const header = sign(body, NOW_SECONDS + 3600);

    const result = verifySignature({
      rawBody: body,
      header,
      secret: SECRET,
      toleranceSeconds: 300,
      now,
    });

    assert.equal(result.valid, false);
    assert.equal(result.valid === false && result.reason, 'timestamp-outside-tolerance');
  });

  test('rejects a missing or malformed header without throwing', () => {
    const body = '{"id":"evt_1"}';

    assert.equal(
      verifySignature({ rawBody: body, header: '', secret: SECRET, now }).valid,
      false,
    );
    assert.equal(
      verifySignature({ rawBody: body, header: 'garbage', secret: SECRET, now }).valid,
      false,
    );
    assert.equal(
      verifySignature({ rawBody: body, header: 't=abc,v1=', secret: SECRET, now }).valid,
      false,
    );
  });

  test('accepts a header carrying several signatures during secret rotation', () => {
    // Providers send multiple v1 entries while a secret is being rotated; only
    // one needs to match, or every webhook fails during the rotation window.
    const body = '{"id":"evt_1"}';
    const valid = computeSignature(NOW_SECONDS, body, SECRET);
    const header = `t=${NOW_SECONDS},v1=0000000000000000000000000000000000000000000000000000000000000000,v1=${valid}`;

    assert.equal(verifySignature({ rawBody: body, header, secret: SECRET, now }).valid, true);
  });

  test('matches the pinned cross-language vector', () => {
    // The identical constant is asserted in the Python suite
    // (test_signature.py::test_cross_language_parity_with_typescript).
    //
    // Both implementations must agree byte for byte: a project migrating from
    // the TypeScript implementation to the Python one — or running both during
    // a migration — would otherwise reject every webhook, and the failure would
    // look like a misconfigured secret rather than a code difference.
    const body = '{"id":"evt_parity","type":"test"}';
    const expected = '4b5e07578b21881aee7d5de4807748c0afef462e1a5f350c58537dd7e01bfa88';

    assert.equal(computeSignature(NOW_SECONDS, body, SECRET), expected);
    assert.equal(
      verifySignature({ rawBody: body, header: `t=${NOW_SECONDS},v1=${expected}`, secret: SECRET, now }).valid,
      true,
    );
  });

  test('handles a UTF-8 body byte-identically', () => {
    // Multi-byte characters are where naive length-based handling breaks.
    const body = Buffer.from('{"name":"José","emoji":"🚀"}', 'utf8');
    const header = sign(body);

    assert.equal(verifySignature({ rawBody: body, header, secret: SECRET, now }).valid, true);
  });
});
