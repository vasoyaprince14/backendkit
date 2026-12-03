#!/usr/bin/env bash
# Run a component's shipped test suite from INSIDE the consuming project.
#
# This is the assertion that matters: tests passing in the component repo say
# nothing about whether they survive installation into a different layout.
set -euo pipefail

TARGET="${1:?usage: run-fixture-tests.sh <nestjs|fastapi> <dir>}"
DIR="${2:?usage: run-fixture-tests.sh <nestjs|fastapi> <dir>}"

cd "$DIR"

case "$TARGET" in
  nestjs)
    test -d src/webhooks || { echo "component source was not installed" >&2; exit 1; }
    npx --yes tsx@^4 --test src/webhooks/__tests__/signature.test.ts \
                           src/webhooks/__tests__/ingest.test.ts \
                           src/webhooks/__tests__/dispatch.test.ts
    ;;

  compose)
    # Both components must be present: one was pulled in as a dependency.
    test -d src/webhooks || { echo "webhook-engine was not installed as a dependency" >&2; exit 1; }
    test -d src/billing  || { echo "stripe-subscriptions was not installed" >&2; exit 1; }
    npm install --silent pg stripe
    # Integration suites self-skip when TEST_DATABASE_URL is unset.
    npx --yes tsx@^4 --test src/webhooks/__tests__/*.test.ts src/billing/__tests__/*.test.ts
    ;;

  fastapi)
    test -d app/webhooks || { echo "component source was not installed" >&2; exit 1; }
    python -m pip install --quiet pytest
    # Integration tests skip themselves when TEST_DATABASE_URL is unset.
    python -m pytest app/webhooks/tests -q
    ;;

  *)
    echo "unknown target: $TARGET" >&2
    exit 1
    ;;
esac
