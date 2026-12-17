// Public types of nsh-chaos: the configuration (`nsh-chaos.toml` / a chaos script), the scenario a seed expands
// to, and the result of running one. The JSON forms are described by schema/nsh-chaos.schema.json and
// schema/result.schema.json; keep them in step.

import type { App, NetworkStateOptions, OpenOptions, StubRequest, StubResponse } from "nsh/test";

/** Milliseconds, or a string with a unit: `"250ms"`, `"1.5s"`, `"2m"`. */
export type Duration = number | string;

/** How a `corrupt` fault mutates a healthy 200 response body. */
export type CorruptMode = "partial" | "empty" | "truncate" | "graphql-partial";

/** How a `storage` fault mutates an `open.storage` key at cold start. */
export type StorageCorruptMode = "corrupt-json" | "empty" | "truncate" | "wrong-type" | "null-fields";

/** What goes wrong on a simulated WebSocket connection or frame. */
export type WsFaultAction = "drop" | "reject" | "delay" | "drop-frame" | "reorder" | "corrupt" | "blackhole";

/** A healthy response for a route: what the app gets when no fault applies. */
export type RouteSpec =
  | StubResponse
  | ((request: StubRequest) => StubResponse | Promise<StubResponse>);

/** Server-side handle passed to a `wsRoutes` handler. */
export interface WsRouteContext {
  url: string;
  connId: number;
  /** Sends a server-to-client frame (subject to active `ws` frame faults and `blackhole`). */
  send(data: string): void;
  /** Closes the connection cleanly from the server side. */
  close(code?: number, reason?: string): void;
}

/** Configuration for verifying client-side observability/telemetry (e.g. `nsh-otel` OTLP exports). */
export interface TelemetryConfig {
  /** Endpoint pattern matching telemetry exports, e.g. `"POST https://otel.example.com/v1/traces"`. */
  endpoint: string;
  /** Payload format: `"auto"` (detects OTLP/JSON `resourceSpans`, else generic JSON), `"otlp"`, or `"generic"`. */
  format?: "auto" | "otlp" | "generic";
  /** Require error telemetry (e.g. OTLP ERROR span / exception) when core failures occur (default true). */
  expectOnFailure?: boolean;
  /** Max virtual time after a core failure for error telemetry to be exported (default `"12s"`). */
  expectWithin?: Duration;
  /** Max telemetry export requests per second (default 10): catches telemetry/alert storms. */
  maxRate?: number | false;
  /** Automatically add telemetry endpoint to `optionalTargets` so collector outages must not break the app (default true). */
  isolate?: boolean;
  /** Verify failed core requests carrying W3C `traceparent` have a matching `traceId` exported in telemetry (default true). */
  verifyTracePropagation?: boolean;
  /** Minimum spans expected alongside an error export (e.g. parent + child or `errorBuffer` breadcrumbs; default false). */
  minErrorContextSpans?: number | false;
  /** Fail if any exported OTLP span duration exceeds this threshold (default false). */
  maxSpanDuration?: Duration | false;
}

/** One structured span parsed from an OTLP/JSON export (e.g. `nsh-otel`). */
export interface TelemetrySpan {
  name: string;
  traceId?: string;
  spanId?: string;
  parentSpanId?: string;
  status: "ok" | "error" | "unset";
  durationMs?: number;
  error?: string;
}

/** One parsed telemetry export observed during a run. */
export interface TelemetryRecord {
  id: number;
  t: number;
  url: string;
  format: "otlp" | "generic";
  spans: number;
  errorSpans: number;
  errors: string[];
  delivered: boolean;
  /** Structured OTLP span summaries (up to 64 per export) for grey-box coverage, trace correlation and replay timelines. */
  spanDetails?: TelemetrySpan[];
}

  /** Healthy server behavior for a WebSocket URL pattern in `wsRoutes`. */
export interface WsRouteHandler {
  onOpen?: (ctx: WsRouteContext) => void;
  onMessage?: (data: string, ctx: WsRouteContext) => void;
  onClose?: (ctx: WsRouteContext) => void;
}

