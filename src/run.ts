// Runs scenarios on a headless NSH engine with a manual clock: the app's real code, with time, the network and
// the user played by the scenario. The clock moves one tick at a time; after each tick the probes, the
// invariants and the app's health are read.

import { open, type AccessibilityNode, type App, type OpenOptions } from "nsh/test";
import type { ResolvedConfig } from "./config";
import { extractCoverage } from "./coverage";
import { activeOffline, corruptBody, createNetwork, failed, type NetworkState } from "./network";
import { checkRequests, fmt } from "./oracles";
import { hash32, rng } from "./rng";
import type { Episode, Metrics, ProbeState, Rng, RunResult, Scenario, Step, StorageCorruptMode, TelemetryRecord, TraceEvent, Violation } from "./types";
import { globToRegex, matches } from "./util";
import { checkTelemetry } from "./telemetry";
import { checkWsEvents, createWsHub, WS_HOST_EVENT, type WsBridgeDownstream, type WsState } from "./ws";

/** The wall time the app's clock starts at: fixed, so `Date.now()` in the app is the same on every run. */
export const EPOCH = Date.UTC(2026, 0, 1);

export interface Outcome {
  violations: Violation[];
  metrics: Metrics;
  skipped: Record<string, string>;
  trace: TraceEvent[];
  coverage: string[];
}

const THREW = "the app threw";

function appError(e: unknown): string | null {
  const message = e instanceof Error ? e.message : String(e);
  return message.includes(THREW) ? message : null;
}

function errorOracle(message: string): string {
  return /exceeded its budget|interrupted/.test(message) ? "event-loop-stall" : "app-crash";
}

const INTERACTIVE_ROLES = new Set([
  "button", "imagebutton", "link", "tab", "checkbox", "switch", "menuitem", "menuitemcheckbox", "menuitemradio", "radio", "combobox", "togglebutton", "option", "slider", "treeitem",
]);

const INPUT_ROLES = new Set(["textbox", "search", "searchbox", "spinbutton"]);

const NON_INPUT_ROLES = new Set(["text", "header", "heading", "image", "img", "none", "summary", "progressbar", "alert"]);

const EXPLORE_INPUTS = [
  "",
  "test",
  "https://example.invalid:9999/api",
  "not-a-valid-url :::",
  "0",
  "-1",
  "999999999999",
  "a".repeat(256),
  "<script>alert(1)</script>",
  "{\"broken\":",
  "日本語 🚀",
];

type ExploreTarget =
  | { kind: "press"; node: AccessibilityNode }
  | { kind: "input"; sel: string };

function hasBusyNode(node: AccessibilityNode | null): boolean {
  if (!node) return false;
  if (node.busy) return true;
  for (const child of node.children) {
    if (hasBusyNode(child)) return true;
  }
  return false;
}

function collectNodes(
  node: AccessibilityNode | null,
  pressables: AccessibilityNode[],
  inputCandidates: AccessibilityNode[],
): void {
  if (!node) return;
  const role = node.role?.toLowerCase();
  const hasLabel = (node.name || node.label || "").trim() !== "";
  if (!node.disabled && hasLabel) {
    if (role && INTERACTIVE_ROLES.has(role)) {
      pressables.push(node);
    } else if ((role && INPUT_ROLES.has(role)) || (!role && node.children.length === 0)) {
      inputCandidates.push(node);
    } else if (role && !NON_INPUT_ROLES.has(role) && node.children.length === 0) {
      inputCandidates.push(node);
    }
  }
  for (const child of node.children) collectNodes(child, pressables, inputCandidates);
}

function collectExploreTargets(app: App, root: AccessibilityNode | null, r: Rng): ExploreTarget[] {
  const pressables: AccessibilityNode[] = [];
  const inputCandidates: AccessibilityNode[] = [];
  collectNodes(root, pressables, inputCandidates);
  const targets: ExploreTarget[] = pressables.map((node) => ({ kind: "press", node }));
  const seenInputs = new Set<string>();
  const maxProbes = 32;
  let probed = 0;
  for (const node of inputCandidates) {
    if (probed >= maxProbes) break;
    probed++;
    const sel = selectorForNode(app, node, r);
    if (!sel || seenInputs.has(sel)) continue;
    if (app.value(sel) !== null && app.enabled(sel)) {
      seenInputs.add(sel);
      targets.push({ kind: "input", sel });
    }
  }
  return targets;
}

function selectorForNode(app: App, node: AccessibilityNode, r: ReturnType<typeof rng>): string | null {
  const candidates: string[] = [];
  if (node.role && node.name) candidates.push(`role:${node.role}[${node.name}]`);
  if (node.label) candidates.push(`label:${node.label}`);
  if (node.name) candidates.push(`text:${node.name}`);
  let ambiguous: { sel: string; count: number } | null = null;
  for (const sel of candidates) {
    const count = app.count(sel);
    if (count === 1) return sel;
    if (count > 1 && !ambiguous) ambiguous = { sel, count };
  }
  if (ambiguous) return `${ambiguous.sel} >> nth=${r.int(0, ambiguous.count - 1)}`;
  return null;
}

