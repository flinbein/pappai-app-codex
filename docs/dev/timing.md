# Timings

Measured on 2026-12-26 by `sh test/linux/run.sh PAPPAI_SOURCE timing`: Codex 0.180.0, Docker on a desktop computer, a stand-in instead of OpenAI, folders in memory. The long session has 400 turns and 7.4 MiB, with ten short ones beside it. All numbers are milliseconds.

## Reads

Median / p95 of 30 calls. The base is `agent.config.get`, a method that reads nothing: the price of a call in pappai.

| Method | Loaded, main | Loaded, profile | During another turn, main | During another turn, profile | After a restart, main | After a restart, profile |
|---|---:|---:|---:|---:|---:|---:|
| agent.config.get (base) | 2.3 / 3.5 | 2.2 / 2.6 | 2.2 / 3.9 | 2.2 / 2.7 | 2.2 / 2.6 | 2.2 / 2.6 |
| session.list | 3.0 / 4.8 | 5.3 / 7.3 | 2.5 / 2.9 | 5.4 / 7.0 | 2.5 / 3.2 | 5.5 / 7.5 |
| session.get | 2.9 / 3.6 | 5.9 / 7.9 | 2.3 / 3.2 | 5.3 / 7.0 | 2.3 / 3.0 | 5.2 / 7.4 |
| session.history, end | 11.8 / 13.7 | 15.4 / 17.7 | 10.7 / 12.6 | 15.7 / 18.5 | 12.3 / 14.6 | 16.3 / 19.4 |
| session.history, start | 19.6 / 23.2 | 22.4 / 27.5 | 18.2 / 22.9 | 22.2 / 25.3 | 20.2 / 21.6 | 24.1 / 27.5 |
| session.history, next page | 11.6 / 14.1 | 15.5 / 18.7 | 10.7 / 14.1 | 15.6 / 18.9 | 12.0 / 13.6 | 16.4 / 19.5 |
| session.turn.get | 6.5 / 8.9 | 9.5 / 11.8 | 6.2 / 7.0 | 9.5 / 11.2 | 7.1 / 8.1 | 10.3 / 12.5 |
| the first history |  |  | 13.5 / 13.5 | 16.3 / 16.3 | 29.8 / 29.8 | 19.6 / 19.6 |

A call through a profile costs 3 to 4 ms more: the check of the lease in the main APP and the second call. The rest is Codex reading the history from the file. A session that is not loaded reads as fast as a loaded one.

## Writes

Median / p95 of 5 calls. `send` answers when the turn has started. The first one also waits for the sandbox of the session.

| Method | Main | Profile |
|---|---:|---:|
| session.create | 312.0 / 318.4 | 320.8 / 323.9 |
| session.send, first | 60.4 / 64.0 | 63.8 / 66.3 |
| session.send, next | 11.3 / 12.2 | 15.2 / 16.5 |
| session.delete | 31.9 / 39.3 | 39.1 / 40.2 |
| session.send, long session after a restart (once) | 194.9 | |

## On a server

A probe on a small server on 2026-12-26 with a real sign-in, one short session, median / p95 of 30 calls:

| Method | Main | Profile |
|---|---:|---:|
| agent.config.get (base) | 14.1 / 31.3 | 16.1 / 42.7 |
| session.list | 15.5 / 22.2 | 36.0 / 159.2 |
| session.get | 14.1 / 23.6 | 31.9 / 54.3 |
| session.history, end | 48.3 / 150.8 | 43.5 / 115.5 |

Measured once, through the profile: a fork took 1.4 s, a deletion 0.4 s, `agent.execute` with a one-word answer 3.5 s and a handoff 12 s.

## Limits

The test fails when the median of a read is over the base + 100 ms, or `create` or `send` takes over a second. With a `thread/resume` put before the read, on purpose, the history took 330 ms, so the limit catches a read that loads the session. In pappai v1 such a read took 5.7 s, because it started an app-server, and 23.6 ms once it did not.
