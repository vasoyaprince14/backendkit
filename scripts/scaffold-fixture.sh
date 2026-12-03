#!/usr/bin/env bash
# Create a minimal but realistic consumer project to install a component into.
#
# These fixtures exist to prove a component works in the CONSUMER's directory
# layout, which differs from the component repo's. That difference has already
# broken relative imports once, so it is tested rather than assumed.
set -euo pipefail

TARGET="${1:?usage: scaffold-fixture.sh <nestjs|fastapi> <dir>}"
DIR="${2:?usage: scaffold-fixture.sh <nestjs|fastapi> <dir>}"

rm -rf "$DIR"
mkdir -p "$DIR"

case "$TARGET" in
  # `compose` is a NestJS project; the difference is what gets installed into it.
  nestjs|compose)
    mkdir -p "$DIR/src" "$DIR/prisma"
    cat > "$DIR/package.json" <<'JSON'
{
  "name": "fixture-nest-app",
  "version": "1.0.0",
  "dependencies": {
    "@nestjs/core": "^11.0.1",
    "@nestjs/common": "^11.0.1",
    "@prisma/client": "^6.1.0"
  },
  "devDependencies": {
    "typescript": "^5.7.2",
    "prisma": "^6.1.0"
  }
}
JSON
    # NestJS default: CommonJS. The component must drop in without changing it.
    cat > "$DIR/tsconfig.json" <<'JSON'
{
  "compilerOptions": {
    "module": "commonjs",
    "target": "ES2022",
    "experimentalDecorators": true,
    "emitDecoratorMetadata": true
  }
}
JSON
    echo 'datasource db { provider = "postgresql" }' > "$DIR/prisma/schema.prisma"
    touch "$DIR/package-lock.json"
    echo '// app entry' > "$DIR/src/main.ts"
    ;;

  fastapi)
    mkdir -p "$DIR/app"
    cat > "$DIR/pyproject.toml" <<'TOML'
[project]
name = "fixture-fastapi-app"
version = "0.1.0"
dependencies = [
  "fastapi>=0.115",
  "asyncpg>=0.29",
  "sqlalchemy>=2.0",
]
TOML
    touch "$DIR/app/__init__.py"
    echo '# app entry' > "$DIR/app/main.py"
    ;;

  *)
    echo "unknown target: $TARGET" >&2
    exit 1
    ;;
esac

echo "scaffolded $TARGET fixture at $DIR"
