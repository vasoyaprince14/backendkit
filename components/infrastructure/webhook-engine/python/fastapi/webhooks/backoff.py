"""bkit:managed webhook-engine@0.1.0

Retry scheduling. Must stay behaviourally identical to backoff.ts.
"""

from __future__ import annotations

import random as _random
import time
from datetime import datetime, timedelta, timezone
from typing import Callable

BASE_DELAY_MS = 1_000
MAX_DELAY_MS = 6 * 60 * 60 * 1_000  # 6 hours
FACTOR = 2


def next_retry_delay_ms(
    attempt: int,
    *,
    base_delay_ms: int = BASE_DELAY_MS,
    max_delay_ms: int = MAX_DELAY_MS,
    factor: int = FACTOR,
    random: Callable[[], float] = _random.random,
) -> int:
    """Full-jitter exponential backoff: random(0, min(cap, base * factor^n)).

    Invariant `transient-failure-retried` depends on the jitter. Without it,
    every worker that failed during one incident retries at the same instant and
    re-flattens the dependency that was recovering.
    """
    safe_attempt = max(0, attempt)
    exponential = base_delay_ms * (factor**safe_attempt)
    capped = min(max_delay_ms, exponential)
    return int(random() * capped)


def next_attempt_at(
    attempt: int,
    *,
    now: Callable[[], float] = time.time,
    **kwargs,
) -> datetime:
    """Absolute time a retry should next be attempted."""
    delay_ms = next_retry_delay_ms(attempt, **kwargs)
    return datetime.fromtimestamp(now(), tz=timezone.utc) + timedelta(
        milliseconds=delay_ms
    )


def should_dead_letter(attempts: int, max_attempts: int) -> bool:
    """Invariant `poison-event-dead-lettered`: the bound that stops one broken
    event occupying the worker pool indefinitely."""
    return attempts >= max_attempts