/** A fault a request, WebSocket, or native module call can meet. `delay` ranges are `[min, max]` ms on the app's clock. */
export type Fault =
  | { kind: "status"; status: number; retryAfter?: number; delay?: [number, number] }
  | { kind: "error"; message: string; delay?: [number, number] }
  | { kind: "latency"; delay?: [number, number] }
  | { kind: "hang" }
  | { kind: "offline" }
  | { kind: "corrupt"; mode?: CorruptMode; delay?: [number, number] }
  | { kind: "stream"; chunks?: number; chunkDelay?: [number, number]; stall?: boolean }
  | { kind: "module"; module: string; export: string; error?: string; delay?: [number, number] }
  | { kind: "storage"; key?: string; mode?: StorageCorruptMode; value?: string }
  | {
      kind: "ws";
      action: WsFaultAction;
      direction?: "in" | "out" | "both";
      code?: number;
      reason?: string;
      delay?: [number, number];
      corruptMode?: CorruptMode;
    };

/** A window of virtual time in which requests matching `match` meet `fault` with probability `p`. */
export interface Episode {
  id: number;
  /** The preset that made it, or `"custom"`. */
  source: string;
  start: number;
  end: number;
  /** URL pattern (`*` matches any text), optionally prefixed with a method: `"POST https://api.example.com/*"`. */
  match: string;
  p: number;
  fault: Fault;
}

/** A custom episode in the configuration: times may be durations. */
export interface EpisodeSpec {
  start: Duration;
  end: Duration;
  match?: string;
  p?: number;
  fault: Fault;
}

/** What a test step does to the app. Serializable, so a scenario can be saved and replayed. */
export type Step =
  | { press: string }
  | { type: string; text: string }
  | { scroll: string; distance: number }
  | { back: true }
  | { lifecycle: "active" | "inactive" | "background" }
  | { network: "none" | "wifi" | "cellular" | NetworkStateOptions }
  | { host: string; data?: unknown }
  | { clockSkew: number }
  | { sleep: number }
  | { failImages: string }
  | { failOpenUrls: string }
  | { viewport: [number, number] }
  | { colorScheme: "light" | "dark" }
  | { explore: number }
  | { custom: string; seed: number };

/** One entry of the action vocabulary random exploration draws from. */
export type ActionSpec = (
  | { press: string }
  | { type: string; text: string | string[] }
  | { scroll: string; distance?: number }
  | { back: true }
  | { host: string; data?: unknown }
  | { lifecycle: "cycle" }
  | { explore: true }
  | { viewport: [number, number][] }
  | { colorScheme: "toggle" }
  | { custom: string; run: (app: App, rng: Rng) => Promise<void> | void }
) & { weight?: number };

export interface ScheduledStep {
  t: number;
  step: Step;
}

/** Everything a run depends on besides the app: one seed expands to exactly one scenario. */
export interface Scenario {
  version: 1;
  seed: number;
  presets: string[];
  duration: number;
  tick: number;
  /** When faults stop: the rest of the run is healthy, for the recovery oracle. */
  faultEnd: number;
  episodes: Episode[];
  steps: ScheduledStep[];
}

export interface Probes {
  /** Shown while the app waits for data. */
  loading?: string;
  /** Shown when the app gave up and tells the user. */
  error?: string;
  /** Shown when the app shows its content. */
  ready?: string;
}

export interface OracleConfig {
  /** Requests to one endpoint (method + URL without query) in any 1 s of virtual time. */
  maxEndpointRate?: number | false;
  /** Requests to all endpoints in any 1 s of virtual time. */
  maxTotalRate?: number | false;
  /** Retries while an endpoint keeps failing must wait and back off. */
  backoff?: { minStreak?: number; minGap?: Duration; growth?: number; cap?: Duration } | false;
  /** Requests waiting for an answer at once (hung ones not counted). */
  maxInflight?: number | false;
  /** How long the loading probe may stay shown without a break. Needs `probes.loading`. */
  maxLoading?: Duration | false;
  /** How long the app may show no text at all. */
  maxBlank?: Duration | false;
  /** After faults stop, the app must be back (ready shown, or neither loading nor error) within this. */
  recoverWithin?: Duration | false;
  /** Uncaught exceptions and the engine's 2 s JS budget (a stalled event loop) fail the run. */
  appErrors?: boolean;
  /** Unhandled promise rejections reported by the NSH runtime fail the run (default true). */
  unhandledRejections?: boolean;
  /** Commits per second of virtual time from `app.workCounts()` (120): catches render storms / state loops. */
  maxCommitRate?: number | false;
  /** Repeated layouts per second of virtual time from `app.workCounts()` (2000): catches layout thrashing. A single
   * heavy commit (a big screen mounting) and the ticks steps are taken in do not count. */
  maxLayoutRate?: number | false;
  /** When only `optionalTargets` are faulted, the app must not enter the `error` probe state (true when `optionalTargets` is set). */
  dependencyIsolation?: boolean;
  /** WebSocket connect attempts to one URL in any 1 s of virtual time (5): catches reconnect storms. */
  maxWsConnectRate?: number | false;
  /** WebSocket reconnects while handshakes fail or connections drop must wait and back off. */
  wsBackoff?: { minStreak?: number; minGap?: Duration; growth?: number; cap?: Duration } | false;
}

