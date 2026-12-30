#!/bin/sh
# Tests the installed packages in a real pappai, with a stand-in for OpenAI: sh test/linux/run.sh PAPPAI_SOURCE [NAME...].
# NAME is a file here without .test.mjs. Needs Docker, and pappai-agent-kit and pappai-tui next to this folder or in KIT_SOURCE and TUI_SOURCE.
set -eu
here=$(cd "$(dirname "$0")/../.." && pwd)
kit=$(cd "${KIT_SOURCE:-$here/../pappai-agent-kit}" && pwd)
tui=$(cd "${TUI_SOURCE:-$here/../pappai-tui}" && pwd)
ctx=$(mktemp -d)
docker build -q -t pappai-test-agents -f "$1/Dockerfile.test" "$1" >/dev/null
(cd "$kit" && npm pack --silent --pack-destination "$ctx" >/dev/null) & (cd "$tui" && npm pack --silent --pack-destination "$ctx" >/dev/null) & (cd "$here" && npm pack --silent --pack-destination "$ctx" >/dev/null) & wait
mv "$ctx"/flinbein-pappai-agent-kit-*.tgz "$ctx/kit.tgz"
mv "$ctx"/flinbein-pappai-tui-*.tgz "$ctx/tui.tgz"
mv "$ctx"/flinbein-pappai-app-codex-*.tgz "$ctx/codex.tgz"
cp -r "$here/test/linux" "$here/test/provider.mjs" "$here/test/fake-mcp.mjs" "$here/test/fake-generator.mjs" "$ctx/"
docker build -q -t pappai-test-codex -f "$ctx/linux/Dockerfile" "$ctx" >/dev/null
shift
[ $# -gt 0 ] || set -- app
files=; for n in "$@"; do files="$files tests/codex-$n.test.ts"; done
# The folders of the APPs are in memory: Codex waits for the disk at every write.
# The files share one socket of the controller and take turns. Every test has a workspace of its own, so the parts run in containers of their own at the same time.
shards=${SHARDS:-3} i=0 failed=0 pids=
while [ $i -lt "$shards" ]; do
  i=$((i + 1))
  docker run --rm --network none --dns-opt timeout:1 --dns-opt attempts:1 --tmpfs /tmp:exec,size=1g --tmpfs /workspace/data:exec,size=1g --cap-add SYS_ADMIN --security-opt seccomp=unconfined --cgroupns=private -e "SHARD=$i/$shards" -e TURNS pappai-test-codex \
    node --enable-experimental-regexp-engine-on-excessive-backtracks --test --test-concurrency=1 --test-force-exit --test-timeout=60000 --test-reporter=spec ${TEST_OPTIONS:-} $files > "$ctx/$i.log" 2>&1 &
  pids="$pids $!"
done
for p in $pids; do wait "$p" || failed=1; done
cat "$ctx"/*.log
exit $failed
