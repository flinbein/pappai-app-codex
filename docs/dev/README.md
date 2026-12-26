# How it works

The main APP has one persistent process, `src/main.mjs`, with one `codex app-server` for all sessions. The commands of an agent run elsewhere, in `codex exec-server` inside the sandbox of the session's lease. `agent.*`, the configuration and profiles come from `@flinbein/pappai-agent-kit/agent`; this package adds the backend (`src/backend.mjs`).

| File | Task |
| --- | --- |
| `server.mjs`, `account.mjs` | the app-server, its settings and the sign-in |
| `exec-bridge.mjs` | the working environment of a session |
| `mcp-gateway.mjs` | the MCP connections of a session |
| `project.mjs`, `instructions.mjs` | instructions and skills |
| `sessions.mjs`, `read.mjs`, `history.mjs` | turns; reads without loading a session |

## Decisions

**The local environment of Codex is off** (`CODEX_EXEC_SERVER_URL=none`). Otherwise a command could run in the main APP, beside `auth.json`. A session without an environment has nowhere to run commands.

**One exec-server for each loaded session, behind an address that never changes.** Codex wants a web socket and the process speaks on stdio, so a bridge on 127.0.0.1 stands between them, closed by a token. Codex reconnects to the same address by itself, but only once after a process was lost, for example when the owner of the lease restarts: the new process does not know the old connection. So a turn that finds no connection registers the environment again; a thread whose address is dead hangs. The process starts before a turn and ends after ten idle minutes. A turn starts only after `environment/info` has answered: until then Codex may tell the model that its environment is still reconnecting.

**`thread/start` gets no environment, every `turn/start` does.** The process is tagged with the ID of the session, which does not exist before `thread/start`; that call would wait five seconds for it.

**MCP goes over HTTP on 127.0.0.1**, not stdio. Codex starts stdio servers in the environment of the session, where neither the program nor the rights of the profile are. The main APP holds the connections, closed by a token for each session, and reconnects them.

**The connections need their own lease.** A profile lends the main APP `mcp.use` in a separate lease. `account.*` refuses `mcp` without it: the main APP would use its own rights for a profile.

**Reads never load a session.** Titles, times and the running turn are in an SQLite index. History comes from `thread/items/list` and `thread/turns/list`, which read the file. See [timings](timing.md).

**A cursor of the history is a place beside an item**, not the cursor of Codex, which skips an item when the direction changes.

**A session gets a name when it is created.** Codex writes a thread without a name only with its first turn, and a restart would lose it. Codex also forgets the instructions of a thread that has had no turn, so they are given again when it is loaded.

**`features.omit_skill_descriptions` is off.** Codex 0.180 otherwise lists skills by name only, and the model cannot choose one.

**`AGENTS.md` and skills in the private folder of Codex count for every session.** Codex has no switch for them. Nothing but the owner writes there.

**The version of Codex is fixed** in `package.json`: much of the above depends on the experimental interface of the app-server. Run all tests before changing it.
