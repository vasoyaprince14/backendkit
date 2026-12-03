"""bkit:managed webhook-engine@0.1.0

FastAPI route. Thin: all the behaviour lives in engine.py.
"""

from __future__ import annotations

import json
from datetime import datetime, timezone

from fastapi import APIRouter, Depends, Header, HTTPException, Request, Response

from .engine import WebhookIngest
from .types import IncomingEvent

router = APIRouter(prefix="/webhooks", tags=["webhooks"])


def parse_stripe_event(raw_body: bytes) -> IncomingEvent:
    """Normalise a Stripe-shaped payload.

    Adapt `resource_id` to whatever your ordering unit is — it is the key
    out-of-order protection is scoped to, so getting it wrong silently
    disables that invariant.
    """
    parsed = json.loads(raw_body.decode("utf-8"))

    if not parsed.get("id") or not parsed.get("type"):
        raise ValueError("payload is missing id or type")

    created = parsed.get("created") or int(datetime.now(tz=timezone.utc).timestamp())

    return IncomingEvent(
        source="stripe",
        event_id=parsed["id"],
        event_type=parsed["type"],
        resource_id=(parsed.get("data") or {}).get("object", {}).get("id"),
        # The sender's clock, not ours. Receive order is what we cannot trust.
        occurred_at=datetime.fromtimestamp(created, tz=timezone.utc),
        payload=parsed,
    )


def get_ingest() -> WebhookIngest:
    """Override this in your app with a real dependency provider."""
    raise NotImplementedError(
        "Wire up get_ingest with app.dependency_overrides[get_ingest] "
        "or replace it with your own provider."
    )


@router.post("/stripe", status_code=202)
async def receive_stripe(
    request: Request,
    response: Response,
    stripe_signature: str = Header(default="", alias="stripe-signature"),
    ingest: WebhookIngest = Depends(get_ingest),
) -> dict:
    # Invariant `raw-body-preserved`: the exact bytes, before any model parsing.
    # Do not replace this with a Pydantic body parameter — the re-encoded JSON
    # would not match the bytes the sender signed.
    raw_body = await request.body()

    outcome = await ingest.ingest(
        raw_body=raw_body,
        signature_header=stripe_signature,
        parse=parse_stripe_event,
    )

    if outcome.status == "rejected":
        # 400, never 500: a rejected signature is the sender's problem, and a
        # 5xx would make the provider retry a request that can never succeed.
        raise HTTPException(status_code=400, detail=outcome.reason)

    # 202, not 200: accepted for processing, not processed. A duplicate is also
    # a success — an error would prompt redelivery of an event we already hold.
    return {"received": True, "status": outcome.status, "event_id": outcome.event_id}
