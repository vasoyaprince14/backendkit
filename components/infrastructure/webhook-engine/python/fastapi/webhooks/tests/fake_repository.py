"""bkit:managed webhook-engine@0.1.0

In-memory repository for the unit tests.

Models the one property the real store provides that the engine depends on:
`insert_if_absent` is ATOMIC. The uniqueness decision happens synchronously
after the await point, exactly as `INSERT ... ON CONFLICT DO NOTHING` behaves.

Scope note: this proves the *engine* never performs its own check-then-insert.
It cannot prove PostgreSQL's unique index works — that needs an integration test
against a real database, which this component does not yet ship.
"""

from __future__ import annotations

import asyncio
from datetime import datetime, timedelta, timezone

from ..types import IncomingEvent, WebhookEvent


class FakeWebhookRepository:
    def __init__(self) -> None:
        self._events: dict[str, WebhookEvent] = {}
        self._sequence = 0
        # Set by tests to interleave concurrent callers at the await point.
        self.insert_delay = 0.0
        # The store's own clock. The real repository evaluates due-ness and
        # computes retry deadlines with the DATABASE clock, never the caller's,
        # so the fake owns a clock too rather than accepting timestamps.
        self.now = lambda: datetime.now(tz=timezone.utc)

    @staticmethod
    def _key(source: str, event_id: str) -> str:
        return f"{source}:{event_id}"

    async def insert_if_absent(self, event: IncomingEvent) -> WebhookEvent | None:
        # The await point. A caller doing check-then-insert around this would be
        # exposed by concurrent calls; an atomic implementation is unaffected.
        if self.insert_delay:
            await asyncio.sleep(self.insert_delay)

        key = self._key(event.source, event.event_id)
        # Everything below is synchronous: no interleaving between the existence
        # check and the write, which is what the unique index guarantees.
        if key in self._events:
            return None

        self._sequence += 1
        stored = WebhookEvent(
            id=f"row_{self._sequence}",
            source=event.source,
            event_id=event.event_id,
            event_type=event.event_type,
            resource_id=event.resource_id,
            occurred_at=event.occurred_at,
            payload=event.payload,
            status="pending",
            attempts=0,
            next_attempt_at=datetime.fromtimestamp(0, tz=timezone.utc),
            last_error=None,
            received_at=datetime.now(tz=timezone.utc),
            processed_at=None,
        )
        self._events[key] = stored
        return stored

    async def claim_due_events(self, limit: int) -> list[WebhookEvent]:
        now = self.now()
        due = sorted(
            (
                event
                for event in self._events.values()
                if event.status in ("pending", "failed")
                and (event.next_attempt_at is None or event.next_attempt_at <= now)
            ),
            key=lambda event: event.occurred_at,
        )[:limit]

        for event in due:
            event.status = "processing"
        return due

    async def latest_processed_occurred_at(
        self, source: str, resource_id: str
    ) -> datetime | None:
        processed = [
            event.occurred_at
            for event in self._events.values()
            if event.source == source
            and event.resource_id == resource_id
            and event.status == "processed"
        ]
        return max(processed) if processed else None

    async def mark_processed(self, event_id: str, processed_at: datetime) -> None:
        event = self._by_id(event_id)
        if event:
            event.status = "processed"
            event.processed_at = processed_at
            event.next_attempt_at = None

    async def mark_failed(
        self, event_id: str, error: str, attempts: int, retry_delay_ms: float
    ) -> None:
        event = self._by_id(event_id)
        if event:
            event.status = "failed"
            event.last_error = error
            event.attempts = attempts
            # Deadline derived from the store's clock, mirroring now() + interval.
            event.next_attempt_at = self.now() + timedelta(milliseconds=retry_delay_ms)

    async def mark_dead_lettered(
        self, event_id: str, error: str, attempts: int
    ) -> None:
        event = self._by_id(event_id)
        if event:
            event.status = "dead_lettered"
            event.last_error = error
            event.attempts = attempts
            event.next_attempt_at = None

    async def mark_superseded(self, event_id: str, reason: str) -> None:
        event = self._by_id(event_id)
        if event:
            event.status = "superseded"
            event.last_error = reason
            event.next_attempt_at = None

    async def find_by_event_id(
        self, source: str, event_id: str
    ) -> WebhookEvent | None:
        return self._events.get(self._key(source, event_id))

    async def reset_for_replay(self, event_id: str) -> WebhookEvent | None:
        event = self._by_id(event_id)
        if event:
            event.status = "pending"
            event.attempts = 0
            event.next_attempt_at = datetime.fromtimestamp(0, tz=timezone.utc)
            event.last_error = None
        return event

    # --- test helpers ----------------------------------------------------

    def _by_id(self, event_id: str) -> WebhookEvent | None:
        return next(
            (event for event in self._events.values() if event.id == event_id), None
        )

    def all(self) -> list[WebhookEvent]:
        return list(self._events.values())

    def seed(self, **overrides) -> WebhookEvent:
        self._sequence += 1
        defaults = dict(
            id=f"row_{self._sequence}",
            source="stripe",
            event_type="customer.subscription.updated",
            resource_id=None,
            occurred_at=datetime(2026, 1, 1, tzinfo=timezone.utc),
            payload={},
            status="pending",
            attempts=0,
            next_attempt_at=datetime.fromtimestamp(0, tz=timezone.utc),
            last_error=None,
            received_at=datetime.now(tz=timezone.utc),
            processed_at=None,
        )
        defaults.update(overrides)
        stored = WebhookEvent(**defaults)
        self._events[self._key(stored.source, stored.event_id)] = stored
        return stored
