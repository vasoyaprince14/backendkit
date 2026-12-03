"""bkit:managed webhook-engine@0.1.0"""

from __future__ import annotations

import asyncio
from datetime import datetime, timezone

from ..backoff import next_retry_delay_ms, should_dead_letter
from ..engine import WebhookDispatcher
from ..types import PermanentHandlerError

from .fake_repository import FakeWebhookRepository

NOW = datetime(2026, 1, 1, tzinfo=timezone.utc).timestamp()


def now() -> float:
    return NOW


class Handler:
    def __init__(self, event_types, implementation):
        self.event_types = event_types
        self._implementation = implementation

    async def handle(self, event):
        await self._implementation(event)


def test_runs_handler_and_marks_processed():
    repository = FakeWebhookRepository()
    repository.now = lambda: datetime.fromtimestamp(NOW, tz=timezone.utc)
    repository.seed(event_id="evt_1", resource_id="sub_1")
    seen = []

    async def handle(event):
        seen.append(event.event_id)

    dispatcher = WebhookDispatcher(
        repository=repository,
        handlers=[Handler(["customer.subscription.updated"], handle)],
        now=now,
    )

    summary = asyncio.run(dispatcher.process_batch())

    assert summary.processed == 1
    assert seen == ["evt_1"]


# invariant: out-of-order-event-ignored
def test_ignores_older_event_for_same_resource():
    repository = FakeWebhookRepository()
    repository.now = lambda: datetime.fromtimestamp(NOW, tz=timezone.utc)

    # 10:05 already applied: the subscription was upgraded.
    repository.seed(
        event_id="evt_newer",
        resource_id="sub_1",
        occurred_at=datetime(2026, 1, 1, 10, 5, tzinfo=timezone.utc),
        status="processed",
    )
    # 10:00 arrives late: a downgrade that would silently revert the upgrade.
    repository.seed(
        event_id="evt_older",
        resource_id="sub_1",
        occurred_at=datetime(2026, 1, 1, 10, 0, tzinfo=timezone.utc),
    )

    runs = []

    async def handle(event):
        runs.append(event.event_id)

    dispatcher = WebhookDispatcher(
        repository=repository,
        handlers=[Handler(["customer.subscription.updated"], handle)],
        now=now,
    )

    summary = asyncio.run(dispatcher.process_batch())

    assert summary.superseded == 1
    assert runs == [], "a stale event must not reach the handler"

    stale = asyncio.run(repository.find_by_event_id("stripe", "evt_older"))
    assert stale.status == "superseded"


def test_one_resource_does_not_block_another():
    repository = FakeWebhookRepository()
    repository.now = lambda: datetime.fromtimestamp(NOW, tz=timezone.utc)
    repository.seed(
        event_id="evt_sub1_new",
        resource_id="sub_1",
        occurred_at=datetime(2026, 1, 1, 10, 5, tzinfo=timezone.utc),
        status="processed",
    )
    repository.seed(
        event_id="evt_sub1_old",
        resource_id="sub_1",
        occurred_at=datetime(2026, 1, 1, 10, 0, tzinfo=timezone.utc),
    )
    # Ordering is scoped per resource, so an unrelated resource at the same
    # old timestamp must still be processed.
    repository.seed(
        event_id="evt_sub2",
        resource_id="sub_2",
        occurred_at=datetime(2026, 1, 1, 10, 0, tzinfo=timezone.utc),
    )

    async def handle(event):
        return None

    dispatcher = WebhookDispatcher(
        repository=repository,
        handlers=[Handler(["customer.subscription.updated"], handle)],
        now=now,
    )

    summary = asyncio.run(dispatcher.process_batch())

    assert summary.superseded == 1
    assert summary.processed == 1


# invariant: transient-failure-retried
def test_schedules_backed_off_retry():
    repository = FakeWebhookRepository()
    repository.now = lambda: datetime.fromtimestamp(NOW, tz=timezone.utc)
    repository.seed(event_id="evt_flaky", resource_id="sub_1")

    async def handle(event):
        raise RuntimeError("database unreachable")

    dispatcher = WebhookDispatcher(
        repository=repository,
        handlers=[Handler(["customer.subscription.updated"], handle)],
        max_attempts=8,
        # Deterministic jitter so the assertion is exact rather than a range.
        backoff={"base_delay_ms": 1_000, "factor": 2, "random": lambda: 1.0},
        now=now,
    )

    summary = asyncio.run(dispatcher.process_batch())

    assert summary.retried == 1
    assert summary.dead_lettered == 0

    event = asyncio.run(repository.find_by_event_id("stripe", "evt_flaky"))
    assert event.status == "failed"
    assert event.attempts == 1
    assert event.last_error == "database unreachable"
    assert event.next_attempt_at.timestamp() > NOW, "retry must be in the future"


