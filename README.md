# pappai-app-codex

A [pappai](https://github.com/flinbein/pappai) APP that runs [Codex](https://github.com/openai/codex) sessions with a ChatGPT subscription for people and other APPs. The agent works in the sandbox of a lease that its caller gives: it sees the files, processes and network of that lease and never the sign-in.

## Install

The package needs Node 26.4 or later inside pappai. Install it once in a folder of the workspace, for example `/workspace/pkgs`:

```sh
npm install --prefix /workspace/pkgs @flinbein/pappai-app-codex
```

Create an APP that can read this folder. Its team, and every team above, must open the folders and allow the permissions below: a new team opens nothing and allows nothing. **Give the APP a private folder as `HOME`**, which no other node opens: the sign-in and the history of the sessions are kept there, in `.pappai-codex/NODE_ID`. For example, with the file keys `code` (`/pkgs`, `R`) and `home` (a folder of its own, `RW`):

```json
{"vars": {"HOME": [{"$key": "home"}]}}
```

Then configure and start it:

```sh
pappai setup APP -- node /workspace/pkgs/node_modules/@flinbein/pappai-app-codex/bin/setup.mjs
pappai call APP '$.lifecycle.start'
```

To update, install the new version, run `setup.mjs` again and restart the APP. The sign-in and the sessions stay. A clone of the APP starts without them.

## The main APP and its profiles

One APP, the **main** one, signs in and holds the sessions. **Profiles** are more APPs from the same package. Each has its own callers, MCP connections and default settings and uses the account of the main APP through a lease. A profile sees only its own sessions. One APP alone is enough if you need no profiles.

### Sign in

The main APP needs these permissions:

```json
[{"network": true}, {"node": ".", "events": ["agent.status.changed", "account.**"]}, {"node": "PROFILE_APP", "lease": true}]
```

The last one is needed for each profile. Then:

```sh
pappai call MAIN_APP codex.login.start
```

Open `url`, enter `userCode` and wait until `agent.status` shows `"state": "ok"`. `codex.logout` signs out; the sessions stay.

### Add a profile

1. Install a second APP the same way, with a `HOME` of its own and the permission `{"node": "MAIN_APP", "lease": true}`.
2. As the owner of the main APP, lend it the account:

   ```sh
   pappai call 'MAIN_APP/+' '$.new.lease' '{"name": "profile", "to": ["PROFILE_APP"], "rpc": [{"node": "MAIN_APP", "methods": "account.**", "events": ["agent.status.changed", "account.**"]}]}'
   ```

3. Give the ID of the lease to the profile:

   ```sh
   pappai call PROFILE_APP agent.config.set '{"config": {"account": {"lease": "LEASE_ID"}}}'
   ```

The answer lists `warnings` about missing permissions. A profile that signs in with `codex.login.start` stops using the main APP.

### Configuration

`agent.config.set` replaces the whole configuration:

| Field | Meaning |
| --- | --- |
| `account` | `"self"` or `{"lease": "LEASE_ID"}` |
| `mcp` | MCP connections for the agent: `[{"node": "MCP_APP", "tools": {"readOnly": true}}]`, see [pappai-app-mcp](https://github.com/flinbein/pappai-app-mcp). This APP needs `{"node": "MCP_APP", "methods": "mcp.use"}` for each |
| `pappai` | Give the agent the pappai tools, with the rights of its lease. `true` by default |
| `imagegen` | Let the agents of this APP generate images, and serve `codex.imagegen`. `true` by default. The main APP and each profile have a switch of their own |
| `defaults` | Settings of new sessions, and `strict`: fail when an MCP connection is not available |
| `limits` | Main APP only: `maxSessionSize` (`"200MB"`), `maxActiveTurns` (4) |

## Work with sessions

A caller needs `{"node": "APP", "methods": "agent.**", "events": "agent.**", "lease": true}`. First it lends the APP the files and rights that the agent may use:

```sh
pappai call 'CALLER/+' '$.new.lease' '{"name": "session", "to": ["APP"], "delegate": 1, "exec": true, "files": true, "rpc": []}'
pappai call APP agent.session.create '{"lease": "LEASE_ID", "settings": {"cwd": "/workspace/project"}}'
pappai call APP agent.session.run '{"session": "SESSION_ID", "input": "Fix the failing test"}'
```

- **Set `cwd`.** Without it the agent starts in `/tmp` and loads no instructions or skills: a lease may open several folders, and none of them is the project by itself.
- `agent.session.send` does not wait. While a turn runs, the message joins it. The events `agent.session.turn` and `agent.session.turn.output` report the end.
- `agent.session.history` reads messages and actions in pages. It shows which tools ran, not their output.
- `agent.execute` runs one task in a session that is deleted afterwards. Without a lease the agent only answers: it has no files and cannot run commands.
- Closing the lease deletes the session; suspending it stops the turn and keeps the session.

`pappai help APP --doc` describes every method.

## In the terminal

`agent.terminal` opens a session in the terminal program of Codex: a new one on a lease, or an existing one.

```sh
pappai call APP agent.terminal '{"lease": "LEASE_ID", "cwd": "/workspace/project"}' --tty
pappai call APP agent.terminal '{"session": "SESSION_ID"}' --tty
```

It is the same session as in the methods: messages from both appear in one place, in every open window. A turn goes on when the window closes. The program runs in the sandbox of the lease, so `@` finds the files of the lease, and `!` commands do not run: ask the agent.

- `/new` and `/fork` make sessions on the same lease, `/resume` opens the other sessions of that lease.
- `/model` changes the model of this session only.
- When it ends, Codex prints `codex resume SESSION_ID`. Here pass this ID to `agent.terminal`.
- The images of one message may take 40 MB together, each up to 20 MB.
- The window closes when the main APP stops or changes its account.
- Images appear in a terminal that supports SIXEL, such as the one of the pappai panel, after `Ctrl+T`.
- `/status` shows the e-mail address and the plan of the account.

A new session needs `exec` and, in a profile, `delegate` of at least 1 in its lease. The terminal needs a pappai built from its `master` of 27 December 2026 or later, and for images a panel of 0.2.62 or later.

## Images

Agents have the tool `imagegen`. It draws from a description and up to five reference images and saves a PNG, reading and writing with the lease of the session; the agent gets the path and the size. A change of `imagegen` in the configuration counts from the next turn, also in existing sessions.

Other callers use `codex.imagegen` of the main APP or of a profile and lend the files with the call:

```sh
pappai call APP codex.imagegen '{"prompt": "The cat of image 1 as a stamp", "references": ["/workspace/project/cat.png"], "out": "/workspace/project/stamp.png"}' --write /workspace/project
pappai call APP codex.imagegen '{"prompt": "A red cube"}' > cube.png
```

A path that does not exist cannot be lent, so for a new file lend its folder, also in `/tmp`: a `/tmp` that is not lent is refused. The caller needs the permission `{"node": "APP", "methods": "codex.imagegen"}`.

An image uses the limits of the subscription and counts as a running turn: with `maxActiveTurns` of 1 an agent cannot draw during its own turn. It is a PNG whose size the generator chooses.

## Who gets which rights

- **Whoever may call the sessions of an APP uses the rights of every lease in them**, because a message is carried out with the lease of its session. Give different callers different profiles.
- **Whoever may call a profile uses its MCP connections.** The lease of the caller does not limit them.
- **Whoever may call `agent.status`, also of a profile, sees the e-mail address and the plan of the account.**
- The owner of the main APP can read and continue the sessions of all its profiles.
- The agent cannot read the sign-in, the history of other sessions or the files of the APP. It has a network only if the lease has one.

## Instructions and skills

With `cwd` set, the agent loads instructions and skills from the root of the repository down to `cwd`, with the rights of the lease. Codex and Claude share the format:

| | Codex | Claude Code |
| --- | --- | --- |
| Instructions | `AGENTS.md`, or `CLAUDE.md` where it is missing | `CLAUDE.md` |
| Skills | `.agents/skills`, and here also `.claude/skills` | `.claude/skills` |
| A skill | a folder with `SKILL.md` (`name` and `description` in its header) | the same |

So keep one `AGENTS.md`, a `CLAUDE.md` with the line `@AGENTS.md` for Claude, and skills in one of the two folders. Of skills with the same folder name the one nearest to `cwd` is used, and in one place `.agents/skills` wins.

- `"project": {"instructions": false, "skills": false}` turns either off. `"skills": ["/path"]` adds folders.
- The list of skills is made when the session is created. A skill that is added later appears in new sessions.
- Settings, hooks and MCP servers in `.codex` of the project are not loaded: they would run beside the sign-in.

## Limits

- The forms in a terminal (`agent.setup`, `agent.console`) are planned.
- The terminal has no plan mode, does not edit earlier messages and signs nobody in or out.
- Sub-agents, plugins and the connectors of ChatGPT are off.
- When the APP restarts, a running turn ends as `failed` with `the app restarted`. The session goes on with the next message.
- Codex keeps a `.codex` folder in the `HOME` of the lease. It is gone with the sandbox unless the lease opens that folder for writing.
- A deleted session that was forked leaves its file in the private folder until the last fork is deleted.

## Develop

`sh test/run.sh` runs the tests with the real Codex in Docker and a stand-in for OpenAI. `sh test/linux/run.sh PAPPAI_SOURCE` installs the packages in the controller's image and tests them in the real sandboxes; with `timing` it measures the methods. Both need `pappai-agent-kit` next to this folder. [Decisions](docs/dev/README.md) and [timings](docs/dev/timing.md) are in `docs/dev`.
