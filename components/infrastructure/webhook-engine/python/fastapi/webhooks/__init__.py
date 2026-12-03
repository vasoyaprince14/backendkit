"""bkit:managed webhook-engine@0.1.0"""

from __future__ import annotations

from typing import TYPE_CHECKING, Any

from .engine import WebhookDispatcher, WebhookIngest
from .repository import PostgresWebhookRepository, WebhookRepository
from .signature import compute_signature, verify_signature
from .types import (
    IncomingEvent,
    IngestOutcome,
    PermanentHandlerError,
    WebhookEvent,
    WebhookHandler,
)

if TYPE_CHECKING:
    from .router import router as webhook_router

__all__ = [
    "WebhookDispatcher",
    "WebhookIngest",
    "PostgresWebhookRepository",
    "WebhookRepository",
    "webhook_router",
    "compute_signature",
    "verify_signature",
    "IncomingEvent",
    "IngestOutcome",
    "PermanentHandlerError",
    "WebhookEvent",
    "WebhookHandler",
]


def __getattr__(name: str) -> Any:
    """Import the FastAPI router lazily.

    The engine core is framework-free, so `from webhooks.signature import ...`
    must not require FastAPI to be installed. Importing the router eagerly here
    would make the core unusable in a worker process, a CLI, or a test suite
    that has no web framework — and would couple the Python implementation to
    FastAPI more tightly than the TypeScript one is coupled to NestJS.
    """
    if name == "webhook_router":
        from .router import router

        return router
    raise AttributeError(f"module {__name__!r} has no attribute {name!r}")
