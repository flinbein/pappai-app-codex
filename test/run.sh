#!/bin/sh
# Runs the tests on Linux with the real Codex and a stand-in for its provider: sh test/run.sh [TEST_FILE...]. Needs Docker,
# and pappai-agent-kit next to this folder or in KIT_SOURCE.
set -eu
here=$(cd "$(dirname "$0")/.." && pwd)
kit=$(cd "${KIT_SOURCE:-$here/../pappai-agent-kit}" && pwd)
command -v cygpath >/dev/null && { here=$(cygpath -m "$here"); kit=$(cygpath -m "$kit"); export MSYS_NO_PATHCONV=1; }
image=pappai-codex-unit:0.180.0
docker image inspect $image >/dev/null 2>&1 || docker build -q -t $image - >/dev/null <<EOF
FROM node:26-alpine
RUN apk add --no-cache git >/dev/null
WORKDIR /app
RUN npm init -y >/dev/null && npm i --no-audit --no-fund --silent @openai/codex@0.180.0 ws@8 && mkdir -p node_modules/@flinbein
EOF
[ $# -gt 0 ] || set -- 'test/*.test.mjs'
# No network: a sign-in in the tests is not real, and nobody outside should see it.  Codex would wait for
# names that nobody can look up, so it gives up soon.
exec docker run --rm --network none --dns-opt timeout:1 --dns-opt attempts:1 --tmpfs /tmp:exec -v "$here/package.json:/app/package.json:ro" -v "$here/src:/app/src:ro" -v "$here/test:/app/test:ro" -v "$here/bin:/app/bin:ro" -v "$kit:/app/node_modules/@flinbein/pappai-agent-kit:ro" \
  $image node --test --test-timeout=30000 "$@"
