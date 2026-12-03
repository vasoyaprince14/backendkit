"""bkit:managed webhook-engine@0.1.0"""

from __future__ import annotations

import json

from ..signature import compute_signature, verify_signature

SECRET = "whsec_test_secret"
NOW_SECONDS = 1_767_225_600  # 2026-01-01T00:00:00Z


def now() -> float:
    return float(NOW_SECONDS)


def sign(body: bytes, timestamp: int = NOW_SECONDS) -> str:
    return f"t={timestamp},v1={compute_signature(timestamp, body, SECRET)}"


def test_accepts_correctly_signed_payload():
    body = b'{"id":"evt_1","type":"customer.subscription.updated"}'
    assert verify_signature(
        raw_body=body, header=sign(body), secret=SECRET, now=now
    ).valid


# invariant: raw-body-preserved
def test_verifies_raw_bytes_not_reserialised_json():
    # A body whose key order and whitespace do NOT survive a JSON round-trip.
    raw_body = b'{"b":1,  "a":2}'
    header = sign(raw_body)

    assert verify_signature(
        raw_body=raw_body, header=header, secret=SECRET, now=now
    ).valid, "raw bytes must verify"

    # What a handler receives after parsing, re-encoded. This is the exact
    # mistake that makes signature checks fail for every real request.
    re_encoded = json.dumps(json.loads(raw_body)).encode("utf-8")
    assert re_encoded != raw_body, "test is meaningless if these match"

    result = verify_signature(
        raw_body=re_encoded, header=header, secret=SECRET, now=now
    )
    assert not result.valid
    assert result.reason == "signature-mismatch"


# invariant: signature-rejected-when-invalid
def test_rejects_tampered_payload():
    original = b'{"id":"evt_1","amount":100}'
    header = sign(original)
    tampered = b'{"id":"evt_1","amount":999999}'

    result = verify_signature(
        raw_body=tampered, header=header, secret=SECRET, now=now
    )
    assert not result.valid
    assert result.reason == "signature-mismatch"


def test_rejects_signature_from_different_secret():
    body = b'{"id":"evt_1"}'
    header = f"t={NOW_SECONDS},v1={compute_signature(NOW_SECONDS, body, 'wrong')}"

    result = verify_signature(raw_body=body, header=header, secret=SECRET, now=now)
    assert not result.valid
    assert result.reason == "signature-mismatch"


# invariant: replay-window-enforced
def test_rejects_stale_timestamp():
    body = b'{"id":"evt_1"}'
    # Correctly signed, but captured six minutes ago and replayed now.
    header = sign(body, NOW_SECONDS - 360)

    result = verify_signature(
        raw_body=body, header=header, secret=SECRET, tolerance_seconds=300, now=now
    )
    assert not result.valid, "a valid signature must still expire"
    assert result.reason == "timestamp-outside-tolerance"


def test_accepts_timestamp_inside_window():
    body = b'{"id":"evt_1"}'
    header = sign(body, NOW_SECONDS - 120)

    assert verify_signature(
        raw_body=body, header=header, secret=SECRET, tolerance_seconds=300, now=now
    ).valid


def test_rejects_far_future_timestamp():
    # Clock skew is bounded in both directions, or a future-dated signature
    # stays valid for as long as it is ahead.
    body = b'{"id":"evt_1"}'
    header = sign(body, NOW_SECONDS + 3600)

    result = verify_signature(
        raw_body=body, header=header, secret=SECRET, tolerance_seconds=300, now=now
    )
    assert not result.valid
    assert result.reason == "timestamp-outside-tolerance"


def test_rejects_missing_or_malformed_header():
    body = b'{"id":"evt_1"}'

    assert not verify_signature(
        raw_body=body, header="", secret=SECRET, now=now
    ).valid
    assert not verify_signature(
        raw_body=body, header="garbage", secret=SECRET, now=now
    ).valid
    assert not verify_signature(
        raw_body=body, header="t=abc,v1=", secret=SECRET, now=now
    ).valid


def test_accepts_multiple_signatures_during_rotation():
    # Providers send several v1 entries while a secret rotates; only one needs
    # to match, or every webhook fails during the rotation window.
    body = b'{"id":"evt_1"}'
    valid = compute_signature(NOW_SECONDS, body, SECRET)
    header = f"t={NOW_SECONDS},v1={'0' * 64},v1={valid}"

    assert verify_signature(
        raw_body=body, header=header, secret=SECRET, now=now
    ).valid


def test_cross_language_parity_with_typescript():
    """The TypeScript and Python implementations must agree byte for byte.

    This vector is asserted identically in the TS suite. If the two ever
    diverge, a project migrating between implementations would silently reject
    every webhook.
    """
    body = b'{"id":"evt_parity","type":"test"}'

    # Pinned vector. The identical constant is asserted in the TypeScript suite
    # (signature.test.ts > matches the pinned cross-language vector). If either
    # implementation changes how it builds the signed payload, one of the two
    # suites fails rather than the divergence shipping silently.
    expected = "4b5e07578b21881aee7d5de4807748c0afef462e1a5f350c58537dd7e01bfa88"

    assert compute_signature(NOW_SECONDS, body, SECRET) == expected
    assert verify_signature(
        raw_body=body, header=f"t={NOW_SECONDS},v1={expected}", secret=SECRET, now=now
    ).valid


def test_handles_utf8_body():
    body = '{"name":"José","emoji":"🚀"}'.encode("utf-8")
    assert verify_signature(
        raw_body=body, header=sign(body), secret=SECRET, now=now
    ).valid
