# nsh-chaos design

## Why DST, and why this shape

Bugs in a networked app depend on timing: an answer that comes late, out of order, or not at all, during a
503 storm, while the user taps Refresh. Example-based tests rarely reach those orderings, and model checkers
(TLA+, Lean) check a model of the app that drifts from the code. Deterministic simulation testing runs the
**real code** in a world whose time, I/O and inputs come from a seed: explore many seeds, and replay any
failing seed exactly. FoundationDB and TigerBeetle (VOPR) test databases this way. nsh-chaos applies the same
approach to NSH apps.

The seam is NSH's own headless test host, `nsh/test`, which already gives the test control of what DST needs:

| DST needs | NSH provides |
|---|---|
| virtual time | `open(entry, { clock })`: a manual clock; `clock.runFor(ms)` moves it a display frame at a time, running timers, frames and animations in order |
| simulated I/O | `open(entry, { network })`: a route function answers every request (status, body, delay, error, a body that never ends) |
| the outside world | `app.setLifecycle`, `app.setNetworkState`, `app.host.send` |
| the user | `app.press`, `type`, `scroll`, `back`… |
| a watchdog for synchronous loops | the engine interrupts JS after a 2 s budget and the step rejects with "the app threw" |
| deterministic cost counters | `app.workCounts()` |

So there is no simulation host to build and no framework fork. The "Host Capability" swap the original
proposal planned to prototype already exists. nsh-chaos is a library on top of that, plus a CLI.

```
 seed ──► generateScenario ──► Scenario (JSON) ──► runScenario ──► Outcome ──► oracles ──► RunResult
           presets + config      episodes, steps      open() on a manual clock      violations, metrics, trace
                                                      route fn = simulated network
                                                      steps at their virtual times
                                                      probes + invariants each tick
                                   failing? ──► run again (reproducible?) ──► minimize (ddmin over episodes+steps)
```

- **Scenario** (`src/types.ts`): `episodes` (a fault active in `[start, end)` on a URL pattern with
  probability `p`) and `steps` (user and system actions at times). It is serializable: the replay file *is* the
  scenario. Minimization removes episodes and steps; it never changes how the remaining ones are drawn.
- **Fault decisions** are `hash(seed, episode, endpoint, nth request to that endpoint)`, not a shared random
  stream. A request's fate therefore does not change when an unrelated step is removed, which keeps
  minimization stable.
- **The tick** (50 ms) is the observation interval: after each `runFor(tick)`, the probes (`loading`/`error`/
  `ready` selectors, plus "any text at all") and the invariants are read. It is also the time resolution of
  the request log, and every time-based oracle allows one tick of slack.
- **Request attribution.** A request made in the tick a step was taken in is `cause: "step"`. The backoff oracle
  does not count those as retries, because a user's tap on Refresh says nothing about the app's retry policy.

## Oracles: generic, with stated limits

| Oracle | Basis | Known limits |
|---|---|---|
| rates | sliding 1 s window over request times, per endpoint (method + URL without query) and in total | a legitimate burst (prefetching 20 thumbnails) needs a higher limit or `target` excluding it |
| retry-backoff | a request is a retry when the last answer its endpoint gave before it was a failure (5xx, 429, error, hang); in a run of retries, the median wait must be ≥ 200 ms and the mean of retries 4–6 ≥ ×1.5 that of 1–3, unless already ≥ 5 s | interleaved chains count together; this is what the upstream sees, but it is not one chain's policy |
| max-inflight | overlap of `[t, t+delay)` over answered requests | hung requests are not counted: the test cannot see whether the app aborted them |
| loading-timeout / blank-screen | probe state each tick | `blank-screen` sees text only: an image- or canvas-only screen counts as blank, so turn it off for those apps |
| recovery | the first tick after faults stop where the app is back | apps that need a user action to recover should list it in `recoveryPresses` |
| `app-crash` / `event-loop-stall` | rejections of steps and `runFor` with "the app threw"; the 2 s budget message means a stall | a stall under 2 s is not detected |
| `render-storm` / `layout-thrash` | deterministic `app.workCounts()` deltas per tick, peak over a sliding 1 s window; layouts leave out step ticks and the window's heaviest tick, so a screen mounting once does not count | headless only (skipped cleanly on real `--target` hosts) |
| `dependency-isolation` | checks `probes.error` while only `optionalTargets` episodes are active and no core request failed | requires `optionalTargets` and `probes.error` |

## Determinism findings (1–4 measured on NSH 0.9.0, 5 on 0.11.0)

1. **The app's behavior is deterministic** given the scenario: across 3 tick sizes (50, 47 and 16 ms) × 3 seeds
   × 5 runs, the request sequence (endpoints, faults, outcomes, latencies), request count and screen states
   were identical. Static routes and function routes with fixed delays gave identical per-tick request counts
   over 36 runs.