export interface InvariantContext {
  app: App;
  /** Virtual milliseconds since the app opened. */
  now: number;
  requests: readonly RequestRecord[];
  wsEvents: readonly WsRecord[];
  telemetry: readonly TelemetryRecord[];
  scenario: Scenario;
}

/** Checked after every tick: return a message to report a violation. */
export type Invariant = {
  name: string;
  check: (ctx: InvariantContext) => string | null | undefined | void;
};

export interface ChaosConfig {
  /** The app's entry, relative to the test file (as `open` takes it). */
  entry: string;
  /** Virtual time per scenario (60 s). */
  duration?: Duration;
  /** Clock step between observations (50 ms): the time resolution of the oracles. */
  tick?: Duration;
  /** Healthy time at the end of each scenario, for recovery (20 s). */
  recovery?: Duration;
  /** Fault presets random scenarios draw from (all of them but `route-churn` when it has no actions). */
  presets?: string[];
  /** Episodes every scenario has, besides those the presets draw. */
  faults?: EpisodeSpec[];
  /** The URL patterns faults apply to (`["*"]`). */
  target?: string | string[];
  /** Non-critical URL patterns (recommendations, telemetry, ads...): their outage must not break core flows. */
  optionalTargets?: string | string[];
  /** Client observability/telemetry endpoint (e.g. `nsh-otel` OTLP `/v1/traces`) for Detection-plane verification. */
  telemetry?: string | TelemetryConfig;
  /** Healthy responses, by `"<METHOD> <URL>"` (a bare URL is a GET; `*` matches any text). */
  routes?: Record<string, RouteSpec>;
  /** Healthy WebSocket server handlers, by URL pattern (`"ws://api.example.com/ws"` or `"*"`). */
  wsRoutes?: Record<string, WsRouteHandler>;
  /** Latency of healthy responses, `[min, max]` ms ([20, 150]). */
  latency?: [number, number];
  /** What a user does while faults happen. */
  actions?: ActionSpec[];
  /** Average actions per second of virtual time (0.3). */
  actionRate?: number;
  probes?: Probes;
  /** Selectors pressed (when shown) as faults stop, as a user tapping "Retry" would. */
  recoveryPresses?: string[];
  oracles?: OracleConfig;
  invariants?: Invariant[];
  /** Other options for `open` (storage, platform, host, modules...). `clock` and `network` are the run's. */
  open?: Omit<OpenOptions, "clock" | "network">;
  /** Minimize failing scenarios (true), or bound the runs it may take. */
  shrink?: boolean | { maxRuns?: number };
  /** Run a failing scenario again to see whether the app replays it the same way (true). */
  checkReproducible?: boolean;
  /** Keep the trace of passing runs too (false). */
  traceAll?: boolean;
  /** Deterministically dismiss AlertDialogs during runs instead of letting them block steps (false; on automatically with `a11y-explore`). */
  handleDialogs?: boolean;
  /** Save a screenshot via `app.screenshot(path)` on first violation or at scenario end (useful with `--target`). */
  screenshot?: string;
}

export interface RequestRecord {
  id: number;
  t: number;
  method: string;
  url: string;
  endpoint: string;
  /** The faults that applied, as `kind[:detail]`. */
  faults: string[];
  status: number | null;
  error: string | null;
  hang: boolean;
  /** When the answer reaches the app (`t + delay`), `null` when it hangs. */
  end: number | null;
  /** No route answered it. */
  unrouted: boolean;
  /** `"step"`: made in answer to a step of the scenario (a press, the app coming back...) in the tick it was
   * taken; `"app"`: made by the app on its own (a retry, a poll). */
  cause: "app" | "step";
  /** W3C `traceparent` trace ID carried by this request, when present. */
  traceId?: string;
}

export type WsEventKind =
  | "connect"
  | "open"
  | "reject"
  | "drop"
  | "close"
  | "in"
  | "out"
  | "drop-frame"
  | "delay"
  | "reorder"
  | "corrupt"
  | "blackhole";

