"""bkit:managed webhook-engine@0.1.0

Signature verification for inbound webhooks.

Mirrors the invariants in the TypeScript implementation exactly. Where the two
differ in style they must not differ in behaviour: the same signed payload must
verify identically under both.
"""

from __future__ import annotations

import hashlib
import hmac
import time
from dataclasses import dataclass
from typing import Callable, Literal

SCHEME = "v1"
DEFAULT_TOLERANCE_SECONDS = 300

VerificationFailure = Literal[
    "missing-header",
    "malformed-header",
    "missing-secret",
    "timestamp-outside-tolerance",
    "signature-mismatch",
]


@dataclass(frozen=True)
class VerificationResult:
    valid: bool
    timestamp: int | None = None
    reason: VerificationFailure | None = None


def _parse_header(header: str) -> tuple[int, list[str]] | None:
    """Parse `t=<unix>,v1=<hex>[,v1=<hex>]`, tolerating whitespace."""
    timestamp: int | None = None
    signatures: list[str] = []

    for part in header.split(","):
        key, _, value = part.partition("=")
        key, value = key.strip(), value.strip()
        if not key or not value:
            continue
        if key == "t":
            try:
                timestamp = int(value)
            except ValueError:
                continue
        elif key == SCHEME:
            signatures.append(value)

    if timestamp is None or not signatures:
        return None
    return timestamp, signatures


def compute_signature(timestamp: int, raw_body: bytes, secret: str) -> str:
    """Expected signature for a timestamp and body."""
    signed_payload = f"{timestamp}.".encode("utf-8") + raw_body
    return hmac.new(
        secret.encode("utf-8"), signed_payload, hashlib.sha256
    ).hexdigest()


def verify_signature(
    *,
    raw_body: bytes,
    header: str,
    secret: str,
    tolerance_seconds: int = DEFAULT_TOLERANCE_SECONDS,
    now: Callable[[], float] = time.time,
) -> VerificationResult:
    """Verify an inbound webhook signature.

    `raw_body` must be the EXACT bytes received. Invariant `raw-body-preserved`:
    in FastAPI that means `await request.body()`, never a re-encoded dict from
    the parsed model — JSON re-encoding changes key order and whitespace, so the
    bytes no longer match what the sender signed.
    """
    if not secret:
        return VerificationResult(valid=False, reason="missing-secret")
    if not header:
        return VerificationResult(valid=False, reason="missing-header")

    parsed = _parse_header(header)
    if parsed is None:
        return VerificationResult(valid=False, reason="malformed-header")

    timestamp, signatures = parsed
    expected = compute_signature(timestamp, raw_body, secret)

    # Invariant `signature-rejected-when-invalid`: compare_digest is
    # constant-time. A plain `==` on the digest leaks timing information that
    # can be used to forge a signature byte by byte.
    #
    # Checked before the timestamp so distinct error responses cannot be used
    # to probe which half of a forged header was wrong.
    if not any(hmac.compare_digest(expected, candidate) for candidate in signatures):
        return VerificationResult(valid=False, reason="signature-mismatch")

    # Invariant `replay-window-enforced`: a signature never expires by itself,
    # so without this a captured request stays replayable forever.
    if abs(now() - timestamp) > tolerance_seconds:
        return VerificationResult(valid=False, reason="timestamp-outside-tolerance")

    return VerificationResult(valid=True, timestamp=timestamp)