2. **Recorded request times can differ by one tick under load.** NSH calls a route function on the test's
   event loop *asynchronously*. When a request is made near the end of a `runFor`, the call can arrive after
   `runFor` resolved, when the runner already counts the next tick. Over 5 runs of a 784-request storm, up to
   4 distinct timestamp sequences appeared. Yielding to the event loop after each tick made it worse, not
   better. Mitigations in nsh-chaos: the reproducibility signature hashes behavior, not times; every
   time-based oracle allows one tick; the route function is synchronous unless a user route returns a promise
   (an extra async hop made the drift larger).
3. **Timers due exactly on a `runFor` boundary** fire on either side of it from run to run (seen as a one-tick
   shift of one request in about 1 of 7 batches of 6 runs).
4. **`Math.random()` in the app is not seeded** (two runs of the same app printed different values), so an app
   that jitters its backoff with it behaves differently on each run. The reproducibility check reports that.
5. **Under a request storm, finding 2 can change behavior, not only timestamps.** Whether a request meets a
   fault depends on the tick it is recorded in (`t` against the episode's `[start, end)`), so a request recorded
   one tick late at a window's edge meets a different fault. `examples/retry-storm` seed 3 (no `Math.random` in
   the app) made 927 or 930 requests over 6 runs, with two signatures; the other 7 seeds were identical every
   time. Such a seed is reported `NOT reproducible`. `StubRequest.time` below would remove this too.

### What would make NSH a complete DST host

Small additions to `nsh/test` would remove findings 2–4 and expand coverage for native and WebSocket apps:

- `StubRequest.time`: the app clock's time when the app made the request. Route functions would no longer need
  to infer it, which removes finding 2.
- `clock.now()`: the manual clock's current time, readable from the test.
- `open(entry, { random: { seed } })`: seed `Math.random` and `crypto.getRandomValues` in the app's realm,
  which removes finding 4.
- A defined rule for timers due exactly at the end of `runFor` (run them, always), which removes finding 3.
- Per-process (or per-test-file) bytecode output paths under `.nsh/test/build/` for apps with native Rust `nshm`
  crates, so concurrent `nsh test` processes never race on `.nsh/test/build/1.nshc`.
- A first-class WebSocket stub in `open(entry, { network })` (analogous to HTTP route stubs) so WS frame drops,
  reordering, stalls, and reconnect storms can be injected without app-level test fixtures.

## Real-world findings: native `nshm` and WebSocket apps

Validated on [`0xfe-project/eta`](https://github.com/0xfe-project/eta) (`@eta/client`: 6 native Rust `nshm`
crates, ~6 MB bundle, WebSocket + HTTP transport, desktop/phone layouts):

- **Native Rust `nshm` apps (`nsh.json` `"rust"` or `nsh.lock` `"module"`):**
  - Pure-JS NSH apps run `nsh test` in-process, so `nsh-chaos` safely shards across CPU cores (`-j N`).
  - Apps with native Rust `nshm` crates run tests via a compiled headless runner binary that writes bytecode to
    `<app>/.nsh/test/build/1.nshc` (sequentially numbered per `nsh test` process). Spawning concurrent `nsh test`
    processes in the same directory causes shards to overwrite each other's `1.nshc` (producing duplicate seeds
    and dropping others) and contend on Cargo locks (turning a 1.3 s incremental check into 36 s+ per shard).
  - `nsh-chaos` therefore detects native `nshm` modules automatically, runs them in a single warmed-up `nsh test`
    process (300–550 ms per scenario after the initial ~1–3 s bundle), and verifies seed completeness after every
    run so duplicate or missing seeds can never pass silently.
- **WebSocket / stateful-protocol apps:**
  - `open(entry, { network })` intercepts `fetch` (HTTP/HTTPS), not `WebSocket` or `websocket.connect()`.
  - `nsh-chaos/ws` (`src/ws.ts` + `src/ws-client.ts`) provides two zero-runtime-fork layers:
    1. **Runner-bridged clients (`createChaosWebSocket` & `connectChaosWebSocket`):** talk to `runScenario`'s
       `WsChaosHub` via an internal HTTP bridge (`http://__nsh_chaos_ws__.invalid`, excluded from HTTP metrics)
       and `app.host.send("nsh-chaos:ws", ...)` (requiring zero `capabilities.host` grants). Driven by `wsRoutes`,
       `ws` fault episodes (`drop`, `reject`, `delay`, `drop-frame`, `reorder`, `corrupt`, `blackhole`), presets
       (`ws-disconnect-storm`, `ws-frame-chaos`, `ws-blackhole`), and judged by `ws-reconnect-storm` /
       `ws-reconnect-backoff` oracles with full trace, coverage, and shrinking support.
    2. **Standalone middleware (`wrapWebSocket`):** wraps any callback-based socket factory (such as Eta's
       `openSocket(address, events)`) with the exact same deterministic seeded WS faults inside existing `nsh test`
       fixtures.
  - Because `a11y-explore` discovers controls dynamically from `app.accessibility()`, it reaches routes and states
    not listed in manual `[[actions]]` (e.g. surfacing a null-safety `app-crash` on an inbox screen and shrinking
    it to a single 0.00 s click in 1.00 s of virtual time).

## Black box: a built app

`nsh-chaos blackbox` (`cli/src/blackbox.rs`) tests a build when there is no source to open under `nsh test`. It
shares the idea (a seed draws a fault schedule, generic oracles judge the run) and little else: the seam is the
app's proxy settings, not NSH's test host.

