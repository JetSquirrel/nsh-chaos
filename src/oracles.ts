// The built-in oracles that read the request log after a run: properties every NSH app that talks to a network
// should keep, whatever it does. (Loading, blank screen, recovery, app errors and invariants are watched while
// the run goes, in run.ts.)
//
// Times are quantized to the tick: a request is recorded at the start of the tick it was made in, so a measured
// gap may be up to one tick short of the real one. Every comparison allows for that.

import type { ResolvedConfig } from "./config";
import { failed } from "./network";
import { hash32 } from "./rng";
import type { RequestRecord, Violation } from "./types";

function fmt(t: number): string {
  return `${(t / 1000).toFixed(2)}s`;
}

/** The largest number of requests in any window of `width` ms, and the time it is first reached. */
function peakRate(times: number[], width: number): { peak: number; at: number } {
  let peak = 0;
  let at = 0;
  let lo = 0;
  for (let hi = 0; hi < times.length; hi++) {
    while (times[hi] - times[lo] >= width) lo++;
    if (hi - lo + 1 > peak) {
      peak = hi - lo + 1;
      at = times[hi];
    }
  }
  return { peak, at };
}

function median(xs: number[]): number {
  const s = [...xs].sort((a, b) => a - b);
  return s.length === 0 ? 0 : s[Math.floor((s.length - 1) / 2)];
}

function mean(xs: number[]): number {
  return xs.reduce((a, b) => a + b, 0) / Math.max(1, xs.length);
}

export interface RequestFindings {
  violations: Violation[];
  maxEndpointRate: number;
  maxTotalRate: number;
  maxInflight: number;
  failedRequests: number;
  signature: string;
}

export function checkRequests(cfg: ResolvedConfig, requests: RequestRecord[]): RequestFindings {
  const violations: Violation[] = [];
  const o = cfg.oracles;
  const byEndpoint = new Map<string, RequestRecord[]>();
  for (const r of requests) {
    const list = byEndpoint.get(r.endpoint);
    if (list) list.push(r);
    else byEndpoint.set(r.endpoint, [r]);
  }

  // Rates: a retry storm, a polling loop gone wrong, a render loop that fetches.
  const total = peakRate(requests.map((r) => r.t), 1000);
  if (o.maxTotalRate !== null && total.peak > o.maxTotalRate) {
    violations.push({ oracle: "total-rate", t: total.at, message: `${total.peak} requests in 1 s (limit ${o.maxTotalRate})` });
  }
  let maxEndpointRate = 0;
  for (const [ep, list] of byEndpoint) {
    const rate = peakRate(list.map((r) => r.t), 1000);
    maxEndpointRate = Math.max(maxEndpointRate, rate.peak);
    if (o.maxEndpointRate !== null && rate.peak > o.maxEndpointRate) {
      violations.push({ oracle: "endpoint-rate", t: rate.at, message: `${ep}: ${rate.peak} requests in 1 s (limit ${o.maxEndpointRate})` });
    }
  }

  // Backoff: while an endpoint keeps failing, the app must wait before each retry, and wait longer as it goes.
  // A request is a retry when the last answer the endpoint gave before it was a failure; its gap is the time
  // from that answer to it. Concurrent chains of retries interleave, which is what the endpoint sees, so they
  // count together. A streak is a run of retries; each endpoint reports its first bad streak once. A request a
  // step caused (the user tapping Refresh, the app coming back to the foreground) is not the app's retry
  // policy at work: it ends the streak.
  if (o.backoff !== null) {
    const b = o.backoff;
    for (const [ep, list] of byEndpoint) {
      const streaks: { at: number; gaps: number[] }[] = [];
      let current: { at: number; gaps: number[] } | null = null;
      for (let i = 0; i < list.length; i++) {
        const cur = list[i];
        if (cur.cause === "step") {
          current = null;
          continue;
        }
        let last: RequestRecord | null = null;
        for (let j = 0; j < i; j++) {
          const p = list[j];
          if (p.end !== null && p.end <= cur.t + cfg.tick && (last === null || p.end > last.end!)) last = p;
        }
        if (last !== null && failed(last)) {
          if (current === null) streaks.push((current = { at: last.t, gaps: [] }));
          current.gaps.push(Math.max(0, cur.t - last.end!));
        } else {
          current = null;
        }
      }
      let reported = 0;
      let first: Violation | null = null;
      for (const { at, gaps } of streaks) {
        let message: string | null = null;
        if (gaps.length >= b.minStreak) {
          const med = median(gaps);
          if (med + cfg.tick < b.minGap) message = `${ep} retried ${gaps.length} times in a row while failing, waiting ${med} ms (median) after each failure; at least ${b.minGap} ms expected`;
        }
        if (message === null && gaps.length >= 2 * b.minStreak) {
          const early = mean(gaps.slice(0, b.minStreak));
          const later = mean(gaps.slice(b.minStreak, 2 * b.minStreak));
          if (later + cfg.tick < b.growth * early && later + cfg.tick < b.cap) {
            message = `${ep} retried ${gaps.length} times in a row while failing without backing off: mean wait ${Math.round(early)} ms over the first ${b.minStreak} retries, ${Math.round(later)} ms over the next ${b.minStreak} (expected ×${b.growth}, or ${b.cap} ms)`;
          }
        }
        if (message !== null) {
          reported++;
          first ??= { oracle: "retry-backoff", t: at, message };
        }
      }
      if (first !== null) {
        if (reported > 1) first.message += ` (and ${reported - 1} more streaks like it)`;
        violations.push(first);
      }
    }
  }

  // In flight: requests made and not yet answered (hung ones are not counted: the app may have aborted them).
  const edges: [number, number][] = [];
  for (const r of requests) {
    if (r.end === null) continue;
    edges.push([r.t, 1], [Math.max(r.end, r.t + 1), -1]);
  }
  edges.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  let inflight = 0;
  let maxInflight = 0;
  let inflightAt = 0;
  for (const [t, d] of edges) {
    inflight += d;
    if (inflight > maxInflight) {
      maxInflight = inflight;
      inflightAt = t;
    }
  }
  if (o.maxInflight !== null && maxInflight > o.maxInflight) {
    violations.push({ oracle: "max-inflight", t: inflightAt, message: `${maxInflight} requests in flight at once (limit ${o.maxInflight})` });
  }

  let sig = 0;
  // The app's behaviour, not its timing: NSH hands route calls to the test asynchronously, so under load the tick
  // a request is recorded in can vary by one between runs of the same scenario (see docs/DESIGN.md).
  for (const r of requests) sig = hash32(sig, r.endpoint, r.faults.join(","), r.status ?? -1, r.error ?? "", r.end === null ? -1 : r.end - r.t);
  return {
    violations,
    maxEndpointRate,
    maxTotalRate: total.peak,
    maxInflight,
    failedRequests: requests.filter(failed).length,
    signature: sig.toString(16).padStart(8, "0"),
  };
}

export { fmt };
