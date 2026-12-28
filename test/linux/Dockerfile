# The controller's test image with the packages installed as a user would: from their archives.
FROM pappai-test-agents
WORKDIR /workspace/pkgs
# Codex is large and changes rarely.
RUN npm init -y >/dev/null && npm i --no-audit --no-fund --silent @openai/codex@0.180.0 ws@8 @xterm/headless@6.0.0
COPY kit.tgz tui.tgz codex.tgz ./
# The sources have no released version; without the overrides npm would add published ones for the APP.
RUN npm pkg set 'overrides[@flinbein/pappai-agent-kit]=file:kit.tgz' 'overrides[@flinbein/pappai-tui]=file:tui.tgz' && npm i --ignore-scripts --no-audit --no-fund --silent ./kit.tgz ./tui.tgz ./codex.tgz && test ! -e node_modules/@flinbein/pappai-app-codex/node_modules/@flinbein
COPY provider.mjs fake-mcp.mjs fake-generator.mjs ./tests/
COPY linux/terminal.py ./tests/
COPY linux/*.test.mjs linux/world.mjs /tmp/linux/
RUN for f in /tmp/linux/*.test.mjs; do cp $f /opt/pappai/tests/codex-$(basename $f .test.mjs).test.ts; done && cp /tmp/linux/world.mjs /opt/pappai/tests/codex-world.ts
WORKDIR /opt/pappai
