// Behavioral coverage extraction and coverage-guided scenario mutation (grey-box DST).
// Extracts deterministic state-space features from each run's trace (probe transitions, endpoint x outcome
// classes, module events, and step interactions) and mutates corpus scenarios that reach new behaviors.

import type { ResolvedConfig } from "./config";
import { arrivals, drawAction, PRESETS, stepsOf, type PresetContext } from "./presets";
import { rng } from "./rng";
import { generateScenario } from "./scenario";
import type { CorruptMode, Episode, RequestRecord, Scenario, ScheduledStep, TraceEvent } from "./types";

function requestOutcomeClass(r: RequestRecord): string {
  if (r.hang) return "hang";
  const corrupt = r.faults.find((f) => f.startsWith("corrupt:"));
  if (corrupt) return corrupt;
  const stream = r.faults.find((f) => f.startsWith("stream"));
  if (stream) return stream;
  if (r.faults.includes("offline")) return "offline";
  if (r.error !== null) return "error";
  return `status:${r.status ?? 0}`;
}

/** Extracts a sorted, deduplicated list of behavioral coverage features from a run's trace. */
export function extractCoverage(trace: readonly TraceEvent[]): string[] {
  const features = new Set<string>();
  let prevProbe: string | null = null;
  const spanNames = new Map<string, string>();
  const spanLinks: { parentId: string; childName: string }[] = [];
  for (const e of trace) {
    if (e.type === "probe") {
      features.add(`probe:${e.state}`);
      if (prevProbe !== null && prevProbe !== e.state) {
        features.add(`transition:${prevProbe}->${e.state}`);
      }
      prevProbe = e.state;
    } else if (e.type === "request") {
      features.add(`req:${e.request.endpoint}:${requestOutcomeClass(e.request)}`);
    } else if (e.type === "ws") {
      features.add(`ws:${e.event.url}:${e.event.fault ?? e.event.kind}`);
    } else if (e.type === "telemetry") {
      features.add(`telemetry:${e.record.format}:${e.record.errorSpans > 0 ? "error" : "ok"}`);
      for (const sp of e.record.spanDetails ?? []) {
        features.add(`otel:span:${sp.name}:${sp.status}`);
        if (sp.spanId) spanNames.set(sp.spanId, sp.name);
        if (sp.parentSpanId) spanLinks.push({ parentId: sp.parentSpanId, childName: sp.name });
      }
    } else if (e.type === "module") {
      features.add(`mod:${e.module}.${e.export}:${e.error ? "error" : "ok"}`);
    } else if (e.type === "step" && e.outcome === "ok") {
      const s = e.step;
      if ("press" in s) features.add(`step:press:${s.press}`);
      else if ("type" in s) features.add(`step:type:${s.type}`);
      else if ("scroll" in s) features.add(`step:scroll:${s.scroll}`);
      else if ("back" in s) features.add("step:back");
      else if ("lifecycle" in s) features.add(`step:lifecycle:${s.lifecycle}`);
      else if ("network" in s) features.add(`step:network:${typeof s.network === "string" ? s.network : s.network.kind ?? "custom"}`);
      else if ("clockSkew" in s) features.add(s.clockSkew < 0 ? "step:clockSkew:back" : "step:clockSkew:fwd");
      else if ("sleep" in s) features.add("step:sleep");
      else if ("failImages" in s) features.add("step:failImages");
      else if ("failOpenUrls" in s) features.add("step:failOpenUrls");
      else if ("viewport" in s) features.add(`step:viewport:${s.viewport[0]}x${s.viewport[1]}`);
      else if ("colorScheme" in s) features.add(`step:colorScheme:${s.colorScheme}`);
      else if ("explore" in s) features.add(`step:explore:${e.detail ?? "control"}`);
      else if ("host" in s) features.add(`step:host:${s.host}`);
      else if ("custom" in s) features.add(`step:custom:${s.custom}`);
    } else if (e.type === "violation") {
      features.add(`violation:${e.oracle}`);
    }
  }
  for (const link of spanLinks) {
    const parentName = spanNames.get(link.parentId);
    if (parentName) features.add(`otel:edge:${parentName}->${link.childName}`);
  }
  return [...features].sort();
}

function cloneScenario(s: Scenario): Scenario {
  return {
    ...s,
    presets: [...s.presets],
    episodes: s.episodes.map((e) => ({ ...e, fault: { ...e.fault } })),
    steps: s.steps.map((x) => ({ t: x.t, step: { ...x.step } })),
  };
}

