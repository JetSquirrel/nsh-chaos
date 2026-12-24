# nsh-chaos

**Deterministic simulation testing for [Native Shell (NSH)](https://nsh.dev) apps.** A seed expands to a
scenario (network faults, lifecycle changes and user actions on virtual time), and the app's real code runs it
headless under `nsh test`. Oracles that every networked app should satisfy judge the run. A failing seed is
replayed to check that it reproduces, minimized to the faults and steps that matter, and saved with a trace
you can replay.

No model of the app and no second language: this follows TigerBeetle's VOPR and FoundationDB's simulator,
keeping the real code and replacing only time, the network and the user. NSH's headless test engine already
provides the pieces: a manual clock, route functions for every request, lifecycle and network-state events,
and a JS watchdog. So nsh-chaos runs any NSH app as it is, with no changes to the framework or the app.

Only have a build? [`nsh-chaos blackbox`](#black-box-a-built-app-no-source) runs a `.app`, a `.dmg` or an
executable through connection faults, in real time and with fewer checks.

```
$ nsh-chaos run examples/retry-storm -n 40
nsh-chaos · 40 scenarios (seeds 1–40) · 4 jobs · C:\proj\nsh-chaos\examples\retry-storm
FFF..FF.F.FFFFFFF.FFFFFFFFFFF.FF.F.FFFF.

  FAILED  9 passed · 31 failed · 91.4s

  endpoint-rate        27 seeds   e.g. seed 1: GET https://api.example.com/feed: 37 requests in 1 s (limit 10)
  loading-timeout       8 seeds   e.g. seed 4: loading shown for 15.05s without a break (limit 15.00s), since 0.00s
  max-inflight         20 seeds   e.g. seed 3: 26 requests in flight at once (limit 8)
  retry-backoff        29 seeds   e.g. seed 1: GET https://api.example.com/feed retried 4 times in a row while failing, waiting 93 ms (median) after each failure; at least 200 ms expected (and 26 more streaks like it)
  total-rate           17 seeds   e.g. seed 1: 37 requests in 1 s (limit 30)

  seed 2  endpoint-rate, retry-backoff
    presets: upstream-503-storm, slow-loris
    minimized (15 runs): upstream-503-storm status 503 on * 2.21s–25.84s p=0.9; 4.96s press Refresh
    replay: nsh-chaos replay …/.nsh-chaos/report/failures/seed-2.json
  …
```

The same app written with a timeout, capped backoff with jitter, and single-flight requests passes
(`examples/resilient`: 100 of 100 seeds, 6,000 s of virtual time, in 12–18 s on 4 cores; about 0.45 s per
60 s scenario).

## What it checks

Every oracle is generic. Thresholds are configurable, and any oracle can be turned off with `false`.

| Oracle | Fails when | Needs |
|---|---|---|
| `endpoint-rate` / `total-rate` | more than 10 requests to one endpoint (30 in all) in any second of virtual time: retry storms, polling loops gone wrong, fetch-in-render loops | — |
| `retry-backoff` | while an endpoint keeps failing, the app retries after a median wait under 200 ms, or its waits do not grow ×1.5 over the first 6 retries (waits of 5 s or more need not grow) | — |
| `max-inflight` | more than 8 requests waiting for an answer at once (no cancellation, no single-flight) | — |
| `loading-timeout` | the loading view stays up more than 15 s without a break (no request timeout); also activates automatically when any node exposes `accessibilityState.busy = true` | `probes.loading` (or `busy`) |
| `blank-screen` | no text on screen for more than 5 s | — |
| `recovery` | after faults stop, the app is not back within 10 s (ready shown, or neither loading nor error) | a probe |
| `app-crash` / `unhandled-rejection` | an uncaught exception or an unhandled promise rejection reported by the NSH runtime | `unhandled-rejection`: the `nsh-chaos` CLI (NSH only logs these, and the CLI reads the log; `chaos()` under plain `nsh test` cannot see them) |
| `event-loop-stall` | JS blocks the event loop past the engine's 2 s budget (NSH interrupts it) | — |
| `no-result` | the seed never reported a result: its `nsh test` process died (an abort or crash in the engine) or the seed ran out of time. The summary names the exit signal or code and the process's last line of output | the `nsh-chaos` CLI |
| `render-storm` / `layout-thrash` | more than 120 commits (or 2,000 repeated layouts) in any second of virtual time via `app.workCounts()`: catches setState loops and layout thrashing. One heavy commit (a big screen mounting) is not thrashing: the ticks steps are taken in and the heaviest tick of the second count no layouts | — |
| `dependency-isolation` | the app enters `probes.error` while only `optionalTargets` are faulted (non-critical service cascading into core UI) | `optionalTargets`, `probes.error` |
| `ws-reconnect-storm` / `ws-reconnect-backoff` | more than 5 WebSocket connect attempts to one URL in 1 s, or reconnecting without backoff while handshakes fail or drop | `nsh-chaos/ws` + `wsRoutes` |
| `telemetry-blindspot` / `telemetry-storm` / `telemetry-trace-gap` / `telemetry-error-context` / `telemetry-span-latency` | core failures occur without error spans/events within `expectWithin`, export rate exceeds `maxRate`/s, failed requests carrying W3C `traceparent` have no matching exported `traceId`, error exports lack `minErrorContextSpans` context, or span duration exceeds `maxSpanDuration` (also feeds OTLP span/edge trees into `--guided` coverage) | `telemetry` |
| `invariant:<name>` | an app-specific invariant you write returns a message | `script` |

Requests the app makes in response to a scenario step, such as the user tapping Refresh or the app returning
to the foreground, are not counted as retries.

## Quick start

```sh
# The CLI (Rust). It carries the TypeScript library inside, so apps need no new dependency.
cargo install --path cli

cd my-app
nsh-chaos init              # writes nsh-chaos.toml: set routes and probes
nsh-chaos run               # 100 seeds, one nsh test process per core
nsh-chaos run --guided      # coverage-guided exploration: mutates scenarios that hit new state transitions (one job by default: with -j N the scenarios depend on N)
nsh-chaos run --seed 17 -n 1            # one seed
nsh-chaos replay .nsh-chaos/report/failures/seed-17.json   # its minimized scenario, as a timeline
nsh-chaos presets
nsh-chaos blackbox MyApp.app            # a built app, no source needed (see "Black box" below)
```

A minimal `nsh-chaos.toml` (schema: [`schema/nsh-chaos.schema.json`](schema/nsh-chaos.schema.json)):

```toml
entry = "App.tsx"
seeds = 100

[routes."GET https://api.example.com/feed"]   # healthy answers; "*" matches any text; the first matching route, in file order, answers
body = [{ id = 1, title = "Hello" }]

[probes]                                      # what the screen shows, as nsh/test selectors
loading = "id:loading"
error = "id:error"
ready = "id:feed"

[[actions]]                                   # what a user does meanwhile
press = "Refresh"
```

The probes are plain `testID`s on the app's views: `<Text testID="loading">`. Without them, the oracles that
need them report `not evaluated` instead of passing silently.

`replay` prints what happened:

```
   0.00s  GET https://api.example.com/feed → 200 in 119 ms
   0.00s  ◆ screen: loading
   0.15s  ◆ screen: ready
   2.21s  ▶ fault #0 upstream-503-storm {"kind":"status","status":503,"delay":[20,200]}
   5.00s  ● press Refresh → ok
   5.00s  GET https://api.example.com/feed → 503 in 61 ms [status:503] (after a step)
   5.00s  ✗ retry-backoff: GET https://api.example.com/feed retried 16 times in a row while failing, waiting 107 ms (median) after each failure; at least 200 ms expected
   5.15s  GET https://api.example.com/feed → 503 [status:503] ×15 until 8.25s
   8.55s  GET https://api.example.com/feed → 200 in 52 ms
  25.84s  ■ fault #0 upstream-503-storm {"kind":"status","status":503,"delay":[20,200]}
```

## Presets

A scenario draws a random subset of the configured presets (all except `route-churn` when there are no
`actions`). Two in five fault windows start at 0 s, so faults also hit the requests an app makes as it opens.
The last `recovery` (20 s) of each scenario has no faults.

| Preset | Faults |
|---|---|
| `flaky-network` | connection resets on ~20% of requests and slow responses (0.3–3 s) on ~40%, for most of the run |
| `upstream-503-storm` | 503 on ~90% of requests for 10–30 s, then 429 with `Retry-After` for a while |
| `slow-loris` | for 10–30 s, half the requests never answer and the others take 5–20 s |
| `outage` | offline for 5–20 s: `network()` reports `none` and every request fails |
| `lifecycle` | the app goes to the background and back, 1–3 times |
| `route-churn` | the user acts four times as often as `actionRate`, while requests are in flight |
| `corrupt-data` | 200 responses arrive with missing/null fields (`partial`), empty payloads (`empty`), truncated JSON (`truncate`), or GraphQL partial errors (`graphql-partial`) |
| `stream-stall` | responses arrive in slow chunks (`StubResponse.parts`) and half stall mid-stream (`open: true`) |
| `optional-outage` | `optionalTargets` fail, hang, or corrupt continuously; core flows must stay isolated (enabled by default when `optionalTargets` is set) |
| `clock-skew` | system wall time jumps backward or forward (`clock.setSystemTime`) |
| `sleep-wake` | the device sleeps and wakes (`clock.fastForward` + `app.wake()`) |
| `image-outage` | remote images fail to load (`app.failImages`) |
| `env-churn` | viewport resizes/rotations and dark/light color scheme switches happen mid-flight |
| `a11y-explore` | deterministically presses controls, fuzz-types & submits inputs, scrolls and navigates back via `app.accessibility()` |
| `storage-corrupt` | corrupts `open.storage` keys at startup (`corrupt-json`, `empty`, `truncate`, `wrong-type`, `null-fields`) to catch cold-start deserialization crashes (enabled in `["*"]` when `open.storage` is set) |
| `ws-disconnect-storm` | drops active WebSockets abnormally (1006) and rejects 70–90% of reconnect handshakes for 10–25 s (auto-enabled with `wsRoutes`) |
| `ws-frame-chaos` | injects WebSocket frame jitter (100–1,500 ms), out-of-order delivery, ~15% silent frame drops, and ~10% corrupted frames (auto-enabled with `wsRoutes`) |
| `ws-blackhole` | half-open silent zombie WebSocket for 15–30 s (no close frame, pings unanswered) to test heartbeat timeouts (auto-enabled with `wsRoutes`) |

Use `presets = ["*"]` to run all applicable presets. Fixed episodes go in `[[faults]]`: `{ start = "5s", end = "15s", match = "POST https://api.example.com/*", p = 0.5, fault = { kind = "status", status = 500 } }` (also supports `corrupt`, `stream`, native `module`, cold-start `storage`, and `ws` faults).

For WebSocket apps, import `createChaosWebSocket` (standard `WebSocket` API), `connectChaosWebSocket` (NSH `websocket.connect` API), or standalone `wrapWebSocket` from `"nsh-chaos/ws"`, and configure `wsRoutes` in your chaos script or test.

## App-specific checks: a script

What TOML cannot express goes in a module that `script = "chaos.ts"` names: routes that answer based on the
request, invariants, and custom actions. Its default export is merged over the TOML configuration.
[`examples/stale-search`](examples/stale-search) catches the classic search-as-you-type race this way:

```ts
import type { ChaosConfig } from "nsh-chaos"; // types only: erased when bundled

export default {
  routes: {
    "GET https://api.example.com/search?q=*": (req) => {
      const q = decodeURIComponent(req.url.split("?q=")[1] ?? "");
      return { body: { items: [`${q}: first hit`] } };
    },
  },
  invariants: [{
    name: "results-match-query",
    check: ({ app, now, requests }) => {
      if (requests.some((r) => r.end === null || r.end > now)) return; // still loading
      const typed = app.value("id:search") ?? "";
      const shown = app.texts().find((t) => t.startsWith("Results for: "))?.slice(13);
      if (typed && shown !== undefined && shown !== typed) return `box says "${typed}", results are for "${shown}"`;
    },
  }],
} satisfies Partial<ChaosConfig>;
```

It shrinks to a single typed word on a *healthy* network: ordinary latency jitter (20–150 ms) is enough to
reorder `?q=ns` and `?q=nsh`.

## As a library, in your own tests

```sh
nsh add --path ../nsh-chaos     # or github:JetSquirrel/nsh-chaos
```

```ts
// App.chaos.test.tsx — runs under plain `nsh test`, one test per seed
import { chaos } from "nsh-chaos";

chaos({
  entry: "./App.tsx",
  routes: { "GET https://api.example.com/feed": { body: [] } },
  probes: { loading: "id:loading", ready: "id:feed" },
}, { seeds: 30 });
```

`runScenario`, `generateScenario` and `resolveConfig` are exported for custom drivers.

## Reports and CI

`nsh-chaos run` writes to `.nsh-chaos/report/` (or `--out`):

- `report.json`: totals, **resiliency score** (overall and per preset), **4-axis safety scorecard** (`resilience`, `recovery`, `detection`, `isolation`), **behavioral coverage** (unique probe transitions, endpoint outcomes, steps, WS, telemetry, corpus), violations by oracle, p50/p95/max of each metric (including `commits`/`layouts`, WebSocket, and telemetry counts) over the seeds, and every seed's metrics.
- `failures/seed-N.json`: the scenario as drawn, its fine-grained minimized form (redundant episodes/steps removed, duration shortened, fault windows narrowed, steps shifted earlier) and the violations. `nsh-chaos replay` reads it (and supports `--target <platform> --screenshot <path>` to replay on a real NSH host and capture visual evidence).
- `traces/seed-N.jsonl` (and `.min.jsonl`): every event of the run, one JSON object per line
  ([`schema/trace.schema.json`](schema/trace.schema.json)).
- `--junit FILE`: JUnit XML for CI.
- `--sarif FILE`: SARIF 2.1.0 report for GitHub Code Scanning / CI gates.
- `--save-baseline FILE` / `--baseline FILE`: warns when a metric (requests, rates, in flight, loading,
  recovery) gets worse than the baseline by more than ×1.5, even when no oracle fails. `--fail-on-regression`
  makes that fail the run.

Exit codes: 0 all passed, 1 a violation (or a regression with `--fail-on-regression`), 2 a configuration or run
error.

## Determinism: what is controlled, and what is not

Controlled: the clock (manual; `Date.now()` starts at 2026-01-01 on every run), every request's answer and
latency, which request meets which fault (a hash of seed, episode, endpoint and the request's position on that
endpoint, so removing an unrelated step does not reshuffle the others), and every user step.

Not controlled, and reported rather than hidden:

- **The app's own randomness.** `Math.random()` and `crypto` in the app are real, as in production. When a
  failing seed is re-run and the app behaves differently, the report says `NOT reproducible`. Draw jitter
  from an injectable source if you want those failures to replay exactly.
- **±1 tick in recorded request times under load.** NSH hands route calls to the test asynchronously, so a
  request made in the last frame of a tick is sometimes recorded in the next tick. The app's behavior is the
  same on every run (measured: identical request sequences, faults, latencies and screens over 3 tick sizes ×
  3 seeds × 5 runs), so the reproducibility check compares behavior, and every oracle allows one tick of
  slack. The exception is a request storm: a request recorded one tick later can fall on the other side of a
  fault window and meet a different fault (seen on `examples/retry-storm`, seed 3: 927 or 930 requests from
  run to run), and the report then says `NOT reproducible`. See [docs/DESIGN.md](docs/DESIGN.md) for the details and the small NSH change that would remove it.
- **Simulation is not production.** Headless NSH runs the real engine, layout and JS, but not a device's
  network stack, renderer or memory pressure. `blank-screen` sees text, not pixels.

## Black box: a built app, no source

When all you have is a build, `nsh-chaos blackbox` runs it as it ships: a `.app`, a `.dmg` (mounted read-only,
or used where it is already mounted) or any executable.

```sh
nsh-chaos blackbox ~/Downloads/MyApp.dmg -n 5 --duration 60
nsh-chaos blackbox MyApp.app --preset outage,slow-loris --target '*.example.com'
nsh-chaos blackbox MyApp.app --loading id:skeleton --error id:failure --ready id:feed   # judge the screen too
```

The app starts with `HTTP_PROXY`/`HTTPS_PROXY`/`ALL_PROXY` pointing at a proxy the command runs, and a seed
draws a schedule of connection faults (`nsh-chaos presets` lists them: resets, 502 refusals, delays,
blackholes, stalls, throttling, mid-stream cuts). Each seed is one real run of the app, one after another.

What it judges:

| Oracle | Fails when |
|---|---|
| `host-connect-rate` / `total-connect-rate` | more than 10 connections to one host (30 in all) are opened in any second, besides that second's biggest burst (connections opened within 100 ms of each other): an app that starts 13 requests at once is not storming, one that keeps opening connections is |
| `reconnect-backoff` | while a host's connections keep failing, the app reconnects after a median wait under 200 ms, or, while every wait is under 1 s, without its waits growing ×1.5 (slower gaps between connections to one host are as likely the app's independent requests as one request's retries). A burst counts as one attempt |
| `max-open-connections` | more than 16 connections are open at once |
| `app-exit` | the app exits before the run ends (a crash, or a quit) |
| `panic` | a `panicked at` line in the app's output |
| `cpu-spin` | the process stays at 90% CPU or more for 10 s |
| `blank-screen` | a window shows no text and no labels for more than 5 s (`--max-blank`) |
| `loading-timeout` | loading shows for more than 15 s without a break (`--max-loading`). Needs `--loading`, or a view that reports it is busy |
| `recovery` | the app is not back within 10 s of the faults stopping (`--recover-within`): `--ready` shows, or neither `--loading` nor `--error` does. Needs one of the three |

**The screen is read, never touched.** Once a second the last three oracles read the app's windows through the
macOS Accessibility API, where NSH exposes each `testID`. Allow your terminal in System Settings → Privacy &
Security → Accessibility, and keep the Mac unlocked and awake: macOS hides windows from the API while it is
locked. Probes are written as in `nsh-chaos.toml` (`id:`, `label:`, `text:`, or a bare string for any of them).
Without the source, run once with no probes: `report.json` lists the testIDs seen under `testIds`, and each trace
says when. An oracle that could not be judged (no permission, no probe, a locked Mac) is listed under `not
evaluated`, never passed silently. Reports keep states and testIDs, not the texts on screen.

What it cannot do, against `nsh-chaos run`, and says so in every report:

- **Connections, not requests.** HTTPS stays encrypted: the proxy sees host, port, timing and bytes. With
  HTTP/2 one connection carries many requests, so request storms inside a healthy connection are invisible.
  The only URLs it sees are those the app prints in its WARN/ERROR log lines, listed under `seen`.
- **Real time.** A 60 s scenario takes 60 s. A seed fixes the fault schedule, not what the app does with it,
  so a rerun may not fail again, and there is no minimization.
- **No user.** No actions: the app sits where it opens. The screen is read once a second, so a state shorter than
  that can be missed, and a view in the accessibility tree counts as shown even when something covers it. A signed-out app makes few connections; the app's own data and keychain are used as they
  are, so sign in once by hand and the runs exercise the signed-in app (against its real backend).
- **Only traffic that honors the proxy variables.** Each run samples the process's TCP connections, and lists
  any that went around the proxy (no faults reached them).

**Every seed starts from the same state.** Before the first seed the app's data is saved, and it is put back
before each seed and after the run, so what one seed wrote (a cache, a draft, a refreshed session) does not
change the next, and the app is left as it was. For a `.app` this is its folders under `~/Library`
(`Application Support`, `Caches`, `HTTPStorages`, `WebKit`, `Containers`, `Saved Application State`, each
named by the bundle id) and its preferences (through `defaults`); folders the run creates are removed again.
`--state PATH` adds a file or folder, `--no-state` turns this off. The keychain is not touched.

The run refuses to start while the app is open, and stops if it is opened between seeds: a new instance may
hand off to the running one, and both share the data being put back. Ctrl-C (or SIGTERM) stops the app and
puts the state back first. If the run is killed before it can, the next one refuses and says where the saved
state is: `nsh-chaos blackbox <app> --restore-state` puts it back. The saved copy lives in
`~/Library/Application Support/nsh-chaos/state/` and is removed once restored; it holds the app's private
data, so keep it local.

The app runs in a process group of its own, and the whole group is stopped after each seed, helpers included.

The report goes to `.nsh-chaos/blackbox/`: `report.json`, and per seed a JSON trace (connections, faults,
log lines, CPU/RSS samples) and a readable `timeline.txt`.

## Layout

```
src/          the library (TypeScript, an nshm: nsh.json "exports")
  scenario.ts presets.ts   seed → scenario
  network.ts               the simulated network: healthy routes + fault episodes, request log
  run.ts                   drives the app on the manual clock; probes, invariants, minimization
  oracles.ts               request-log oracles
  ws.ts ws-client.ts       WebSocket chaos: the hub and its oracles, and the app-side client ("nsh-chaos/ws")
  telemetry.ts             telemetry oracles (OTLP/JSON and generic beacons)
  coverage.ts              behavioral coverage and scenario mutation (--guided)
cli/          the nsh-chaos command (Rust): config, sharding, reports, replay; blackbox.rs, screen.rs: the black-box mode
schema/       nsh-chaos.toml and trace JSON Schemas
examples/     retry-storm (fails), resilient (passes), stale-search (script + invariant), partial-degrade (optional targets, extra presets)
tests/        the library's tests: `cd tests && nsh test`
docs/         DESIGN.md: architecture, determinism findings, roadmap
```

Requires NSH 0.11 (`nsh` on the PATH or `--nsh`).

## License

Apache-2.0