/** Mutates a persisted storage value deterministically to simulate cold-start corruption or schema drift. */
export function corruptStorageValue(original: string | undefined, mode: StorageCorruptMode, r: Rng): string {
  if (mode === "empty") return "";
  if (mode === "corrupt-json") return '{"broken":';
  if (mode === "truncate") {
    if (original && original.length >= 2) return original.slice(0, Math.max(1, Math.floor(original.length / 2)));
    return '{"tr';
  }
  if (mode === "wrong-type") {
    if (original) {
      try {
        const parsed = JSON.parse(original);
        if (Array.isArray(parsed)) return "{}";
        if (parsed && typeof parsed === "object") return r.pick(["[]", "null", "42", '"corrupt"']);
      } catch {}
    }
    return r.pick(["null", "[]", "{}", "42"]);
  }
  // mode === "null-fields"
  if (original) {
    try {
      const parsed = JSON.parse(original);
      const mutated = corruptBody(parsed, "partial", r).body;
      return typeof mutated === "string" ? mutated : JSON.stringify(mutated);
    } catch {}
  }
  return "{}";
}

function applyStorageFaults(cfg: ResolvedConfig, scenario: Scenario): Record<string, string> | undefined {
  const storageEpisodes = scenario.episodes.filter(
    (e): e is Episode & { fault: Extract<Episode["fault"], { kind: "storage" }> } => e.fault.kind === "storage",
  );
  if (storageEpisodes.length === 0) return cfg.open.storage;
  const mutated: Record<string, string> = { ...(cfg.open.storage ?? {}) };
  for (const e of storageEpisodes) {
    let keys: string[];
    if (e.fault.key) {
      keys = [e.fault.key];
    } else if (e.match && e.match !== "*") {
      const re = globToRegex(e.match);
      const existing = Object.keys(mutated).filter((k) => re.test(k));
      keys = existing.length > 0 ? existing : (e.match.includes("*") ? [] : [e.match]);
    } else {
      keys = Object.keys(mutated);
    }
    for (const key of keys) {
      const r = rng(hash32(scenario.seed, "storage", e.id, key));
      if (!r.chance(e.p)) continue;
      if (e.fault.value !== undefined) {
        mutated[key] = e.fault.value;
      } else {
        mutated[key] = corruptStorageValue(mutated[key], e.fault.mode ?? "corrupt-json", r);
      }
    }
  }
  return mutated;
}

interface StepRuntime {
  net: NetworkState;
  clockOffset: number;
  advanceClock: (ms: number) => void;
}

async function takeStep(
  cfg: ResolvedConfig,
  app: App,
  step: Step,
  rt: StepRuntime,
  event?: TraceEvent & { type: "step" },
): Promise<{ outcome: "ok" | "skipped" | "failed"; detail?: string }> {
  try {
    if ("press" in step) {
      if (!app.shows(step.press)) return { outcome: "skipped", detail: "not shown" };
      await app.press(step.press);
    } else if ("type" in step) {
      if (!app.shows(step.type)) return { outcome: "skipped", detail: "not shown" };
      await app.clear(step.type);
      await app.type(step.type, step.text);
    } else if ("scroll" in step) {
      if (!app.shows(step.scroll)) return { outcome: "skipped", detail: "not shown" };
      await app.scroll(step.scroll, step.distance);
    } else if ("back" in step) {
      await app.back();
    } else if ("lifecycle" in step) {
      await app.setLifecycle(step.lifecycle);
    } else if ("network" in step) {
      const state = typeof step.network === "string" ? { kind: step.network } : step.network;
      await app.setNetworkState(state);
    } else if ("host" in step) {
      await app.host.send(step.host, step.data ?? null);
    } else if ("clockSkew" in step) {
      const clock = app.clock;
      if (!clock) return { outcome: "skipped", detail: "no manual clock" };
      rt.clockOffset += step.clockSkew;
      clock.setSystemTime(EPOCH + rt.net.now + rt.clockOffset);
      return { outcome: "ok", detail: `${step.clockSkew >= 0 ? "+" : ""}${step.clockSkew}ms` };
    } else if ("sleep" in step) {
      const clock = app.clock;
      if (!clock) return { outcome: "skipped", detail: "no manual clock" };
      await clock.fastForward(step.sleep);
      rt.advanceClock(step.sleep);
      await app.wake();
      return { outcome: "ok", detail: `slept ${step.sleep}ms` };
    } else if ("failImages" in step) {
      await app.failImages(step.failImages);
    } else if ("failOpenUrls" in step) {
      await app.failOpenUrls(step.failOpenUrls);
    } else if ("viewport" in step) {
      await app.setViewport(step.viewport[0], step.viewport[1]);
    } else if ("colorScheme" in step) {
      await app.setColorScheme(step.colorScheme);
    } else if ("explore" in step) {
      const r = rng(step.explore);
      const targets = collectExploreTargets(app, app.accessibility(), r);
      // Occasionally try navigating back (falls through transparently on ERR_NSH_TEST_NO_BACK).
      if ((targets.length >= 2 && r.chance(0.1)) || targets.length === 0) {
        if (event) event.detail = "back";
        try {
          await app.back();
          return { outcome: "ok", detail: "back" };
        } catch (e) {
          if (appError(e)) throw e;
          const code = (e as { code?: string }).code;
          if (!code || !code.startsWith("ERR_NSH_TEST_")) throw e;
          if (event) delete event.detail;
        }
      }
      if (targets.length === 0) return { outcome: "skipped", detail: "no interactive controls" };
      // Occasionally scroll a container when multiple controls exist.
      if (targets.length >= 3 && r.chance(0.08)) {
        const anchor = r.pick(targets);
        const sel = anchor.kind === "input" ? anchor.sel : selectorForNode(app, anchor.node, r);
        if (sel) {
          const dist = r.pick([-300, 300, 600]);
          const desc = `scroll ${dist} ${sel}`;
          if (event) event.detail = desc;
          try {
            await app.scroll(sel, dist);
            return { outcome: "ok", detail: desc };
          } catch (e) {
            if (appError(e)) throw e;
            if (event) delete event.detail;
          }
        }
      }
      const pool = [...targets];
      while (pool.length > 0) {
        const idx = r.int(0, pool.length - 1);
        const target = pool.splice(idx, 1)[0];
        if (target.kind === "input") {
          const text = r.pick(EXPLORE_INPUTS);
          const submit = r.chance(0.55);
          const summary = text.length > 24 ? `${text.slice(0, 24)}…` : text;
          const baseDesc = `type ${JSON.stringify(summary)} into ${target.sel}`;
          const desc = submit ? `type+submit ${JSON.stringify(summary)} into ${target.sel}` : baseDesc;
          if (event) event.detail = desc;
          try {
            await app.clear(target.sel);
            await app.type(target.sel, text);
          } catch (e) {
            if (appError(e)) throw e;
            const code = (e as { code?: string }).code;
            if (code && code.startsWith("ERR_NSH_TEST_")) {
              if (event) delete event.detail;
              continue;
            }
            throw e;
          }
          if (submit) {
            try {
              await app.submit(target.sel);
            } catch (e) {
              if (appError(e)) throw e;
              const code = (e as { code?: string }).code;
              if (code && code.startsWith("ERR_NSH_TEST_")) {
                if (event) event.detail = baseDesc;
                return { outcome: "ok", detail: baseDesc };
              }
              throw e;
            }
          }
          return { outcome: "ok", detail: desc };
        }
        const sel = selectorForNode(app, target.node, r);
        if (!sel) continue;
        if (event) event.detail = sel;
        try {
          await app.press(sel);
          return { outcome: "ok", detail: sel };
        } catch (e) {
          if (appError(e)) throw e;
          const code = (e as { code?: string }).code;
          if (code && code.startsWith("ERR_NSH_TEST_")) {
            if (event) delete event.detail;
            continue;
          }
          throw e;
        }
      }
      return { outcome: "skipped", detail: "no visible interactive controls" };
    } else {
      const action = cfg.actions.find((a) => "custom" in a && a.custom === step.custom);
      if (!action || !("custom" in action)) return { outcome: "failed", detail: `no custom action "${step.custom}"` };
      await action.run(app, rng(step.seed));
    }
    return { outcome: "ok" };
  } catch (e) {
    if (appError(e)) {
      if (event) event.outcome = "failed";
      throw e;
    }
    const code = (e as { code?: string }).code;
    if (code && code.startsWith("ERR_NSH_TEST_")) return { outcome: "skipped", detail: code };
    return { outcome: "failed", detail: e instanceof Error ? e.message : String(e) };
  }
}