/** Deterministically mutates a corpus scenario to explore neighboring timings, fault combinations, and step bursts. */
export function mutateScenario(base: Scenario, cfg: ResolvedConfig, seed: number): Scenario {
  const r = rng(seed);
  const next = cloneScenario(base);
  next.seed = seed;
  const faultEnd = next.faultEnd;
  let nextEpisodeId = next.episodes.reduce((m, e) => Math.max(m, e.id + 1), 0);

  const ctx: PresetContext = {
    duration: next.duration,
    faultEnd,
    targets: cfg.targets,
    optionalTargets: cfg.optionalTargets,
    storageKeys: Object.keys(cfg.open.storage ?? {}),
    actions: cfg.actions,
    actionRate: cfg.actionRate,
  };

  const ops = r.int(1, 2);
  for (let op = 0; op < ops; op++) {
    const kind = r.int(0, 4);
    if (kind === 0 && cfg.presets.length > 0) {
      // Layer another preset's episodes and steps on top of the corpus scenario.
      const name = r.pick(cfg.presets);
      const preset = PRESETS.find((p) => p.name === name);
      if (preset) {
        const drawn = preset.draw(r.fork("mutate-preset", op, name), ctx);
        for (const d of drawn.episodes) next.episodes.push({ id: nextEpisodeId++, ...d });
        next.steps.push(...drawn.steps);
        if (!next.presets.includes(name)) next.presets.push(name);
      }
    } else if (kind === 1 && next.episodes.length > 0) {
      // Shift or resize an existing fault window to hit different in-flight race boundaries.
      const ep = r.pick(next.episodes);
      if (ep.fault.kind !== "storage") {
        const len = Math.max(500, ep.end - ep.start);
        const newStart = r.chance(0.4) ? 0 : r.int(0, Math.max(0, faultEnd - 500));
        const newLen = Math.max(500, Math.round(len * (0.4 + r.next() * 1.2)));
        ep.start = newStart;
        ep.end = Math.min(faultEnd, Math.max(newStart + 500, newStart + newLen));
      }
    } else if (kind === 2) {
      // Align a burst of user/explore steps right inside an active fault window to stress races.
      const anchor = next.episodes.length > 0 ? r.pick(next.episodes) : null;
      const from = anchor ? anchor.start : 0;
      const to = anchor ? Math.min(faultEnd, anchor.end) : faultEnd;
      if (cfg.actions.length > 0) {
        const burstAt = r.int(from, Math.max(from, to - 200));
        const count = r.int(2, 4);
        for (let k = 0; k < count; k++) {
          const t = Math.min(faultEnd - 1, burstAt + k * r.int(50, 250));
          next.steps.push(...stepsOf(r, drawAction(r, cfg.actions), t, ctx));
        }
      } else if (next.steps.length > 0) {
        const picked = r.pick(next.steps);
        const burstAt = r.int(from, Math.max(from, to - 200));
        next.steps.push({ t: burstAt, step: { ...picked.step } });
        next.steps.push({ t: Math.min(faultEnd - 1, burstAt + r.int(50, 200)), step: { ...picked.step } });
      } else if (cfg.presets.includes("a11y-explore")) {
        for (const t of arrivals(r, 1.0, from, Math.max(from + 500, to))) {
          next.steps.push({ t, step: { explore: r.int(0, 2 ** 31 - 1) } });
        }
      }
    } else if (kind === 3 && next.episodes.length > 1) {
      // Drop one episode to isolate a sub-combination.
      const idx = r.int(0, next.episodes.length - 1);
      next.episodes.splice(idx, 1);
    } else if (next.episodes.length > 0) {
      // Tune probability or switch to a payload-corruption variant.
      const ep = r.pick(next.episodes);
      if (r.chance(0.5)) {
        ep.p = r.pick([0.3, 0.5, 0.8, 1]);
      } else if (ep.fault.kind !== "module" && ep.fault.kind !== "offline" && ep.fault.kind !== "storage" && ep.fault.kind !== "ws") {
        const mode = r.pick<CorruptMode>(["partial", "empty", "truncate", "graphql-partial"]);
        ep.fault = { kind: "corrupt", mode };
      }
    }
  }

  // Keep scenarios bounded so repeated mutations do not bloat run time.
  if (next.episodes.length > 12) next.episodes.length = 12;
  if (next.steps.length > 80) next.steps.length = 80;
  next.episodes = next.episodes.filter((e) => e.end > e.start);
  next.steps.sort((a, b) => a.t - b.t);
  return next;
}

export interface GuidedOptions {
  /** Fraction of post-warmup iterations that mutate a corpus scenario instead of drawing a fresh seed (0.7). */
  mutateRatio?: number;
  /** Number of initial fresh seeds before mutation begins (default: 25% of seeds, at least 3). */
  warmup?: number;
}

export interface CorpusEntry {
  scenario: Scenario;
  novel: number;
  uses: number;
}

/** Stateful coverage-guided scheduler: yields fresh seeds during warmup, then prioritizes mutating corpus scenarios. */
export class GuidedScheduler {
  readonly seen = new Set<string>();
  readonly corpus: CorpusEntry[] = [];
  private readonly cfg: ResolvedConfig;
  private readonly mutateRatio: number;
  private readonly warmup: number;
  private completed = 0;

  constructor(cfg: ResolvedConfig, totalSeeds: number, opts: GuidedOptions = {}) {
    this.cfg = cfg;
    this.mutateRatio = opts.mutateRatio ?? 0.7;
    this.warmup = opts.warmup ?? Math.min(totalSeeds, Math.max(3, Math.ceil(totalSeeds * 0.25)));
  }

  nextScenario(seed: number): { scenario: Scenario; mutated: boolean } {
    const r = rng(seed);
    if (this.completed >= this.warmup && this.corpus.length > 0 && r.chance(this.mutateRatio)) {
      // Weighted pick favoring entries that discovered more novel features and have been mutated less often.
      const weights = this.corpus.map((c) => (c.novel + 1) / (c.uses + 1));
      const total = weights.reduce((a, b) => a + b, 0);
      let x = r.next() * total;
      let chosen = this.corpus[this.corpus.length - 1];
      for (let i = 0; i < this.corpus.length; i++) {
        x -= weights[i];
        if (x < 0) {
          chosen = this.corpus[i];
          break;
        }
      }
      chosen.uses++;
      return { scenario: mutateScenario(chosen.scenario, this.cfg, seed), mutated: true };
    }
    return { scenario: generateScenario(this.cfg, seed), mutated: false };
  }

  observe(scenario: Scenario, coverage: readonly string[]): number {
    this.completed++;
    let novel = 0;
    for (const f of coverage) {
      if (!this.seen.has(f)) {
        this.seen.add(f);
        novel++;
      }
    }
    if (novel > 0) {
      this.corpus.push({ scenario: cloneScenario(scenario), novel, uses: 0 });
    }
    return novel;
  }
}

export type { ScheduledStep, Episode };
