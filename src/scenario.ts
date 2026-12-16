// One seed → one scenario: which presets, which fault episodes when, what the user does when.

import type { ResolvedConfig } from "./config";
import { arrivals, drawAction, PRESETS, stepsOf, type Draft, type PresetContext } from "./presets";
import { rng } from "./rng";
import type { Scenario, ScheduledStep } from "./types";
import { ms } from "./util";

export function generateScenario(cfg: ResolvedConfig, seed: number): Scenario {
  const r = rng(seed);
  const faultEnd = cfg.duration - cfg.recovery;
  const ctx: PresetContext = {
    duration: cfg.duration,
    faultEnd,
    targets: cfg.targets,
    optionalTargets: cfg.optionalTargets,
    storageKeys: Object.keys(cfg.open.storage ?? {}),
    actions: cfg.actions,
    actionRate: cfg.actionRate,
  };

  // Each configured preset joins with even odds; at least one does.
  let chosen = cfg.presets.filter(() => r.chance(0.5));
  if (chosen.length === 0 && cfg.presets.length > 0) chosen = [r.pick(cfg.presets)];

  const drafts: Draft[] = [];
  const steps: ScheduledStep[] = [];
  for (const name of chosen) {
    const preset = PRESETS.find((p) => p.name === name)!;
    const drawn = preset.draw(r.fork("preset", name), ctx);
    drafts.push(...drawn.episodes);
    steps.push(...drawn.steps);
  }
  for (const f of cfg.faults) {
    drafts.push({ source: "custom", start: ms(f.start, "faults.start"), end: ms(f.end, "faults.end"), match: f.match ?? "*", p: f.p ?? 1, fault: f.fault });
  }
  if (cfg.actions.length > 0) {
    const ar = r.fork("actions");
    for (const t of arrivals(ar, cfg.actionRate, 0, faultEnd)) steps.push(...stepsOf(ar, drawAction(ar, cfg.actions), t, ctx));
  }

  steps.sort((a, b) => a.t - b.t);
  return {
    version: 1,
    seed,
    presets: chosen,
    duration: cfg.duration,
    tick: cfg.tick,
    faultEnd,
    episodes: drafts.map((d, id) => ({ id, ...d })),
    steps,
  };
}
