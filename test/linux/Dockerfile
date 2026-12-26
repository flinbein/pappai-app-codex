# The controller's test image with the packages installed as a user would: from their archives.
FROM pappai-test-agents
WORKDIR /workspace/pkgs
# Codex is large and changes rarely.
RUN npm init -y >/dev/null && npm i --no-audit --no-fund --silent @openai/codex@0.180.0 ws@8
COPY kit.tgz codex.tgz ./
RUN npm i --ignore-scripts --no-audit --no-fund --silent ./kit.tgz ./codex.tgz
COPY provider.mjs fake-mcp.mjs ./tests/
COPY linux/*.test.mjs linux/world.mjs /tmp/linux/
RUN for f in /tmp/linux/*.test.mjs; do cp $f /opt/pappai/tests/codex-$(basename $f .test.mjs).test.ts; done && cp /tmp/linux/world.mjs /opt/pappai/tests/codex-world.ts
WORKDIR /opt/pappai
