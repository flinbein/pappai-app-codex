# How it works

The main APP has one persistent process, `src/main.mjs`, with one `codex app-server` for all sessions. The commands of an agent run elsewhere, in `codex exec-server` inside the sandbox of the session's lease. `agent.*`, the configuration and profiles come from `@flinbein/pappai-agent-kit/agent`; this package adds the backend (`src/backend.mjs`).

| File | Task |
| --- | --- |
| `server.mjs`, `account.mjs` | the app-server, its settings and the sign-in |
| `provider.mjs` | another provider: keys, models, the catalogue for Codex |
| `exec-bridge.mjs` | the working environment of a session |
| `mcp-gateway.mjs` | the MCP connections of a session |
| `images.mjs`, `image-server.mjs`, `imagegen.mjs` | drawing; the tool of the agents; the methods for other callers |
| `terminal/launch.mjs`, `terminal/main.mjs` | the terminal program in the sandbox of a lease; the process of one call |
| `tui-filter.mjs` | what the terminal program of Codex may ask |
| `project.mjs`, `instructions.mjs` | instructions and skills |
| `sessions.mjs`, `read.mjs`, `history.mjs` | turns; reads without loading a session |

## Decisions

**The local environment of Codex is off** (`CODEX_EXEC_SERVER_URL=none`). Otherwise a command could run in the main APP, beside `auth.json`. A session without an environment has nowhere to run commands.

**Another provider is a `model_provider` of its own in Codex, always with the ID `custom`.** With the address of the built-in one changed instead, Codex tries a web socket for ten seconds at each session and compacts through a call that only OpenAI has. Codex writes the ID into every thread and refuses to go on at another one, so the ID must never change, and `agent.config.set` refuses a new address while something belongs to the old one.

**The catalogue of models is written by us at every start of Codex**, from an entry of the installed Codex with the ID, window, efforts and kinds of input of each model in it. Without a catalogue Codex does not know the window and lists the models of OpenAI. 500 models cost 0.3 s at the start and 20 MB. Codex reads it only when it starts; other models in the configuration therefore go through a switch of the account in use to itself, which waits for the turns.

**A key is checked with an empty request to `/responses`**, not with the list of models: that of OpenRouter answers without any key. An empty request costs nothing, is refused with 401 for a wrong key and with 400 for a good one, and with 404 where there is no Responses API.

**Codex gets the key in a variable, never in an argument**, which every process beside it could read. Commands run in the sandbox of a lease and see neither. A provider may repeat the key in an error, so `server.mjs` masks the known keys in every line of Codex before it is parsed, also as JSON may write them (`\/`, `\u002f`). A key is known only once a provider has accepted it: otherwise a word pasted by mistake would vanish from all answers.

**The file of a key also names the address it was checked at**, and so does the list of models. With another address in the configuration neither counts, so a key cannot go to a provider that it is not for. In the kit a change of the provider and a new key take turns.

**A key of OpenAI goes through the sign-in of Codex** in a folder of its own and is moved like a subscription. A new key of the account in use waits in that folder, and the switch to itself puts it in place.

**One exec-server for each loaded session, behind an address that never changes.** Codex wants a web socket and the process speaks on stdio, so a bridge on 127.0.0.1 stands between them, closed by a token. Codex reconnects to the same address by itself, but only once after a process was lost, for example when the owner of the lease restarts: the new process does not know the old connection. So a turn that finds no connection registers the environment again; a thread whose address is dead hangs. The process starts before a turn and ends after ten idle minutes. A turn starts only after `environment/info` has answered: until then Codex may tell the model that its environment is still reconnecting.

**`thread/start` gets no environment, every `turn/start` does.** The process is tagged with the ID of the session, which does not exist before `thread/start`; that call would wait five seconds for it.

**MCP goes over HTTP on 127.0.0.1**, not stdio. Codex starts stdio servers in the environment of the session, where neither the program nor the rights of the profile are. The main APP holds the connections, closed by a token for each session, and reconnects them.

**The connections need their own lease.** A profile lends the main APP `mcp.use` in a separate lease. `account.*` refuses `mcp` without it: the main APP would use its own rights for a profile.

**Reads never load a session.** Titles, times and the running turn are in an SQLite index. History comes from `thread/items/list` and `thread/turns/list`, which read the file. See [timings](timing.md).

