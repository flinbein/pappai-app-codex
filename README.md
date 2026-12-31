# pappai-app-codex

A [pappai](https://github.com/flinbein/pappai) APP that runs [Codex](https://github.com/openai/codex) sessions with a ChatGPT subscription, an API key or [another provider](#another-provider) for people and other APPs. The agent works in the sandbox of a lease that its caller gives: it sees the files, processes and network of that lease and never the sign-in.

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

One APP, the **main** one, signs in and holds the sessions. **Profiles** are more APPs from the same package. Update the main APP and its profiles together. Each has its own callers, MCP connections and default settings and uses the account of the main APP through a lease. A profile sees only its own sessions. One APP alone is enough if you need no profiles.

### Sign in

The main APP needs these permissions:

```json
[{"network": true}, {"node": ".", "events": ["agent.status.changed", "account.**"]}, {"node": "PROFILE_APP", "lease": true}]
```

The last one is needed for each profile. Then open [`codex.terminal`](#in-the-terminal) of the main APP. Without a sign-in it opens on the page **Account**: choose **Sign in**, open the address and enter the code. The page notices the end by itself. **Sign out** keeps the sessions.

A running APP gets no network from a new permission: after you allow `{"network": true}`, restart it. Until then **Sign in** says that Codex has no network.

For scripts: `codex.accounts.login` gives `url` and `userCode`, and `agent.status` shows `"state": "ok"` at the end.

### Several accounts

The APP can be signed in with several ChatGPT accounts and works with one of them. Its sessions, its profiles and their callers all use the one that is selected, and every session goes on with it. A session whose model the new account does not have works with the default one.

On the page **Account**, **Add an account** signs in to one more while the present one goes on working. **Use** selects an account, **Sign out** leaves only that one. The methods do the same:

```sh
pappai call APP codex.accounts.list
pappai call APP codex.accounts.login
pappai call APP codex.accounts.select '{"account": "ID_OR_EMAIL"}'
pappai call APP codex.accounts.logout '{"account": "ID_OR_EMAIL"}'
```

- **A switch waits for the turns that run**, then Codex restarts, which takes a few seconds. `select` answers `{"state": "waiting", "turns": 2}`, and `codex.accounts.list` shows `switching` until it is done. A message to a running turn still joins it; new turns and images wait and run with the new account.
- **Switch now**, or `"interrupt": true`, interrupts the running turns instead. **Stay**, or selecting the present account, takes the switch back.
- A new turn waits up to four minutes and then fails with `agent.busy`. It is dropped when its caller leaves, or with `agent.session.interrupt`.
- The APP never switches by itself, also not when the limits of an account are used up.

**An API key of OpenAI** can stand beside the subscriptions: **Add an API key**, or `codex.accounts.login` with `key`. Its turns are paid apart from a subscription.

Each account may have a model and an effort of its own, for sessions that choose none: **Model…** on the page **Account**, or

```sh
pappai call APP codex.accounts.settings '{"account": "ID_OR_EMAIL", "model": "gpt-5.5", "effort": "high"}'
```

A turn takes the model of its session, else that of the account in use, else the default of Codex. `agent.session.run`, `agent.session.turn.get` and the event `agent.session.turn.output` name it in `model`.

### Another provider

An APP can work with any provider that offers the **Responses API** with tools, such as [DeepSeek](https://api-docs.deepseek.com) or [OpenRouter](https://openrouter.ai/docs). All its accounts and sessions belong to that provider; for OpenAI beside it, install a second APP.

In `codex.terminal` of an APP without an account (press **Sign out** or, in a profile, **Disconnect** first), choose **Use another provider** on the page **Account**, type the address and the key and choose a model. Or with methods:

```sh
pappai call APP agent.config.set '{"config": {"account": "self", "provider": {"baseUrl": "https://api.deepseek.com"}}}'
pappai call APP codex.accounts.login '{"key": "KEY", "model": "deepseek-flash"}'
```

The address is what stands before `/responses`: `https://api.deepseek.com`, `https://openrouter.ai/api/v1`. A key in a command stays in the history of the shell; the terminal shows only dots.

- **Every message, and what the agent reads and prints, goes to this provider**, and its prices apply.
- An account is a key with a model. Several keys [change places](#several-accounts) like other accounts. A key that the provider refuses makes the account `expired`: **Replace the key**, or `codex.accounts.login` with `account` and the new `key`.
- The key is stored in the `HOME` of the APP. No method gives it back, and the agents cannot read it.
- The models come from the provider's own list, without those that are known to lack tools or text. When the list says too little, `provider.models` adds to it or corrects it: `[{"id": "my-model", "window": 200000, "efforts": ["low", "high"], "images": true}]`. A model whose window nobody tells gets 128K tokens.
- The provider can be changed only while the APP has neither sessions nor accounts, else the answer is `provider_in_use`: Codex cannot go on with a session at another provider. To keep one, [move it](#move-a-session-to-another-app) to an APP with that provider. Then **Back to OpenAI** on the page **Account** also takes it away.
- Images and the web search of Codex work only with OpenAI and are off.

### Add a profile

1. Install a second APP the same way, with a `HOME` of its own and the permission `{"node": "MAIN_APP", "lease": true}`.
2. In `codex.terminal` of the main APP, open **Account**, choose **Share with an APP…** and the profile. The button is there only while the main APP is signed in itself.
3. In `codex.terminal` of the profile, open **Account**, choose **Show the accounts** and the main APP.

The main APP shares the account with a lease of its own. **Stop** on the same page closes it, which deletes all sessions of that profile. **Disconnect** on the page **Account** of a profile leaves the account of the main APP. The profile can then sign in itself, also at [another provider](#another-provider), or use an account that is shared with it. Its earlier sessions stay with the main APP and are back when the profile uses that account again.

Without a terminal, create the lease as the owner of the main APP and give its ID to the profile; the answer lists `warnings` about missing permissions:

   ```sh
   pappai call 'MAIN_APP/+' '$.new.lease' '{"name": "profile", "to": ["PROFILE_APP"], "rpc": [{"node": "MAIN_APP", "methods": "account.**", "events": ["agent.status.changed", "account.**"]}]}'
   pappai call PROFILE_APP agent.config.set '{"config": {"account": {"lease": "LEASE_ID"}}}'
   ```

### Configuration

The pages **Connections**, **Settings** and **Limits** of `codex.terminal` change the configuration; `Ctrl+S` saves all of them. The model, effort, instructions, folder, project and skills are for new sessions; a session that exists keeps its own. Connections, `pappai` and `imagegen` count from the next turn, also in existing sessions, and limits at once. When somebody else has changed the configuration meanwhile, the form takes the new values in and keeps yours.

`agent.config.set` replaces the whole configuration:

| Field | Meaning |
| --- | --- |
| `account` | `"self"` or `{"lease": "LEASE_ID"}` |
| `mcp` | MCP connections for the agent: `[{"node": "MCP_APP", "tools": {"readOnly": true}}]`, see [pappai-app-mcp](https://github.com/flinbein/pappai-app-mcp). This APP needs `{"node": "MCP_APP", "methods": "mcp.use"}` for each |
| `pappai` | Give the agent the pappai tools, with the rights of its lease. `true` by default |
| `imagegen` | Let the agents of this APP generate images, and serve `codex.imagegen`. `true` by default. The main APP and each profile have a switch of their own |
| `provider` | Main APP only: [another provider](#another-provider), `{"baseUrl": "https://…", "name": …, "models": …}`. OpenAI without it |
| `defaults` | Settings of new sessions, and `strict`: fail when an MCP connection is not available |
| `limits` | Main APP only: `maxSessionSize` (`"200MB"`), `maxActiveTurns` (4), `unboundDays` (30): a session without a lease of its own is deleted after so many days without use |

### A model that the account does not have

OpenAI may take a model away, and another account may have other models. A session with such a model works with the model that is set for the account, else with the default one, and with the default effort when that model does not know the chosen one. The choice stays: once the account has the model again, the session goes back to it. A session without a choice moves to the default model of the account for good, unless the account has a model of its own: that one counts only as long as the account is in use. At another provider there is no default: when the model of the account is gone, turns fail with `model_not_found` until you choose another one.

The first answer of `agent.session.send` after the change says so in `warnings`, the terminal shows it, and `agent.session.get` gives the model in `usedModel`. When Codex still lists a model and refuses it, that one turn fails, and the next one uses the default model.

### Hidden models

Codex keeps some models of the account out of its list, mostly older ones. Here they are at the end of the list in **Settings** and in `/model`, marked "Hidden by Codex"; `agent.models` gives them with `"hidden": true`. OpenAI decides whether the account may use one.

In `/model` two of them have a shorter name, for example `/model reserve`: `gpt-reserve` is `reserve` and `codex-auto-review` is `auto-review`. Everywhere else use the real name:

```sh
pappai call APP agent.session.settings.set '{"session": "SESSION", "settings": {"model": "gpt-reserve"}}'
```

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

### Move a session to another APP

A session can go to another APP that runs agents, such as [pappai-app-claude](https://github.com/flinbein/pappai-app-claude), or to one with another account:

```sh
pappai call APP agent.session.export '{"session": "SESSION_ID"}'
pappai call APP agent.session.export '{"session": "SESSION_ID", "format": "FORMAT"}' --stdout |
  pappai call OTHER_APP agent.session.import '{"lease": "LEASE_ID", "settings": {"cwd": "/workspace/project"}}' --stdin
```

Without `format` nothing is moved: the answer has the formats of this session, the best first, with their size and what each one loses. `agent.status` of the other APP says in `transfer.takes` what it can read.

| Format | Between | What the new session does not get |
| --- | --- | --- |
| `codex/openai` | Codex APPs with the same provider; another one has its address there, such as `codex/api.deepseek.com` | The instructions |
| `history` | All agents | The instructions, the reasoning and the images. After a compaction it begins with the summary |

- The new session has the lease, settings, instructions and MCP connections of its new place, and no access to the old folder. Give it a lease that opens the same files if it has to go on with them.
- The old session stays. Delete it when the new one works.
- **A package holds everything that the session has read**, also the output of commands and the contents of files. Whoever gets it, and the provider of the new agent, can read all of that.
- The answer is `agent.busy` while a turn runs, and `agent.session_too_large` when the new session would be larger than `limits.maxSessionSize`. An import that is cut leaves nothing.
- `codex.sessions.list` and `codex.sessions.export` do the same for every session of the APP, also those of its terminal. Allow them only to those who may use `codex.terminal`.
- In the terminal the page [Import](#import-a-session-in-the-terminal) does all of this.

## In the terminal

`codex.terminal` is the central place of the APP:

| Page | What it is for |
| --- | --- |
| Sessions, New session | Go on with a session or start one |
| Import | Go on with a session of another agent APP |
| Account | Sign in or out, use the account of another APP, share this one with a profile |
| Connections | The MCP servers of the agent and which of their tools it gets |
| Settings | Model, effort, instructions, folder, skills, images, pappai tools |
| Limits | Only with an account of its own: size, turns, retention |

A dot marks a page where something is missing. The form reads the tree of nodes, folders and tools with what you lend to the call; without a lease it sees what the APP sees, and IDs and paths can always be typed. It changes no permissions, but names the rule that is missing.

The chosen session opens in the terminal program of Codex; when you leave it with `/quit`, the list comes back.

```sh
pappai call APP codex.terminal --lease '{"files": true, "rpc": true, "exec": true, "delegate": 1}' --tty
```

In the pappai panel, open the method and choose **Run with your permissions**. It needs the permission `{"node": "APP", "methods": "codex.terminal", "lease": true}`.

| Started | A new session | Sessions in the list |
| --- | --- | --- |
| With a lease for the call, as above | Has no lease of its own. The agent works with what the call lends, while the window is open | All open |
| Without it | Needs one of your lasting leases and keeps it for good | Only those with a lease of their own open |

- **A session without a lease of its own** opens again from any call that lends one, also in another folder. `agent.session.*` does not see it. When the window closes, its turn and its processes end.
- **A session with its own lease** works with that lease, whoever opens it. It is the same session as in the methods: messages from both appear in every open window, and a turn goes on when the window closes.
- The folder is filled in with the last one of the session, `defaults.cwd`, or the `HOME` of whoever lends, the first that the lease opens.

The program runs in the sandbox of the lease, so `@` finds the files of the lease, and `!` commands do not run: ask the agent.

- `/new` and `/fork` make sessions with the same rights, `/resume` opens the other sessions with these rights.
- `/model` changes the model of this session only, also to one that Codex [hides](#hidden-models), `/rename` its title.
- `/title`, `/theme` and other settings of the program last until the window closes.
- The images of one message may take 40 MB together, each up to 20 MB.
- The program ends when the main APP stops or changes its account.
- Images appear in a terminal that supports SIXEL, such as the one of the pappai panel, after `Ctrl+T`.
- `/status` shows the e-mail address and the plan of the account.

A lease needs `exec` and, in a profile, `delegate` of at least 1. The terminal needs a pappai built from its `master` of 28 December 2026 or later, and for images a panel of 0.2.62 or later.

### Import a session in the terminal

The page **Import** brings a session of another agent APP here. Choose the APP and the session; the page then says what goes over, what stays behind, how large it is, and with which model and provider it goes on. When it goes to another provider, a warning says so. The best format is chosen, and **What goes over** can lower it to the history. When a format is refused, the form asks before it takes the next one.

- The other APP is read with what you lend, so start the method with **Run with your permissions**. You need `agent.status` there and either its `NAME.sessions.**`, such as `claude.sessions.**`, for all its sessions or `agent.session.*` for your own. An APP is listed only if you may discover it.
- The imported session has no lease of its own, as every new session of such a window. For one with a lasting lease use `agent.session.import`.
- The old session stays. It cannot be read while a turn runs or, in Claude, while it is open in a window.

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

- **`agent.session.*` works only with your own sessions**: those on a lease that you gave. The events of a session also reach only you and your leases. A session of somebody else looks like a missing one.
- **Whoever may call `codex.terminal` reads, continues, exports and deletes every session of the APP, each with the lease of that session, and changes its settings and account.** That includes signing out and sharing the account with another APP. Allow it to people you trust with all of it, and give others a profile of their own.
- A scheduler such as Cron that calls for you is not you and cannot write into your sessions. Let it send an event to an APP that owns the session, such as a router.
- **Whoever may call a profile uses its MCP connections.** The lease of the caller does not limit them.
- **Whoever may call `agent.status`, also of a profile, sees the e-mail address and the plan of the account.**
- `codex.terminal` of the main APP opens the sessions of all its profiles.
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

- The terminal has no plan mode, does not edit earlier messages; signing in and out is on the page Account.
- Sub-agents, plugins and the connectors of ChatGPT are off.
- When the APP restarts, a running turn ends as `failed` with `the app restarted`. The session goes on with the next message.
- Codex keeps a `.codex` folder in the `HOME` of the lease. It is gone with the sandbox unless the lease opens that folder for writing.
- A deleted session that was forked leaves its file in the private folder until the last fork is deleted.

## Develop

`sh test/run.sh` runs the tests with the real Codex in Docker and a stand-in for OpenAI. `sh test/linux/run.sh PAPPAI_SOURCE` installs the packages in the controller's image and tests them in the real sandboxes; with `timing` it measures the methods. Both need `pappai-agent-kit` next to this folder. [Decisions](docs/dev/README.md) and [timings](docs/dev/timing.md) are in `docs/dev`.