function isOptionalEpisode(cfg: ResolvedConfig, e: Episode): boolean {
  if (e.source === "optional-outage") return true;
  if (e.fault.kind === "module" || e.fault.kind === "storage") return false;
  return cfg.optionalTargets.includes(e.match);
}

function wrapModules(
  cfg: ResolvedConfig,
  scenario: Scenario,
  net: NetworkState,
  trace: TraceEvent[],
  scheduleTimer: (at: number, fire: () => void) => void,
): OpenOptions["modules"] {
  const modEpisodes = scenario.episodes.filter((e): e is Episode & { fault: Extract<Episode["fault"], { kind: "module" }> } => e.fault.kind === "module");
  if (modEpisodes.length === 0) return cfg.open.modules;
  const base = cfg.open.modules ?? {};
  const wrapped: Record<string, Record<string, {} | null | ((...args: any[]) => unknown)>> = {};
  for (const [m, exportsMap] of Object.entries(base)) wrapped[m] = { ...exportsMap };

  const targets = new Map<string, { mod: string; exp: string; episodes: typeof modEpisodes }>();
  for (const e of modEpisodes) {
    const key = `${e.fault.module}::${e.fault.export}`;
    let entry = targets.get(key);
    if (!entry) targets.set(key, (entry = { mod: e.fault.module, exp: e.fault.export, episodes: [] }));
    entry.episodes.push(e);
  }

  const counts = new Map<string, number>();
  for (const [key, { mod, exp, episodes }] of targets) {
    wrapped[mod] ??= {};
    const orig = wrapped[mod][exp];
    wrapped[mod][exp] = (...args: unknown[]) => {
      const t = net.now;
      const nth = counts.get(key) ?? 0;
      counts.set(key, nth + 1);
      for (const e of episodes) {
        if (t < e.start || t >= e.end) continue;
        const r = rng(hash32(scenario.seed, "module", e.id, key, nth));
        if (!r.chance(e.p)) continue;
        const errMsg = e.fault.error ?? `injected module error in ${mod}.${exp} (nsh-chaos)`;
        const delay = e.fault.delay ? r.range(e.fault.delay) : 0;
        trace.push({ type: "module", t, module: mod, export: exp, fault: "module-error", error: errMsg });
        if (delay > 0) {
          return new Promise((_, reject) => scheduleTimer(t + delay, () => reject(new Error(errMsg))));
        }
        throw new Error(errMsg);
      }
      trace.push({ type: "module", t, module: mod, export: exp, fault: null, error: null });
      return typeof orig === "function" ? (orig as (...a: unknown[]) => unknown)(...args) : orig;
    };
  }
  return wrapped;
}