**A cursor of the history is a place beside an item**, not the cursor of Codex, which skips an item when the direction changes.

**A session gets a name when it is created.** Codex writes a thread without a name only with its first turn, and a restart would lose it. Codex also forgets the instructions of a thread that has had no turn, so they are given again when it is loaded.

**`features.omit_skill_descriptions` is off.** Codex 0.180 otherwise lists skills by name only, and the model cannot choose one.

**`AGENTS.md` and skills in the private folder of Codex count for every session.** Codex has no switch for them. Nothing but the owner writes there.

**Every image has a hidden session of its own.** Codex has a generator, but only a model can start it, and the picture would stay in its session as base64. So an ephemeral thread runs a fixed script that takes the prompt from the APP and gives the picture back to it; the model sees neither. The prompt is handed out only after the raw call of the model has shown the script unchanged. The turn is interrupted once the picture is here. `generated_images` is deleted each time and at the start.

The references are images in the message of the hidden session, and the generator takes the last ones of the session (`num_last_images_to_include`). It reads `referenced_image_paths` only in the environment of a thread (Codex 0.180), and an environment in the main APP would give the model a shell there. So that model sees the references, but not the prompt. No test has the real generator: check a new Codex with an image from a reference.

**The image tool is an MCP server inside the gateway**, not a dynamic tool: dynamic tools are fixed when a thread is made, and the switch in the configuration must count for existing sessions. The name `images` is reserved like `pappai`; a foreign server of that name becomes `images_2`, and where a session already has a foreign `images`, ours is the one that gives way.

**A profile reads and writes the files of `codex.imagegen` itself** and sends the main APP their bytes with `account.imagegen`: the lease of a call cannot be passed on. The switch of the main APP does not count for its profiles.

**The terminal of Codex talks to a filter, never to the app-server.** The program runs in the sandbox of the lease, so its messages may be forged. `tui-filter.mjs` answers only the requests that it lists, only for sessions with the lease and the owner of its window, and copies parameters by name. Turns go through `Sessions` like those of other callers. The app-server would read a `localImage` from the disk of the main APP, so the filter reads it with the lease and sends the bytes. `fs/readFile`, with which the side pane opens a link, is answered the same way, up to 20 MB. Cursors of the history name a session too and are checked.

A program that has gone wrong must not take the memory of the main APP, which holds every session. The filter sends one message at a time, with at most 40 MB of images read for it; it stops listening while 64 MB or 64 requests wait for an answer, closes a connection that leaves 64 MB unread, and takes eight connections.

**What the terminal needs to be told** (Codex 0.180): an environment named `local`, else it shows no images and reads no files; the same rights in every answer, else it refuses `/fork`; an answer and a failed turn for `!command`, since an error ends it and silence lets it wait for ever; no parents in `thread/list`, else it takes the sessions for sub-agents. After the first message it starts an ephemeral thread to think up a title; the filter refuses it, and the terminal takes the title from the message.

**A compaction names its turn before it answers.** Codex answers `thread/compact/start` first and starts the turn a moment later. A message in between would meet a turn that nobody knows, so `agent.session.compact` waits for its beginning.

**A lost model is replaced before the turn, not after it.** Callers know a turn by its ID, so a second turn after a failed one would be a result that nobody waits for, and a caller that tries again would do the work twice. `Sessions` compares the model with `model/list`, kept for five minutes and until the account changes. Without a list or a default in it the chosen model stays. A model that is listed and refused (`modelNotFound`) counts as lost for an hour.

**Hidden models are shown by the filter** (`models.mjs`). The terminal drops what is `hidden` from `/model` and refuses it by name, so `model/list` answers without the mark and without `upgrade`, which would ask at every start to leave the model. Two names have rules of their own in the terminal. In a session with `gpt-reserve` it offers no other model until the limits are back, and choosing it from the list does nothing; a name with `codex-auto-` changes the first page of the list. So the window knows them as `reserve` and `auto-review`, and the filter translates both ways. When the limits end, the terminal may go to `gpt-reserve` by itself; that session keeps the real name in this window, by which the terminal finds the way back. Models with a `modelSpecialty` stay as Codex gives them.

**The terminal takes the filter for its own daemon.** Only then does it read files and show images itself. It recognises one by a link in `CODEX_HOME` to a socket named by the hash of the link's path, in `/tmp/codex-daemon-UID`. The main APP prepares both folders in its own `/tmp` and lends them to the one process with `--forward-holder`, so no other process of the lease sees the socket: there `/tmp/codex-daemon-0` is empty.