export interface WsRecord {
  id: number;
  connId: number;
  t: number;
  url: string;
  kind: WsEventKind;
  fault: string | null;
  code?: number;
  detail?: string;
  cause?: "app" | "step";
}

export type TraceEvent =
  | { type: "start"; t: 0; version: 1; seed: number; scenario: Scenario }
  | { type: "episode"; t: number; phase: "start" | "end"; episode: number; source: string; fault: Fault }
  | { type: "request"; t: number; request: RequestRecord }
  | { type: "ws"; t: number; event: WsRecord }
  | { type: "telemetry"; t: number; record: TelemetryRecord }
  | { type: "module"; t: number; module: string; export: string; fault: string | null; error: string | null }
  | { type: "step"; t: number; step: Step; outcome: "ok" | "skipped" | "failed"; detail?: string }
  | { type: "probe"; t: number; state: ProbeState }
  | { type: "violation"; t: number; oracle: string; message: string }
  | { type: "end"; t: number; metrics: Metrics };

export type ProbeState = "loading" | "error" | "ready" | "blank" | "other";

export interface Metrics {
  requests: number;
  unrouted: number;
  failedRequests: number;
  maxEndpointRate: number;
  maxTotalRate: number;
  maxInflight: number;
  maxLoadingMs: number;
  maxBlankMs: number;
  /** Virtual ms from the end of faults to the app being back; `null` when it did not come back or was not observed. */
  recoveryMs: number | null;
  /** Total commits from `app.workCounts()` (0 when unsupported by the target). */
  commits: number;
  /** Total mount items from `app.workCounts()` (0 when unsupported by the target). */
  mountItems: number;
  /** Total layouts from `app.workCounts()` (0 when unsupported by the target). */
  layouts: number;
  /** Peak commits in any 1 s of virtual time. */
  maxCommitRate: number;
  /** Peak repeated layouts in any 1 s of virtual time (see `oracles.maxLayoutRate`). */
  maxLayoutRate: number;
  /** WebSocket connect attempts recorded in the run. */
  wsConnects: number;
  /** WebSocket handshakes that were rejected or dropped before opening. */
  wsFailedConnects: number;
  /** Peak WebSocket connect attempts to one URL in any 1 s of virtual time. */
  maxWsConnectRate: number;
  /** WebSocket frames delivered server -> client. */
  wsFramesIn: number;
  /** WebSocket frames sent client -> server. */
  wsFramesOut: number;
  /** WebSocket frames dropped or swallowed by blackhole/drop-frame faults. */
  wsDroppedFrames: number;
  /** Telemetry export requests observed during the run. */
  telemetryExports: number;
  /** Total spans/events reported across telemetry exports. */
  telemetrySpans: number;
  /** Error spans/events reported across telemetry exports. */
  telemetryErrorSpans: number;
  /** Longest OTLP span duration observed in telemetry exports (ms, 0 if none). */
  maxTelemetrySpanMs: number;
  /** Whether telemetry reported errors when core failures occurred (`null` when not configured or no failure occurred). */
  telemetryDetected: boolean | null;
  /** Hash of the request and WebSocket event sequence (not times): equal for two runs in which
   * the app behaved the same. */
  signature: string;
}

export interface Violation {
  oracle: string;
  t: number;
  message: string;
}

export interface RunResult {
  seed: number;
  passed: boolean;
  violations: Violation[];
  metrics: Metrics;
  /** Oracles that could not be evaluated, with why (a probe not configured). */
  skipped: Record<string, string>;
  scenario: Scenario;
  trace?: TraceEvent[];
  /** The smallest scenario found that still fails with the first violation's oracle. */
  minimized?: { scenario: Scenario; runs: number; trace: TraceEvent[] };
  /** Whether running the scenario again made the same requests (`null`: not checked). */
  reproducible: boolean | null;
  /** Whether `telemetry` was configured (in the TOML or by a script), so the detection checks ran. */
  telemetry: boolean;
  /** Unique behavioral coverage features observed in this run (probe transitions, endpoint outcomes, steps). */
  coverage: string[];
  /** True when this scenario was created by mutating a coverage-interesting corpus scenario (`--guided`). */
  mutated?: boolean;
  wallMs: number;
}

/** A deterministic random source (see rng.ts). */
export interface Rng {
  next(): number;
  int(min: number, max: number): number;
  range(range: [number, number]): number;
  chance(p: number): boolean;
  pick<T>(items: readonly T[]): T;
  fork(...labels: (string | number)[]): Rng;
}