function probe(
  cfg: ResolvedConfig,
  app: App,
  busyLoading: boolean,
): { state: ProbeState; loading: boolean; error: boolean; ready: boolean; blank: boolean } {
  const p = cfg.probes;
  const loading = p.loading ? app.shows(p.loading) : busyLoading;
  const error = !!p.error && app.shows(p.error);
  const ready = !!p.ready && app.shows(p.ready);
  const blank = app.texts().every((t) => t.trim() === "");
  const state: ProbeState = error ? "error" : loading ? "loading" : ready ? "ready" : blank ? "blank" : "other";
  return { state, loading, error, ready, blank };
}

/** Runs one scenario to its end (or the app's first error) and judges it. */
export async function runScenario(cfg: ResolvedConfig, scenario: Scenario): Promise<Outcome> {
  const trace: TraceEvent[] = [{ type: "start", t: 0, version: 1, seed: scenario.seed, scenario }];
  const violations: Violation[] = [];
  const skipped: Record<string, string> = {};
  const telemetryRecords: TelemetryRecord[] = [];
  const net: NetworkState = {
    now: 0,
    stepTick: -1,
    requests: [],
    onRequest: (request) => trace.push({ type: "request", t: request.t, request }),
    telemetry: telemetryRecords,
    onTelemetry: (record) => trace.push({ type: "telemetry", t: record.t, record }),
  };
  const o = cfg.oracles;
  const violate = (v: Violation) => {
    violations.push(v);
    trace.push({ type: "violation", ...v });
  };

  const rt: StepRuntime = {
    net,
    clockOffset: 0,
    advanceClock: (ms) => {
      net.now += ms;
      // Nobody saw the screen while the device slept: a stretch of loading or blank does not count that time.
      if (loadingSince !== null) loadingSince += ms;
      if (blankSince !== null) blankSince += ms;
    },
  };
  const pendingTimers: { at: number; fire: () => void }[] = [];
  const flushTimers = () => {
    for (;;) {
      let earliest = -1;
      for (let i = 0; i < pendingTimers.length; i++) {
        if (pendingTimers[i].at <= net.now && (earliest === -1 || pendingTimers[i].at < pendingTimers[earliest].at)) {
          earliest = i;
        }
      }
      if (earliest === -1) break;
      const timer = pendingTimers.splice(earliest, 1)[0];
      timer.fire();
    }
  };

  const wsState: WsState = {
    get now() {
      return net.now;
    },
    get stepTick() {
      return net.stepTick;
    },
    events: [],
    onEvent: (event) => trace.push({ type: "ws", t: event.t, event }),
  };
  const pendingWsDownstream: WsBridgeDownstream[] = [];
  const wsHub = createWsHub(
    cfg,
    scenario,
    wsState,
    (msg) => pendingWsDownstream.push(msg),
    (at, fire) => pendingTimers.push({ at, fire }),
  );
  net.wsBridge = (path, body) => wsHub.handleBridge(path, body);
  const flushWs = async (a: App) => {
    while (pendingWsDownstream.length > 0) {
      const msg = pendingWsDownstream.shift()!;
      await a.host.send(WS_HOST_EVENT, msg);
    }
  };

  // Events in time order: episode edges (offline ones also change the network state the app reads) and steps.
  type Due = { t: number; order: number; run: (app: App) => Promise<void> };
  const due: Due[] = [];
  for (const e of scenario.episodes) {
    due.push({ t: e.start, order: 0, run: async (app) => {
      trace.push({ type: "episode", t: e.start, phase: "start", episode: e.id, source: e.source, fault: e.fault });
      if (e.fault.kind === "offline") {
        net.stepTick = net.now;
        await app.setNetworkState({ kind: "none" });
      }
    } });
    due.push({ t: e.end, order: 0, run: async (app) => {
      trace.push({ type: "episode", t: e.end, phase: "end", episode: e.id, source: e.source, fault: e.fault });
      if (e.fault.kind === "offline" && !activeOffline(scenario.episodes, e.end)) {
        net.stepTick = net.now;
        await app.setNetworkState({ kind: "wifi" });
      }
    } });
  }
  scenario.steps.forEach((s, i) => due.push({ t: s.t, order: 1 + i, run: async (app) => {
    net.stepTick = net.now;
    const event: TraceEvent & { type: "step" } = { type: "step", t: net.now, step: s.step, outcome: "ok" };
    trace.push(event); // before the step, so the requests it causes come after it
    Object.assign(event, await takeStep(cfg, app, s.step, rt, event));
  } }));
  if (cfg.recoveryPresses.length > 0) {
    due.push({ t: scenario.faultEnd, order: Number.MAX_SAFE_INTEGER, run: async (app) => {
      for (const sel of cfg.recoveryPresses) {
        net.stepTick = net.now;
        const event: TraceEvent & { type: "step" } = { type: "step", t: net.now, step: { press: sel }, outcome: "ok" };
        trace.push(event);
        Object.assign(event, await takeStep(cfg, app, { press: sel }, rt, event));
      }
    } });
  }
  due.sort((a, b) => a.t - b.t || a.order - b.order);

  let app: App | null = null;
  let lastState: ProbeState | null = null;
  let loadingSince: number | null = null;
  let blankSince: number | null = null;
  let maxLoadingMs = 0;
  let maxBlankMs = 0;
  let loadingReported = false;
  let blankReported = false;
  let isolationReported = false;
  let errorProbeAt: number | null = null;
  let recoveryMs: number | null = null;
  let screenshotTaken = false;
  let sawBusy = false;
  let lastBusySample = -Infinity;
  let lastBusyValue = false;
  const busySampleEvery = o.maxLoading !== null ? Math.min(500, Math.max(scenario.tick, Math.floor(o.maxLoading / 4))) : 500;
  const brokenInvariants = new Set<string>();

  // Deterministic render/layout tracking via app.workCounts() (headless).
  // Sampled every tick (measured: no visible cost); the rates are the peak over a sliding 1 s window.
  let startWork: { commits: number; mountItems: number; layouts: number } | null = null;
  let totalCommits = 0;
  let totalMountItems = 0;
  let totalLayouts = 0;
  let commitRate = 0;
  let layoutRate = 0;
  let commitPeakAt = 0;
  let layoutPeakAt = 0;
  let lastWork: { commits: number; mountItems: number; layouts: number } | null = null;
  const workWindow: { t: number; commits: number; layouts: number }[] = [];

  const readWork = (a: App): { commits: number; mountItems: number; layouts: number } | null => {
    try {
      const wc = a.workCounts();
      return { commits: wc.commits, mountItems: wc.mountItems, layouts: wc.layouts };
    } catch {
      return null;
    }
  };

  /** Adds the work of the tick that began at `from` and updates the peaks over the last second. The work of a tick a
   * step was taken in does not count: typing a long text or a drag commits once per event, as the user asked.
   * Layouts count only when they keep coming: one commit that mounts a big screen lays out thousands of views once,
   * which is not thrashing. So a tick a step was taken in (the user opened that screen) counts none, and neither
   * does the heaviest tick of the window (the screen a response or a timer brought). */
  const sampleWork = (a: App, from: number) => {
    const w = lastWork && readWork(a);
    if (!w || !lastWork) return;
    const now = net.now;
    const secs = Math.max(1, (now - from) / 1_000); // a sleep step's tick is longer than a second: its mean
    const stepped = net.stepTick >= from;
    const commits = stepped ? 0 : (w.commits - lastWork.commits) / secs;
    const layouts = stepped ? 0 : (w.layouts - lastWork.layouts) / secs;
    workWindow.push({ t: now, commits, layouts });
    lastWork = w;
    while (workWindow[0].t <= now - 1_000) workWindow.shift();
    let c = 0;
    let l = 0;
    let heaviest = 0;
    for (const x of workWindow) {
      c += x.commits;
      l += x.layouts;
      heaviest = Math.max(heaviest, x.layouts);
    }
    c = Math.round(c);
    l = Math.round(l - heaviest);
    if (c > commitRate) {
      commitRate = c;
      commitPeakAt = now;
    }
    if (l > layoutRate) {
      layoutRate = l;
      layoutPeakAt = now;
    }
  };

  const observe = (a: App) => {
    const now = net.now;
    let busyLoading = false;
    if (!cfg.probes.loading && o.maxLoading !== null) {
      if (now - lastBusySample >= busySampleEvery) {
        lastBusySample = now;
        lastBusyValue = hasBusyNode(a.accessibility());
        if (lastBusyValue) sawBusy = true;
      }
      busyLoading = lastBusyValue;
    }
    const s = probe(cfg, a, busyLoading);
    if (s.state !== lastState) {
      trace.push({ type: "probe", t: now, state: s.state });
      lastState = s.state;
    }
    loadingSince = s.loading ? loadingSince ?? now : null;
    blankSince = s.blank ? blankSince ?? now : null;
    if (loadingSince !== null) {
      maxLoadingMs = Math.max(maxLoadingMs, now - loadingSince);
      if (o.maxLoading !== null && !loadingReported && now - loadingSince > o.maxLoading) {
        loadingReported = true;
        const via = cfg.probes.loading ? "" : " (via accessibility busy)";
        violate({ oracle: "loading-timeout", t: now, message: `loading shown for ${fmt(now - loadingSince)} without a break${via} (limit ${fmt(o.maxLoading)}), since ${fmt(loadingSince)}` });
      }
    }
    if (blankSince !== null) {
      maxBlankMs = Math.max(maxBlankMs, now - blankSince);
      if (o.maxBlank !== null && !blankReported && now - blankSince > o.maxBlank) {
        blankReported = true;
        violate({ oracle: "blank-screen", t: now, message: `no text on screen for ${fmt(now - blankSince)} (limit ${fmt(o.maxBlank)}), since ${fmt(blankSince)}` });
      }
    }
    if (s.error && errorProbeAt === null) errorProbeAt = now;
    if (o.dependencyIsolation && cfg.optionalPatterns.length > 0 && !isolationReported && cfg.probes.error) {
      const active = scenario.episodes.filter((e) => now >= e.start && now < e.end);
      const hasOptional = active.some((e) => isOptionalEpisode(cfg, e));
      const hasCore = active.some((e) => !isOptionalEpisode(cfg, e));
      const coreFailed = net.requests.some((r) => failed(r) && !cfg.optionalPatterns.some((p) => matches(p, r.method, r.url)));
      if (hasOptional && !hasCore && !coreFailed && s.error) {
        isolationReported = true;
        violate({ oracle: "dependency-isolation", t: now, message: `core screen entered error state while only optional endpoints were faulted` });
      }
    }
    const hasRecoveryProbe = Boolean(cfg.probes.loading || cfg.probes.error || cfg.probes.ready);
    if (hasRecoveryProbe && now >= scenario.faultEnd && recoveryMs === null) {
      const back = cfg.probes.ready ? s.ready && !s.error : !s.loading && !s.error && !s.blank;
      if (back) recoveryMs = now - scenario.faultEnd;
    }
    for (const inv of cfg.invariants) {
      if (brokenInvariants.has(inv.name)) continue;
      const message = inv.check({ app: a, now, requests: net.requests, wsEvents: wsState.events, telemetry: telemetryRecords, scenario });
      if (message) {
        brokenInvariants.add(inv.name);
        violate({ oracle: `invariant:${inv.name}`, t: now, message });
      }
    }
  };

  try {
    const modules = wrapModules(cfg, scenario, net, trace, (at, fire) => pendingTimers.push({ at, fire }));
    const storage = applyStorageFaults(cfg, scenario);
    const openOpts: OpenOptions = { ...cfg.open, clock: { time: EPOCH }, network: createNetwork(cfg, scenario, net) };
    if (modules !== undefined) openOpts.modules = modules;
    if (storage !== undefined) openOpts.storage = storage;
    app = await open(cfg.entry, openOpts);
    if (cfg.handleDialogs) {
      let dialogCount = 0;
      app.onDialog((dialog) => {
        const r = rng(hash32(scenario.seed, "dialog", dialogCount++));
        const chosen = dialog.buttons.length > 0 ? r.pick(dialog.buttons) : null;
        trace.push({
          type: "step",
          t: net.now,
          step: { press: chosen ?? "dialog:dismiss" },
          outcome: "ok",
          detail: `dialog:${dialog.title ?? dialog.message ?? ""}`,
        });
        return chosen;
      });
    }
    const clock = app.clock!;
    let next = 0;
    startWork = readWork(app);
    lastWork = startWork;
    wsHub.onTick(net.now);
    flushTimers();
    await flushWs(app);
    observe(app);
    while (net.now < scenario.duration) {
      const from = net.now;
      while (next < due.length && due[next].t <= net.now) await due[next++].run(app);
      wsHub.onTick(net.now);
      flushTimers();
      await flushWs(app);
      await clock.runFor(scenario.tick);
      net.now += scenario.tick;
      wsHub.onTick(net.now);
      flushTimers();
      await flushWs(app);
      observe(app);
      sampleWork(app, from);
      if (cfg.screenshot && !screenshotTaken && violations.length > 0) {
        screenshotTaken = true;
        try { await app.screenshot(cfg.screenshot); } catch {}
      }
    }
    const endWork = readWork(app);
    if (startWork && endWork) {
      totalCommits = Math.max(0, endWork.commits - startWork.commits);
      totalMountItems = Math.max(0, endWork.mountItems - startWork.mountItems);
      totalLayouts = Math.max(0, endWork.layouts - startWork.layouts);
      if (o.maxCommitRate !== null && commitRate > o.maxCommitRate) {
        violate({ oracle: "render-storm", t: commitPeakAt, message: `${commitRate} commits in 1 s (limit ${o.maxCommitRate}; ${totalCommits} over the run)` });
      }
      if (o.maxLayoutRate !== null && layoutRate > o.maxLayoutRate) {
        violate({ oracle: "layout-thrash", t: layoutPeakAt, message: `${layoutRate} repeated layouts in 1 s (limit ${o.maxLayoutRate}; ${totalLayouts} over the run)` });
      }
    }
    if (cfg.screenshot && !screenshotTaken) {
      screenshotTaken = true;
      try { await app.screenshot(cfg.screenshot); } catch {}
    }
  } catch (e) {
    const message = appError(e);
    if (message === null) throw e;
    if (o.appErrors) violate({ oracle: errorOracle(message), t: net.now, message: message.split("\n").slice(0, 4).join("\n") });
  } finally {
    wsHub.closeAll();
    app?.dispose();
  }

  const ended = net.now >= scenario.duration;
  if (!cfg.probes.loading && !sawBusy && o.maxLoading !== null) skipped["loading-timeout"] = "no probes.loading selector";
  if (o.dependencyIsolation && cfg.optionalPatterns.length > 0 && !cfg.probes.error) {
    skipped["dependency-isolation"] = "no probes.error selector";
  }
  if (o.recoverWithin !== null) {
    if (!cfg.probes.loading && !cfg.probes.error && !cfg.probes.ready) {
      skipped["recovery"] = "no probes to tell the app is back (probes.ready, or probes.loading / probes.error)";
    } else if (ended && (recoveryMs === null || recoveryMs > o.recoverWithin)) {
      violate({ oracle: "recovery", t: scenario.faultEnd + o.recoverWithin, message: recoveryMs === null
        ? `not back ${fmt(scenario.duration - scenario.faultEnd)} after faults stopped at ${fmt(scenario.faultEnd)} (limit ${fmt(o.recoverWithin)}); last state: ${lastState}`
        : `back only ${fmt(recoveryMs)} after faults stopped (limit ${fmt(o.recoverWithin)})` });
    }
  }

  const found = checkRequests(cfg, net.requests);
  for (const v of found.violations) violate(v);
  const wsFound = checkWsEvents(cfg, wsState.events);
  for (const v of wsFound.violations) violate(v);
  const telFound = checkTelemetry(cfg, telemetryRecords, net.requests, wsState.events, violations, scenario, errorProbeAt);
  for (const v of telFound.violations) violate(v);
  violations.sort((a, b) => a.t - b.t);
  // The request, WS & telemetry oracles judge after the run: put their events where they happened (the sort is stable).
  trace.sort((a, b) => (a.type === "end" ? 1 : 0) - (b.type === "end" ? 1 : 0) || a.t - b.t);

  const combinedSig = wsState.events.length === 0
    ? found.signature
    : hash32(found.signature, wsFound.signature).toString(16).padStart(8, "0");

  const metrics: Metrics = {
    requests: net.requests.length,
    unrouted: net.requests.filter((r) => r.unrouted).length,
    failedRequests: found.failedRequests,
    maxEndpointRate: found.maxEndpointRate,
    maxTotalRate: found.maxTotalRate,
    maxInflight: found.maxInflight,
    maxLoadingMs,
    maxBlankMs,
    recoveryMs,
    commits: totalCommits,
    mountItems: totalMountItems,
    layouts: totalLayouts,
    maxCommitRate: commitRate,
    maxLayoutRate: layoutRate,
    wsConnects: wsFound.wsConnects,
    wsFailedConnects: wsFound.wsFailedConnects,
    maxWsConnectRate: wsFound.maxWsConnectRate,
    wsFramesIn: wsFound.wsFramesIn,
    wsFramesOut: wsFound.wsFramesOut,
    wsDroppedFrames: wsFound.wsDroppedFrames,
    telemetryExports: telFound.telemetryExports,
    telemetrySpans: telFound.telemetrySpans,
    telemetryErrorSpans: telFound.telemetryErrorSpans,
    maxTelemetrySpanMs: telFound.maxTelemetrySpanMs,
    telemetryDetected: telFound.telemetryDetected,
    signature: combinedSig,
  };
  trace.push({ type: "end", t: net.now, metrics });
  const coverage = extractCoverage(trace);
  return { violations, metrics, skipped, trace, coverage };
}

