"""bkit:managed webhook-engine@0.1.0

Storage contract plus the asyncpg implementation.

The two correctness-critical statements are `insert_if_absent` and
`claim_due_events`. Read their comments before editing them.
"""

from __future__ import annotations

import json
from datetime import datetime
from typing import Any, Protocol

from .types import IncomingEvent, WebhookEvent


class WebhookRepository(Protocol):
    async def insert_if_absent(self, event: IncomingEvent) -> WebhookEvent | None: ...
    async def claim_due_events(self, limit: int) -> list[WebhookEvent]: ...
    async def latest_processed_occurred_at(
        self, source: str, resource_id: str
    ) -> datetime | None: ...
    async def mark_processed(self, event_id: str, processed_at: datetime) -> None: ...
    async def mark_failed(
        self, event_id: str, error: str, attempts: int, retry_delay_ms: float
    ) -> None:
        """Schedule a retry `retry_delay_ms` from now.

        Takes a DELAY, not a deadline. The store converts it with its own
        clock. Invariant `scheduling-immune-to-clock-skew`: an absolute
        timestamp computed by the application is compared against the
        database's clock, so any drift between the two shifts every retry.
        A database even 30ms ahead makes freshly-written events briefly
        unclaimable; a server minutes behind stalls the queue. The symptom is
        "webhooks are randomly delayed" with nothing logged anywhere.
        """
        ...
    async def mark_dead_lettered(
        self, event_id: str, error: str, attempts: int
    ) -> None: ...
    async def mark_superseded(self, event_id: str, reason: str) -> None: ...
    async def find_by_event_id(
        self, source: str, event_id: str
    ) -> WebhookEvent | None: ...
    async def reset_for_replay(self, event_id: str) -> WebhookEvent | None: ...


COLUMNS = """
  id, source, event_id, event_type, resource_id, occurred_at, payload,
  status, attempts, next_attempt_at, last_error, received_at, processed_at
"""


def _to_event(row: Any) -> WebhookEvent:
    payload = row["payload"]
    return WebhookEvent(
        id=str(row["id"]),
        source=row["source"],
        event_id=row["event_id"],
        event_type=row["event_type"],
        resource_id=row["resource_id"],
        occurred_at=row["occurred_at"],
        payload=json.loads(payload) if isinstance(payload, str) else payload,
        status=row["status"],
        attempts=row["attempts"],
        next_attempt_at=row["next_attempt_at"],
        last_error=row["last_error"],
        received_at=row["received_at"],
        processed_at=row["processed_at"],
    )


class PostgresWebhookRepository:
    """asyncpg-backed event store."""

    def __init__(self, pool: Any) -> None:
        self._pool = pool

    async def insert_if_absent(self, event: IncomingEvent) -> WebhookEvent | None:
        """Invariant `concurrent-duplicate-safe`.

        ON CONFLICT DO NOTHING against the unique index on (source, event_id)
        makes this one atomic statement. Two concurrent deliveries both run it;
        exactly one gets a row back. A SELECT-then-INSERT would let both through.
        """
        async with self._pool.acquire() as connection:
            row = await connection.fetchrow(
                f"""
                INSERT INTO webhook_events
                  (source, event_id, event_type, resource_id, occurred_at, payload,
                   status, next_attempt_at)
                VALUES ($1, $2, $3, $4, $5, $6, 'pending', now())
                ON CONFLICT (source, event_id) DO NOTHING
                RETURNING {COLUMNS}
                """,
                event.source,
                event.event_id,
                event.event_type,
                event.resource_id,
                event.occurred_at,
                json.dumps(event.payload),
            )
        return _to_event(row) if row else None

    async def claim_due_events(self, limit: int) -> list[WebhookEvent]:
        """FOR UPDATE SKIP LOCKED is what makes multiple workers safe: a worker
        steps over rows another has claimed rather than blocking behind them.
        Without SKIP LOCKED every worker serialises on the oldest pending row.

        Takes no timestamp: due-ness is evaluated against the database clock.
        """
        async with self._pool.acquire() as connection:
            rows = await connection.fetch(
                f"""
                UPDATE webhook_events
                   SET status = 'processing'
                 WHERE id IN (
                   SELECT id FROM webhook_events
                    WHERE status IN ('pending', 'failed')
                      -- now(), not a client timestamp. Every deadline here was
                      -- written by this database, so it decides what is due.
                      AND (next_attempt_at IS NULL OR next_attempt_at <= now())
                    ORDER BY occurred_at ASC
                    LIMIT $1
                    FOR UPDATE SKIP LOCKED
                 )
                 RETURNING {COLUMNS}
                """,
                limit,
            )
        return [_to_event(row) for row in rows]

    async def latest_processed_occurred_at(
        self, source: str, resource_id: str
    ) -> datetime | None:
        async with self._pool.acquire() as connection:
            return await connection.fetchval(
                """
                SELECT max(occurred_at) FROM webhook_events
                 WHERE source = $1 AND resource_id = $2 AND status = 'processed'
                """,
                source,
                resource_id,
            )

    async def mark_processed(self, event_id: str, processed_at: datetime) -> None:
        async with self._pool.acquire() as connection:
            await connection.execute(
                """
                UPDATE webhook_events
                   SET status = 'processed', processed_at = $2,
                       next_attempt_at = NULL, last_error = NULL
                 WHERE id = $1
                """,
                event_id,
                processed_at,
            )

    async def mark_failed(
        self, event_id: str, error: str, attempts: int, retry_delay_ms: float
    ) -> None:
        async with self._pool.acquire() as connection:
            await connection.execute(
                """
                UPDATE webhook_events
                   SET status = 'failed', attempts = $2, last_error = $3,
                       -- Deadline computed HERE, from a delay, so application
                       -- clock drift cannot shift it.
                       next_attempt_at = now() + make_interval(secs => $4)
                 WHERE id = $1
                """,
                event_id,
                attempts,
                error[:2000],
                retry_delay_ms / 1000,
            )

    async def mark_dead_lettered(
        self, event_id: str, error: str, attempts: int
    ) -> None:
        async with self._pool.acquire() as connection:
            await connection.execute(
                """
                UPDATE webhook_events
                   SET status = 'dead_lettered', attempts = $2, last_error = $3,
                       next_attempt_at = NULL
                 WHERE id = $1
                """,
                event_id,
                attempts,
                error[:2000],
            )

    async def mark_superseded(self, event_id: str, reason: str) -> None:
        async with self._pool.acquire() as connection:
            await connection.execute(
                """
                UPDATE webhook_events
                   SET status = 'superseded', last_error = $2, next_attempt_at = NULL
                 WHERE id = $1
                """,
                event_id,
                reason[:2000],
            )

    async def find_by_event_id(
        self, source: str, event_id: str
    ) -> WebhookEvent | None:
        async with self._pool.acquire() as connection:
            row = await connection.fetchrow(
                f"SELECT {COLUMNS} FROM webhook_events WHERE source = $1 AND event_id = $2",
                source,
                event_id,
            )
        return _to_event(row) if row else None

    async def reset_for_replay(self, event_id: str) -> WebhookEvent | None:
        async with self._pool.acquire() as connection:
            row = await connection.fetchrow(
                f"""
                UPDATE webhook_events
                   SET status = 'pending', attempts = 0,
                       next_attempt_at = now(), last_error = NULL
                 WHERE id = $1
                 RETURNING {COLUMNS}
                """,
                event_id,
            )
        return _to_event(row) if row else None
