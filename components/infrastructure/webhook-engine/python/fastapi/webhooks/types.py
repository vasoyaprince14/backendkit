"""bkit:managed webhook-engine@0.1.0"""

from __future__ import annotations

from dataclasses import dataclass, field
from datetime import datetime
from typing import Any, Literal, Protocol, Sequence

WebhookEventStatus = Literal[
    "pending",
    "processing",
    "processed",
    "failed",
    "dead_lettered",
    # Recorded for audit, deliberately not applied. See `out-of-order-event-ignored`.
    "superseded",
]


@dataclass
class IncomingEvent:
    """The normalised shape the HTTP layer produces from a provider payload."""

    source: str
    event_id: str
    event_type: str
    resource_id: str | None
    # When the event happened AT THE SENDER, not when we received it.
    occurred_at: datetime
    payload: Any


@dataclass
class WebhookEvent:
    id: str
    source: str
    event_id: str
    event_type: str
    resource_id: str | None
    occurred_at: datetime
    payload: Any
    status: WebhookEventStatus
    attempts: int
    next_attempt_at: datetime | None
    last_error: str | None
    received_at: datetime
    processed_at: datetime | None = None


@dataclass
class IngestOutcome:
    status: Literal["accepted", "duplicate", "rejected"]
    event_id: str | None = None
    reason: str | None = None


@dataclass
class DispatchSummary:
    claimed: int = 0
    processed: int = 0
    retried: int = 0
    dead_lettered: int = 0
    superseded: int = 0


class WebhookHandler(Protocol):
    """Event types this handler claims, e.g. `customer.subscription.updated`."""

    event_types: Sequence[str]

    async def handle(self, event: WebhookEvent) -> None: ...


class PermanentHandlerError(Exception):
    """A failure that no retry can fix (malformed payload, deleted resource).

    Dead-letters immediately instead of burning the full attempt budget on
    something that cannot recover.
    """