function trimToDuration(scenario: Scenario, duration: number, faultEnd: number): Scenario {
  return {
    ...scenario,
    duration,
    faultEnd,
    episodes: scenario.episodes
      .filter((e) => e.start < faultEnd && e.start < duration)
      .map((e) => ({ ...e, end: Math.min(e.end, faultEnd, duration) }))
      .filter((e) => e.end > e.start),
    steps: scenario.steps.filter((s) => s.t < duration),
  };
}

/** Fine-grained minimization:
 * 1. ddmin removes redundant episodes and steps;
 * 2. binary search shortens scenario duration (keeping recovery span intact for `recovery`);
 * 3. narrows each remaining episode's [start, end) window and tries setting p = 1;
 * 4. shifts remaining steps earlier when they still reproduce the failure. */
async function minimize(cfg: ResolvedConfig, scenario: Scenario, oracle: string, initialViolAt: number): Promise<RunResult["minimized"]> {
  type Item = { kind: "episode" | "step"; index: number };
  const all: Item[] = [
    ...scenario.episodes.map((_, index) => ({ kind: "episode" as const, index })),
    ...scenario.steps.map((_, index) => ({ kind: "step" as const, index })),
  ];
  const build = (items: Item[]): Scenario => ({
    ...scenario,
    episodes: scenario.episodes.filter((_, i) => items.some((x) => x.kind === "episode" && x.index === i)),
    steps: scenario.steps.filter((_, i) => items.some((x) => x.kind === "step" && x.index === i)),
  });
  let runs = 0;
  let best: { scenario: Scenario; trace: TraceEvent[]; violAt: number } | null = null;
  const maxRuns = cfg.shrink!.maxRuns;

  const tryCandidate = async (candidate: Scenario): Promise<boolean> => {
    if (runs >= maxRuns) return false;
    runs++;
    const out = await runScenario(cfg, candidate);
    const hit = out.violations.find((v) => v.oracle === oracle);
    if (hit) {
      best = { scenario: candidate, trace: out.trace, violAt: hit.t };
      return true;
    }
    return false;
  };

  // Phase 1: ddmin over episodes and steps.
  let items = all;
  if (items.length > 0 && !(await tryCandidate(build([])))) {
    let n = 2;
    while (items.length >= 2 && runs < maxRuns) {
      const size = Math.ceil(items.length / n);
      let reduced = false;
      for (let i = 0; i < n && runs < maxRuns; i++) {
        const candidate = [...items.slice(0, i * size), ...items.slice((i + 1) * size)];
        if (candidate.length < items.length && (await tryCandidate(build(candidate)))) {
          items = candidate;
          n = Math.max(n - 1, 2);
          reduced = true;
          break;
        }
      }
      if (!reduced) {
        if (n >= items.length) break;
        n = Math.min(items.length, n * 2);
      }
    }
  }

  const currentScenario = (): Scenario => (best ? best.scenario : scenario);
  const currentViolAt = (): number => (best ? best.violAt : initialViolAt);

  // Phase 2: narrow each remaining episode's [start, end) window and simplify p -> 1.
  const epCount = currentScenario().episodes.length;
  for (let idx = 0; idx < epCount && runs < maxRuns; idx++) {
    if (currentScenario().episodes[idx].fault.kind === "storage") continue;
    const replaceEp = (fn: (e: Episode) => Episode): Scenario => {
      const c = currentScenario();
      return { ...c, episodes: c.episodes.map((e, i) => (i === idx ? fn(e) : e)) };
    };
    if (currentScenario().episodes[idx].p < 1 && runs < maxRuns) {
      await tryCandidate(replaceEp((e) => ({ ...e, p: 1 })));
    }
    // Pull `end` earlier.
    {
      const ep = currentScenario().episodes[idx];
      let lo = ep.start + 500;
      let hi = ep.end;
      while (hi - lo >= 500 && runs < maxRuns) {
        const mid = Math.round(((lo + hi) / 2) / 100) * 100;
        if (mid <= ep.start) break;
        if (await tryCandidate(replaceEp((e) => ({ ...e, end: mid })))) hi = mid;
        else lo = mid;
      }
    }
    // Push `start` later.
    {
      const ep = currentScenario().episodes[idx];
      let lo = ep.start;
      let hi = ep.end - 500;
      while (hi - lo >= 500 && runs < maxRuns) {
        const mid = Math.round(((lo + hi) / 2) / 100) * 100;
        if (mid >= ep.end) break;
        if (await tryCandidate(replaceEp((e) => ({ ...e, start: mid })))) lo = mid;
        else hi = mid;
      }
    }
  }

  // Phase 3: shift remaining steps earlier while keeping order (before duration trimming so early crashes shrink fully).
  const stepCount = currentScenario().steps.length;
  for (let idx = 0; idx < stepCount && runs < maxRuns; idx++) {
    const c = currentScenario();
    const prevT = idx > 0 ? c.steps[idx - 1].t : 0;
    let hi = c.steps[idx].t;
    if (hi - prevT < 500) continue;
    let lo = prevT;
    // Try shifting right to `lo` first (often succeeds in 1 run).
    const moveStep = (t: number): Scenario => {
      const cur = currentScenario();
      return { ...cur, steps: cur.steps.map((s, i) => (i === idx ? { ...s, t } : s)) };
    };
    if (await tryCandidate(moveStep(lo))) continue;
    while (hi - lo >= 500 && runs < maxRuns) {
      const mid = Math.round(((lo + hi) / 2) / 100) * 100;
      if (await tryCandidate(moveStep(mid))) hi = mid;
      else lo = mid;
    }
  }

  // Phase 4: shorten scenario duration (binary search).
  if (runs < maxRuns) {
    const cur = currentScenario();
    const minWindow = Math.max(1_000, cur.tick * 4);
    if (oracle === "recovery") {
      // Preserve recovery tail length so shortening never creates a fake recovery timeout.
      const recoverySpan = Math.max(0, cur.duration - cur.faultEnd);
      const minFaultEnd = Math.max(minWindow, cur.episodes.reduce((m, e) => Math.max(m, e.start + 500), minWindow));
      if (cur.faultEnd - minFaultEnd >= 1_000) {
        let lo = minFaultEnd;
        let hi = cur.faultEnd;
        while (hi - lo >= 1_000 && runs < maxRuns) {
          const mid = Math.round(((lo + hi) / 2) / 250) * 250;
          const next = trimToDuration(currentScenario(), mid + recoverySpan, mid);
          if (await tryCandidate(next)) hi = mid;
          else lo = mid;
        }
      }
    } else {
      // Jump straight near the violation timestamp first, then binary search.
      const violAt = currentViolAt();
      const quick = Math.max(minWindow, Math.ceil((violAt + Math.max(500, cur.tick * 4)) / 500) * 500);
      if (quick < cur.duration) {
        await tryCandidate(trimToDuration(cur, quick, Math.min(cur.faultEnd, quick)));
      }
      let hi = currentScenario().duration;
      let lo = minWindow;
      while (hi - lo >= 1_000 && runs < maxRuns) {
        const mid = Math.round(((lo + hi) / 2) / 250) * 250;
        const c = currentScenario();
        if (await tryCandidate(trimToDuration(c, mid, Math.min(c.faultEnd, mid)))) hi = mid;
        else lo = mid;
      }
    }
  }

  if (best === null) return undefined;
  const found = best as { scenario: Scenario; trace: TraceEvent[] };
  return { scenario: found.scenario, runs, trace: found.trace };
}