def test_backoff_is_exponential_and_capped():
    # random() => 1 selects the top of the full-jitter range.
    options = dict(base_delay_ms=1_000, factor=2, max_delay_ms=60_000,
                   random=lambda: 1.0)

    assert next_retry_delay_ms(0, **options) == 1_000
    assert next_retry_delay_ms(1, **options) == 2_000
    assert next_retry_delay_ms(2, **options) == 4_000
    assert next_retry_delay_ms(20, **options) == 60_000


def test_backoff_is_jittered():
    # Without jitter every worker that failed in one incident retries at the
    # same instant.
    base = dict(base_delay_ms=1_000, factor=2, max_delay_ms=60_000)

    low = next_retry_delay_ms(3, **base, random=lambda: 0.1)
    high = next_retry_delay_ms(3, **base, random=lambda: 0.9)

    assert low < high


# invariant: poison-event-dead-lettered
def test_dead_letters_after_attempt_limit():
    repository = FakeWebhookRepository()
    repository.now = lambda: datetime.fromtimestamp(NOW, tz=timezone.utc)
    # Already failed twice; the third failure hits a limit of 3.
    repository.seed(
        event_id="evt_poison", resource_id="sub_1", attempts=2, status="failed"
    )

    async def handle(event):
        raise RuntimeError("still broken")

    dispatcher = WebhookDispatcher(
        repository=repository,
        handlers=[Handler(["customer.subscription.updated"], handle)],
        max_attempts=3,
        now=now,
    )

    summary = asyncio.run(dispatcher.process_batch())

    assert summary.dead_lettered == 1
    assert summary.retried == 0

    event = asyncio.run(repository.find_by_event_id("stripe", "evt_poison"))
    assert event.status == "dead_lettered"
    assert event.next_attempt_at is None, "must not be picked up again"


def test_dead_letters_permanent_failure_immediately():
    repository = FakeWebhookRepository()
    repository.now = lambda: datetime.fromtimestamp(NOW, tz=timezone.utc)
    repository.seed(event_id="evt_malformed", resource_id="sub_1")

    async def handle(event):
        raise PermanentHandlerError("payload has no subscription object")

    dispatcher = WebhookDispatcher(
        repository=repository,
        handlers=[Handler(["customer.subscription.updated"], handle)],
        max_attempts=8,
        now=now,
    )

    summary = asyncio.run(dispatcher.process_batch())

    assert summary.dead_lettered == 1
    event = asyncio.run(repository.find_by_event_id("stripe", "evt_malformed"))
    assert event.attempts == 1, "must not burn the full attempt budget"


def test_should_dead_letter_is_inclusive():
    assert should_dead_letter(2, 3) is False
    assert should_dead_letter(3, 3) is True
    assert should_dead_letter(4, 3) is True


def test_unhandled_event_type_is_marked_processed():
    repository = FakeWebhookRepository()
    repository.now = lambda: datetime.fromtimestamp(NOW, tz=timezone.utc)
    repository.seed(
        event_id="evt_unknown", event_type="invoice.voided", resource_id="in_1"
    )

    async def handle(event):
        return None

    dispatcher = WebhookDispatcher(
        repository=repository,
        handlers=[Handler(["customer.subscription.updated"], handle)],
        now=now,
    )

    # Providers send many event types you never subscribed to. Retrying them
    # forever would fill the dead-letter queue with normal traffic.
    summary = asyncio.run(dispatcher.process_batch())
    assert summary.processed == 1


def test_replay_resets_dead_lettered_event():
    repository = FakeWebhookRepository()
    repository.now = lambda: datetime.fromtimestamp(NOW, tz=timezone.utc)
    repository.seed(
        event_id="evt_fixed", resource_id="sub_1", status="dead_lettered", attempts=8
    )

    async def handle(event):
        return None

    dispatcher = WebhookDispatcher(
        repository=repository,
        handlers=[Handler(["customer.subscription.updated"], handle)],
        now=now,
    )

    assert asyncio.run(dispatcher.replay("stripe", "evt_fixed")) == "replayed"
    assert asyncio.run(dispatcher.process_batch()).processed == 1


def test_replay_reports_missing_event():
    repository = FakeWebhookRepository()
    repository.now = lambda: datetime.fromtimestamp(NOW, tz=timezone.utc)
    dispatcher = WebhookDispatcher(repository=repository, handlers=[], now=now)

    assert asyncio.run(dispatcher.replay("stripe", "evt_nope")) == "not-found"
