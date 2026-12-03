"""bkit:managed webhook-engine@0.1.0

Ingest and dispatch. Behaviourally identical to ingest.ts + dispatch.ts.
"""

from __future__ import annotations

import time
from datetime import datetime, timezone
from typing import Any, Callable, Sequence

from .backoff import next_retry_delay_ms, should_dead_letter
from .repository import WebhookRepository
from .signature import verify_signature
from .types import (
    DispatchSummary,
    IncomingEvent,
    IngestOutcome,
    PermanentHandlerError,
    WebhookEvent,
    WebhookHandler,
)

_FAILURE_DESCRIPTIONS = {
    "missing-header": "signature header absent",
    "malformed-header": "signature header could not be parsed",
    "missing-secret": "no signing secret configured",
    "timestamp-outside-tolerance": "timestamp outside the replay window",
    "signature-mismatch": "signature did not match",
}


class WebhookIngest:
    """Verify, record, acknowledge. Nothing else.

    Invariant `acknowledged-before-processing`: handlers are NOT run here.
    Providers time out in seconds and treat a slow response as a failed
    delivery, so doing real work on this path causes redelivery storms exactly
    when the system is already slow.
    """

    def __init__(
        self,
        *,
        repository: WebhookRepository,
        secret: str,
        tolerance_seconds: int = 300,
        now: Callable[[], float] = time.time,
        on_event: Callable[[str, str, dict], None] | None = None,
    ) -> None:
        self._repository = repository
        self._secret = secret
        self._tolerance_seconds = tolerance_seconds
        self._now = now
        self._on_event = on_event or (lambda level, message, data: None)

    async def ingest(
        self,
        *,
        raw_body: bytes,
        signature_header: str,
        parse: Callable[[bytes], IncomingEvent],
    ) -> IngestOutcome:
        verification = verify_signature(
            raw_body=raw_body,
            header=signature_header,
            secret=self._secret,
            tolerance_seconds=self._tolerance_seconds,
            now=self._now,
        )

        if not verification.valid:
            reason = _FAILURE_DESCRIPTIONS.get(verification.reason or "", "invalid")
            # An unverified request is never written to the event store,
            # otherwise anyone who can reach the endpoint can fill the table.
            self._on_event("warn", "webhook rejected", {"reason": verification.reason})
            return IngestOutcome(status="rejected", reason=reason)

        try:
            incoming = parse(raw_body)
        except Exception as error:  # noqa: BLE001 - reported, never raised onward
            return IngestOutcome(
                status="rejected", reason=f"payload could not be parsed: {error}"
            )

        # Invariants `duplicate-delivery-ignored` and `concurrent-duplicate-safe`.
        # The uniqueness decision is pushed into the database, where it is atomic.
        inserted = await self._repository.insert_if_absent(incoming)

        if inserted is None:
            self._on_event(
                "info", "duplicate webhook ignored", {"event_id": incoming.event_id}
            )
            # Still a 2xx: a duplicate is normal at-least-once delivery, and an
            # error response would make the provider retry again.
            return IngestOutcome(status="duplicate", event_id=incoming.event_id)

        self._on_event("info", "webhook accepted", {"event_id": incoming.event_id})
        return IngestOutcome(status="accepted", event_id=incoming.event_id)


class WebhookDispatcher:
    """Claim due events, enforce ordering, run handlers, retry or dead-letter."""

    def __init__(
        self,
        *,
        repository: WebhookRepository,
        handlers: Sequence[WebhookHandler],
        max_attempts: int = 8,
        batch_size: int = 20,
        backoff: dict[str, Any] | None = None,
        now: Callable[[], float] = time.time,
        on_event: Callable[[str, str, dict], None] | None = None,
    ) -> None:
        self._repository = repository
        self._max_attempts = max_attempts
        self._batch_size = batch_size
        self._backoff = backoff or {}
        self._now = now
        self._on_event = on_event or (lambda level, message, data: None)

        self._handlers_by_type: dict[str, list[WebhookHandler]] = {}
        for handler in handlers:
            for event_type in handler.event_types:
                self._handlers_by_type.setdefault(event_type, []).append(handler)

    def _utcnow(self) -> datetime:
        return datetime.fromtimestamp(self._now(), tz=timezone.utc)

    async def process_batch(self) -> DispatchSummary:
        summary = DispatchSummary()
        # No timestamp: the store decides what is due using its own clock,
        # so app-server drift cannot stall or prematurely release events.
        events = await self._repository.claim_due_events(self._batch_size)
        summary.claimed = len(events)

        for event in events:
            outcome = await self._process_one(event)
            setattr(summary, outcome, getattr(summary, outcome) + 1)

        return summary

    async def _process_one(self, event: WebhookEvent) -> str:
        # Invariant `out-of-order-event-ignored`.
        #
        # Retries and parallel delivery mean an older event can arrive after a
        # newer one. Applying it would silently revert state. Ordering is checked
        # per resource so unrelated resources never block each other.
        if event.resource_id:
            latest = await self._repository.latest_processed_occurred_at(
                event.source, event.resource_id
            )
            if latest and event.occurred_at < latest:
                reason = (
                    f"occurred at {event.occurred_at.isoformat()}, but "
                    f"{latest.isoformat()} has already been applied to {event.resource_id}"
                )
                await self._repository.mark_superseded(event.id, reason)
                self._on_event(
                    "warn",
                    "out-of-order webhook superseded",
                    {"event_id": event.event_id},
                )
                return "superseded"

        handlers = self._handlers_by_type.get(event.event_type, [])
        if not handlers:
            # Providers send many event types you never subscribed to.
            # Retrying them forever would fill the dead-letter queue with
            # normal traffic.
            await self._repository.mark_processed(event.id, self._utcnow())
            return "processed"

        attempts = event.attempts + 1

        try:
            for handler in handlers:
                await handler.handle(event)
            await self._repository.mark_processed(event.id, self._utcnow())
            self._on_event(
                "info", "webhook processed", {"event_id": event.event_id}
            )
            return "processed"
        except Exception as error:  # noqa: BLE001 - routed to retry/dead-letter
            message = str(error)
            permanent = isinstance(error, PermanentHandlerError)

            # Invariant `poison-event-dead-lettered`. A permanent error skips
            # the remaining budget: retrying a malformed payload helps nobody.
            if permanent or should_dead_letter(attempts, self._max_attempts):
                await self._repository.mark_dead_lettered(event.id, message, attempts)
                self._on_event(
                    "error",
                    "webhook dead-lettered",
                    {"event_id": event.event_id, "attempts": attempts},
                )
                return "dead_lettered"

            # Invariant `transient-failure-retried`. A delay, not a deadline —
            # the store converts it against its own clock.
            retry_delay_ms = next_retry_delay_ms(attempts, **self._backoff)
            await self._repository.mark_failed(
                event.id, message, attempts, retry_delay_ms
            )
            self._on_event(
                "warn",
                "webhook failed; retry scheduled",
                {"event_id": event.event_id, "attempts": attempts},
            )
            return "retried"

    async def replay(self, source: str, event_id: str) -> str:
        """Re-run a dead-lettered event after the underlying bug is fixed."""
        existing = await self._repository.find_by_event_id(source, event_id)
        if existing is None:
            return "not-found"
        await self._repository.reset_for_replay(existing.id)
        return "replayed"