/** Runs a scenario and, when it fails, checks it replays the same way and minimizes it. */
export async function runAndExplain(
  cfg: ResolvedConfig,
  scenario: Scenario,
  extra?: { mutated?: boolean; onPrimaryStart?: () => void; onPrimaryEnd?: () => void },
): Promise<RunResult> {
  const t0 = Date.now();
  extra?.onPrimaryStart?.();
  let out: Outcome;
  try {
    out = await runScenario(cfg, scenario);
  } finally {
    extra?.onPrimaryEnd?.();
  }
  const passed = out.violations.length === 0;
  const result: RunResult = {
    seed: scenario.seed,
    passed,
    violations: out.violations,
    metrics: out.metrics,
    skipped: out.skipped,
    scenario,
    reproducible: null,
    coverage: out.coverage,
    telemetry: cfg.telemetry !== null,
    ...(extra?.mutated ? { mutated: true } : {}),
    wallMs: 0,
  };
  if (!passed || cfg.traceAll) result.trace = out.trace;
  if (!passed) {
    if (cfg.checkReproducible) {
      const again = await runScenario(cfg, scenario);
      const oraclesOf = (o: Outcome) => [...new Set(o.violations.map((v) => v.oracle))].sort().join(",");
      result.reproducible = again.metrics.signature === out.metrics.signature && oraclesOf(again) === oraclesOf(out);
    }
    if (cfg.shrink) result.minimized = await minimize(cfg, scenario, out.violations[0].oracle, out.violations[0].t);
  }
  result.wallMs = Date.now() - t0;
  return result;
}
