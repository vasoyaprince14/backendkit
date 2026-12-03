"""bkit:managed webhook-engine@0.1.0

Integration tests against a real PostgreSQL instance.

These prove what the in-memory fake explicitly cannot: that the unique index
exists, that the CHECK constraint accepts every status the code writes, that
SKIP LOCKED lets a second worker past a locked row, and that retry deadlines
are computed by the database rather than this process.

Run with:
    docker run -d -e POSTGRES_PASSWORD=pw -p 55432:5432 postgres:17-alpine
    TEST_DATABASE_URL=postgresql://postgres:pw@localhost:55432/postgres \
      pytest app/webhooks/tests/test_postgres_integration.py
"""

from __future__ import annotations

import asyncio
import os
import pathlib
from datetime import datetime, timezone

import pytest

from ..repository import PostgresWebhookRepository
from ..types import IncomingEvent

asyncpg = pytest.importorskip("asyncpg", reason="asyncpg is not installed")

DATABASE_URL = os.environ.get("TEST_DATABASE_URL")

pytestmark = pytest.mark.skipif(
    not DATABASE_URL, reason="TEST_DATABASE_URL is not set"
)

MIGRATION = (
    pathlib.Path(__file__).resolve().parents[2]
    / "migrations"
    / "0001_create_webhook_events.sql"
)


def make_event(**overrides) -> IncomingEvent:
    defaults = dict(
        source="stripe",
        event_id="evt_integration",
        event_type="customer.subscription.updated",
        resource_id="sub_1",
        occurred_at=datetime(2026, 1, 1, 10, 0, tzinfo=timezone.utc),
        payload={"id": "evt_integration", "data": {"object": {"id": "sub_1"}}},
    )
    defaults.update(overrides)
    return IncomingEvent(**defaults)


def run(coroutine):
    """Run an async scenario without requiring pytest-asyncio."""

    async def wrapper():
        pool = await asyncpg.create_pool(DATABASE_URL, min_size=1, max_size=12)
        try:
            if MIGRATION.exists():
                async with pool.acquire() as connection:
                    await connection.execute(MIGRATION.read_text())
            async with pool.acquire() as connection:
                await connection.execute("TRUNCATE webhook_events")
            return await coroutine(pool, PostgresWebhookRepository(pool))
        finally:
            await pool.close()

    return asyncio.run(wrapper())


# invariant: concurrent-duplicate-safe (the real proof)
def test_unique_index_admits_exactly_one_concurrent_insert():
    async def scenario(pool, repository):
        event = make_event(event_id="evt_race")
        # 10 genuinely parallel inserts across separate connections. The
        # arbitration happens inside PostgreSQL, with no shared process state.
        results = await asyncio.gather(
            *(repository.insert_if_absent(event) for _ in range(10))
        )
        inserted = [row for row in results if row is not None]

        assert len(inserted) == 1, "exactly one insert may win"

        async with pool.acquire() as connection:
            count = await connection.fetchval("SELECT count(*) FROM webhook_events")
        assert count == 1

    run(scenario)


def test_same_event_id_from_different_sources_does_not_collide():
    async def scenario(pool, repository):
        # Two providers can legitimately both issue "evt_1". The dedupe key is
        # (source, event_id), not event_id alone.
        a = await repository.insert_if_absent(
            make_event(source="stripe", event_id="evt_1")
        )
        b = await repository.insert_if_absent(
            make_event(source="github", event_id="evt_1")
        )
        assert a is not None and b is not None

    run(scenario)


def test_second_worker_skips_locked_rows():
    async def scenario(pool, repository):
        for index in range(6):
            await repository.insert_if_absent(
                make_event(
                    event_id=f"evt_lock_{index}",
                    occurred_at=datetime(2026, 1, 1, 10, index, tzinfo=timezone.utc),
                )
            )

        # Hold an explicit transaction locking the three oldest rows, rather
        # than racing two queries and hoping they overlap. Deterministic.
        holder = await pool.acquire()
        try:
            transaction = holder.transaction()
            await transaction.start()
            locked = await holder.fetch(
                """
                SELECT id FROM webhook_events
                 WHERE status = 'pending'
                 ORDER BY occurred_at ASC
                 LIMIT 3
                 FOR UPDATE SKIP LOCKED
                """
            )
            assert len(locked) == 3
            locked_ids = {str(row["id"]) for row in locked}

            claimed = await repository.claim_due_events(10)

            assert len(claimed) == 3, "must claim only the unlocked rows"
            for event in claimed:
                assert event.id not in locked_ids

            await transaction.rollback()
        finally:
            await pool.release(holder)

    run(scenario)


def test_claiming_flips_status_so_it_is_not_reclaimed():
    async def scenario(pool, repository):
        await repository.insert_if_absent(make_event(event_id="evt_claim_once"))
        first = await repository.claim_due_events(10)
        second = await repository.claim_due_events(10)
        assert len(first) == 1
        assert len(second) == 0

    run(scenario)


# invariant: scheduling-immune-to-clock-skew
def test_retry_deadline_is_computed_by_the_database():
    async def scenario(pool, repository):
        # The caller supplies a DELAY and never a timestamp, so no application
        # clock is involved in the deadline at all.
        event = await repository.insert_if_absent(make_event(event_id="evt_skew"))
        await repository.mark_failed(event.id, "transient", 1, 90_000)

        async with pool.acquire() as connection:
            drift = await connection.fetchval(
                """
                SELECT extract(epoch from (next_attempt_at - now()))
                  FROM webhook_events WHERE event_id = 'evt_skew'
                """
            )

        # ~90s from the DATABASE's now(), whatever this process thinks the time
        # is. Generous bounds: asserting the clock source, not precision.
        assert 85 < float(drift) < 95, f"expected ~90s, got {drift}s"

    run(scenario)


