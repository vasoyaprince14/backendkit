"""bkit:managed webhook-engine@0.1.0"""

from __future__ import annotations

import asyncio
import json
from datetime import datetime, timezone

from ..engine import WebhookIngest
from ..signature import compute_signature
from ..types import IncomingEvent

from .fake_repository import FakeWebhookRepository

SECRET = "whsec_test_secret"
NOW_SECONDS = 1_767_225_600


def now() -> float:
    return float(NOW_SECONDS)


def body(event_id: str) -> bytes:
    return json.dumps(
        {
            "id": event_id,
            "type": "customer.subscription.updated",
            "created": NOW_SECONDS,
            "data": {"object": {"id": "sub_123"}},
        }
    ).encode("utf-8")


def sign(raw: bytes) -> str:
    return f"t={NOW_SECONDS},v1={compute_signature(NOW_SECONDS, raw, SECRET)}"


def parse(raw: bytes) -> IncomingEvent:
    parsed = json.loads(raw.decode("utf-8"))
    return IncomingEvent(
        source="stripe",
        event_id=parsed["id"],
        event_type=parsed["type"],
        resource_id=parsed["data"]["object"]["id"],
        occurred_at=datetime.fromtimestamp(parsed["created"], tz=timezone.utc),
        payload=parsed,
    )


async def deliver(ingest: WebhookIngest, raw: bytes):
    return await ingest.ingest(raw_body=raw, signature_header=sign(raw), parse=parse)


def test_accepts_and_records_valid_event():
    repository = FakeWebhookRepository()
    ingest = WebhookIngest(repository=repository, secret=SECRET, now=now)

    outcome = asyncio.run(deliver(ingest, body("evt_1")))

    assert outcome.status == "accepted"
    assert len(repository.all()) == 1


# invariant: duplicate-delivery-ignored
def test_duplicate_event_id_recorded_once():
    repository = FakeWebhookRepository()
    ingest = WebhookIngest(repository=repository, secret=SECRET, now=now)
    raw = body("evt_duplicate")

    async def scenario():
        return [
            await deliver(ingest, raw),
            await deliver(ingest, raw),
            await deliver(ingest, raw),
        ]

    first, second, third = asyncio.run(scenario())

    assert first.status == "accepted"
    assert second.status == "duplicate"
    assert third.status == "duplicate"
    assert len(repository.all()) == 1, "at-least-once delivery must not duplicate rows"


# invariant: concurrent-duplicate-safe
def test_concurrent_deliveries_recorded_once():
    repository = FakeWebhookRepository()
    # Force the callers to interleave at the repository's await point. A
    # check-then-insert in the engine would let several through here.
    repository.insert_delay = 0.01

    ingest = WebhookIngest(repository=repository, secret=SECRET, now=now)
    raw = body("evt_concurrent")

    async def scenario():
        return await asyncio.gather(*(deliver(ingest, raw) for _ in range(4)))

    outcomes = asyncio.run(scenario())

    accepted = [o for o in outcomes if o.status == "accepted"]
    duplicates = [o for o in outcomes if o.status == "duplicate"]

    assert len(accepted) == 1, "exactly one delivery may be accepted"
    assert len(duplicates) == 3
    assert len(repository.all()) == 1


# invariant: acknowledged-before-processing
def test_acknowledges_before_handler_runs():
    repository = FakeWebhookRepository()
    ingest = WebhookIngest(repository=repository, secret=SECRET, now=now)

    outcome = asyncio.run(deliver(ingest, body("evt_ack")))

    assert outcome.status == "accepted"

    # The ingest path has no handler wiring at all — that is the guarantee.
    # The recorded event is still pending, so acknowledgement provably happened
    # before any processing could occur.
    stored = repository.all()[0]
    assert stored.status == "pending"
    assert stored.processed_at is None
    assert stored.attempts == 0


def test_rejects_invalid_signature_without_recording():
    repository = FakeWebhookRepository()
    ingest = WebhookIngest(repository=repository, secret=SECRET, now=now)

    outcome = asyncio.run(
        ingest.ingest(
            raw_body=body("evt_forged"),
            signature_header=f"t={NOW_SECONDS},v1=deadbeef",
            parse=parse,
        )
    )

    assert outcome.status == "rejected"
    assert len(repository.all()) == 0, "unverified requests must never be stored"


def test_rejects_unparseable_payload_without_recording():
    repository = FakeWebhookRepository()
    ingest = WebhookIngest(repository=repository, secret=SECRET, now=now)
    raw = b"not json at all"

    outcome = asyncio.run(
        ingest.ingest(raw_body=raw, signature_header=sign(raw), parse=parse)
    )

    assert outcome.status == "rejected"
    assert len(repository.all()) == 0


def test_distinct_event_ids_are_distinct_events():
    repository = FakeWebhookRepository()
    ingest = WebhookIngest(repository=repository, secret=SECRET, now=now)

    async def scenario():
        await deliver(ingest, body("evt_a"))
        await deliver(ingest, body("evt_b"))

    asyncio.run(scenario())
    assert len(repository.all()) == 2