The program can write anything into the folder of its window, a directory without rights included. So a child process removes it, after giving itself the rights, and a failure is only logged: `rmSync` once stopped the account for every profile. `rm` and `chmod` follow no link out of the folder. A start removes what an APP that died has left. When the account changes, `stop` of the backend closes the windows first.

**A session without a lease works with what its window lends.** The index holds no lease for it; `Sessions.lend` notes the one of the window and `takeBack` ends the turn, unloads the session and forgets the lease, so the next window starts a new environment. One window at a time has such a session: two would run the messages of one person with the rights of the other. A message checks that its window is still open after its pictures are read, and a new window waits until the last one is gone. The lease of a session is never replaced by a lent one: other callers rely on it.

**The form decides nothing about rights.** Everything on its pages belongs to whoever may call `codex.terminal`. The requests are in `center.mjs` and `visit.mjs` of the kit, in the persistent process; nodes, folders and tools are read through the lease of the call. The APP shares its account with a lease of its own, because through a lease nobody creates leases.

**A sign-in lives in the process, not in the form.** `Account.signIn` keeps the address and the code, so every open form shows them and the form may be closed meanwhile. Codex reports the end of a sign-in also after it was cancelled or started again; only the last `loginId` counts. A profile starts Codex for the sign-in alone, and keeps the account of the main APP until it has succeeded.

**Several accounts share one Codex.** `CODEX_HOME` holds the sign-in beside the sessions, so a switch stops the server, renames `auth.json` into `logins/ID/codex` and the other one out of there, and starts again. The files are never read here. `accounts.json` says `moving` before the first rename, and the start finishes what an APP that died has left. Somebody signs in or out of an account that is not in use with a second `app-server`, whose home is that folder. `Accounts` and `Gate` of the kit do the waiting: a new turn waits before the queue of its session, or `delete` and messages to the running turn would wait too. An image that an agent draws in its turn passes, because the switch waits for that turn. The wait ends after four minutes; that also frees an agent that starts a turn here from its own turn.

**Tests sign in with a key that is not real.** With a ChatGPT sign-in Codex 0.180 asks OpenAI at `account/read`, and without a network that takes 15 seconds and fails.

**The settings of the terminal program are not kept.** `/title`, `/theme` and `/statusline` write into the `config.toml` of the window, which goes with it. To keep them, the APP would have to take over a file that the sandbox of a lease has written.

**Leaving in the first five seconds takes until they are over** when the lease has no network. At its start Codex asks GitHub for announcements, probably the cause; no setting turns it off.

**Tests cannot reach the real generator.** It belongs to OpenAI and a stand-in for the model does not get it, so the tests add a tool of the same name (`test/fake-generator.mjs`). Check a new version of Codex with a real subscription.

**The version of Codex is fixed** in `package.json`: much of the above depends on the experimental interface of the app-server. Run all tests before changing it.

**An import writes a session file, it does not inject items.** `thread/inject_items` gives them to the model but shows people nothing, so the APP starts a thread, takes the first line of its file, writes a new file under another ID beside it, resumes that one and deletes the first. A fork of the written file would work too, but Codex keeps the source of a fork for as long as the fork lives.

- Every line needs an `ordinal`, from 0 without gaps. Without them Codex loses the history and says nothing.
- The model gets the `response_item`s and people the `item_completed`s of the same turn, so a history writes both. A `call_id` must be unique in the session: DeepSeek refuses a repeated one.
- **Only the conversation leaves a file and enters one.** Codex also writes the instructions, the environment and the settings of a thread into it. With them it takes the thread as told already, and the new instructions never reach the model. The same lines hide in the `replacement_history` of a compaction.
- The instructions of an imported session enter its history with the first turn. Until then `state.untold` makes every resume and fork bring them, also when Codex went away in that turn. A copy that ends in the imported part (`state.imported` is its last turn) begins without them again.
- OpenAI encrypts the summary of a compaction. Such a session has no `history`, because its beginning would be missing without a word.
- An import with the lease of a window gives it back at once (`takeBack`): the form only lists the new session, and another window must be able to open it.
- A fork has only its own lines and the place in its source, so an export reads the chain of files.