```
 seed ──► draw_scenario ──► episodes ──► run_scenario ──────────────► check_conns, check_process ──► report
           presets                        launch the app with *_PROXY     connections, log, CPU
                                          set to a local fault proxy
```

| | `run` | `blackbox` |
|---|---|---|
| time | virtual, about 150× real time per core | real, one seed after another |
| unit of a fault | a request | a connection |
| the screen and the user | probes each tick, actions | probes once a second (macOS), no actions |
| a failing seed | re-run, minimized, replayed | the same fault schedule can be run again; the failure may not come back |

Choices, and why:

- **No TLS interception.** The proxy tunnels `CONNECT` and never decrypts. An app that ships its own root
  certificates would reject an intercepting proxy's certificate, and a test that needs the app changed is no
  longer a test of the build. The cost: a request storm inside one HTTP/2 connection is invisible.
- **Bursts, not raw rates.** Connections opened within 100 ms of each other are one burst. The rate oracles leave
  out each second's biggest burst, and backoff counts a burst as one attempt. Without this, an app that opens 13
  connections as it starts fails every seed.
- **Growth is required only of quick retries.** Waits must grow only while each is under 1 s (5 s in `run`).
  Slower gaps between connections to one host are as likely independent requests as one request's retries.
- **State is saved and put back.** A real app writes to disk, so seed 2 would otherwise start from what seed 1
  left. The manifest is written last, so a half-written snapshot is never restored. Preferences are deleted and
  then imported, because `defaults import` merges keys.
- **One instance only.** A second launch may hand off to the running app, and both would share the data being put
  back, so an open app stops the run.
- **The screen is read, not driven** (`cli/src/screen.rs`). NSH exposes `testID` as `AXIdentifier` (checked on a
  shipped NSH app), so probes need no source. Pressing things is left out: the app is real, and so are its account
  and servers. A stretch of loading or blank is timed from its first reading to its last, and a gap of over 5 s
  between readings ends it, so a reported time is never longer than what was seen. An app back between two
  readings gets the benefit of the doubt.
- **Recovery is timed from when the faults stop being felt.** A connection delayed or throttled just before the
  last window closes outlives it, so the clock starts when those are over. A blackholed or stalled one does not
  move it: noticing that is the app's job.
- **A locked Mac is not a blank app.** While the Mac is locked, macOS returns the app itself in place of its
  windows. Those readings are counted apart, and the screen oracles report `not evaluated`.
- **A process group per seed.** Helpers the app spawned are stopped with it; one left behind kept the app's output
  open and hung the run.

Known limits: only traffic that honors the proxy variables meets faults (connections seen going around the proxy
are listed); the server's side of the state and the keychain are not restored; default state locations are known
only for a macOS `.app`.

## Performance

A 60 s scenario on a 50 ms tick (1,200 clock steps plus probes) takes about 0.4 s of wall time per `nsh test`
process: about 150× real time per core. `nsh-chaos run` runs one process per core (at most 8 by default):
100 passing seeds of `examples/resilient` took 12–18 s on 4 jobs (per-seed p50 0.45 s). Failing seeds cost more: the
reproducibility re-run plus minimization take 10–40 extra runs (`shrink.maxRuns`, 64 by default).

## Roadmap

- **Done in 0.1**: manual clock + simulated network + fault presets; nine generic oracles; probes; invariants and
  custom actions via a script; per-seed tests under plain `nsh test`; CLI with sharding, JSON/JSONL/JUnit
  reports, baselines, replay with a timeline; ddmin minimization; reproducibility check; config and trace
  schemas.
- **Done in 0.2**: full-stack client chaos leveraging NSH 0.9.0 without runtime changes — response body corruption
  (`partial`/`empty`/`truncate`/`graphql-partial`), streaming chunk jitter & mid-stream stalls (`StubResponse.parts`
  + `open`), native module fault injection (`open.modules`), clock skew (`setSystemTime`), sleep/wake
  (`fastForward` + `wake`), image & URL failures, viewport/color-scheme churn, deterministic `app.accessibility()`
  UI exploration (`a11y-explore`), `workCounts()` render-storm / layout-thrash oracles, `optionalTargets`
  dependency-isolation oracle, Resiliency Score reporting, `replay --target <platform> --screenshot`,
  fine-grained shrinking (ddmin + duration binary search + fault-window narrowing + step shifting),
  coverage-guided scenario mutation (`--guided`, `runGuided`), and SARIF 2.1.0 output (`--sarif`).
- **Done since 0.2**: NSH 0.11 required; WebSocket chaos (`nsh-chaos/ws`), telemetry oracles, `storage-corrupt`;
  `nsh-chaos blackbox`, connection faults against a built app, with its state saved and put
  back around every seed and its screen judged through the macOS Accessibility API; a seed with no result fails the
  run (`no-result`).
- **Next**:
  - an `untrusted-module` preset for TSX modules loaded at run time (`.nshpkg`), under host resource quotas
  - the upstream `nsh/test` additions above