def test_future_scheduled_event_is_not_claimed_yet():
    async def scenario(pool, repository):
        event = await repository.insert_if_absent(make_event(event_id="evt_future"))
        await repository.mark_failed(event.id, "transient", 1, 60 * 60 * 1000)

        assert len(await repository.claim_due_events(10)) == 0

        # Move the deadline into the past rather than waiting an hour.
        async with pool.acquire() as connection:
            await connection.execute(
                """UPDATE webhook_events SET next_attempt_at = now() - interval '1 minute'
                    WHERE event_id = 'evt_future'"""
            )
        assert len(await repository.claim_due_events(10)) == 1

    run(scenario)


def test_check_constraint_accepts_every_status_the_code_writes():
    async def scenario(pool, repository):
        # A status the code writes that the CHECK constraint rejects produces a
        # runtime error no unit test would ever see.
        transitions = [
            ("evt_s1", lambda r, i: r.mark_processed(i, datetime.now(tz=timezone.utc))),
            ("evt_s2", lambda r, i: r.mark_failed(i, "e", 1, 1000)),
            ("evt_s3", lambda r, i: r.mark_dead_lettered(i, "e", 8)),
            ("evt_s4", lambda r, i: r.mark_superseded(i, "older")),
        ]
        for event_id, transition in transitions:
            row = await repository.insert_if_absent(make_event(event_id=event_id))
            await transition(repository, row.id)

        async with pool.acquire() as connection:
            rows = await connection.fetch(
                "SELECT DISTINCT status FROM webhook_events ORDER BY status"
            )
        assert [row["status"] for row in rows] == [
            "dead_lettered",
            "failed",
            "processed",
            "superseded",
        ]

    run(scenario)


def test_jsonb_payload_round_trips_as_an_object():
    async def scenario(pool, repository):
        # We insert via json.dumps into a jsonb column. If the driver or the
        # cast double-encodes, handlers receive a string and every property
        # access silently yields None.
        payload = {
            "id": "evt_json",
            "nested": {"amount": 1050, "currency": "inr", "items": [1, 2, 3]},
            "unicode": "José 🚀",
        }
        await repository.insert_if_absent(
            make_event(event_id="evt_json", payload=payload)
        )
        stored = await repository.find_by_event_id("stripe", "evt_json")

        assert isinstance(stored.payload, dict)
        assert stored.payload == payload

    run(scenario)


def test_timestamps_round_trip_without_losing_the_instant():
    async def scenario(pool, repository):
        # timestamptz vs timestamp is a classic silent corruption: the wrong
        # column type shifts every occurred_at by the server's offset, quietly
        # breaking out-of-order detection.
        occurred_at = datetime(2026, 3, 15, 7, 42, 13, tzinfo=timezone.utc)
        await repository.insert_if_absent(
            make_event(event_id="evt_time", occurred_at=occurred_at)
        )
        stored = await repository.find_by_event_id("stripe", "evt_time")
        assert stored.occurred_at == occurred_at

    run(scenario)


def test_latest_processed_occurred_at_is_scoped_per_resource():
    async def scenario(pool, repository):
        older = await repository.insert_if_absent(
            make_event(
                event_id="evt_ord_1",
                resource_id="sub_order",
                occurred_at=datetime(2026, 1, 1, 10, 0, tzinfo=timezone.utc),
            )
        )
        # A different resource, far in the future, must not leak in.
        other = await repository.insert_if_absent(
            make_event(
                event_id="evt_ord_3",
                resource_id="sub_other",
                occurred_at=datetime(2026, 6, 1, tzinfo=timezone.utc),
            )
        )
        await repository.mark_processed(older.id, datetime.now(tz=timezone.utc))
        await repository.mark_processed(other.id, datetime.now(tz=timezone.utc))

        latest = await repository.latest_processed_occurred_at("stripe", "sub_order")
        assert latest == datetime(2026, 1, 1, 10, 0, tzinfo=timezone.utc)
        assert (
            await repository.latest_processed_occurred_at("stripe", "sub_never")
        ) is None

    run(scenario)


def test_long_error_is_truncated_rather_than_rejected():
    async def scenario(pool, repository):
        # A driver stack trace can exceed any column budget. Losing the tail is
        # fine; failing the UPDATE would lose the retry scheduling.
        row = await repository.insert_if_absent(make_event(event_id="evt_long"))
        await repository.mark_failed(row.id, "x" * 10_000, 1, 1000)

        stored = await repository.find_by_event_id("stripe", "evt_long")
        assert len(stored.last_error) == 2000

    run(scenario)


def test_cross_language_schema_parity():
    """Both implementations must agree on the schema they expect.

    The TypeScript and Python repositories read and write the same table. If
    one adds a column the other does not know about, a project running both
    during a migration breaks in a way neither test suite would otherwise see.
    """

    async def scenario(pool, repository):
        async with pool.acquire() as connection:
            rows = await connection.fetch(
                """
                SELECT column_name FROM information_schema.columns
                 WHERE table_name = 'webhook_events'
                 ORDER BY column_name
                """
            )
        actual = [row["column_name"] for row in rows]
        # Identical list asserted in the TypeScript integration suite.
        assert actual == [
            "attempts",
            "event_id",
            "event_type",
            "id",
            "last_error",
            "next_attempt_at",
            "occurred_at",
            "payload",
            "processed_at",
            "received_at",
            "resource_id",
            "source",
            "status",
        ]

    run(scenario)
