import type { Duration } from "./types";

/** Milliseconds from a number (ms) or a string with a unit (`ms`, `s`, `m`, `h`). */
export function ms(value: Duration, what = "duration"): number {
  if (typeof value === "number") {
    if (!Number.isFinite(value) || value < 0) throw new Error(`nsh-chaos: ${what} must be a finite number of ms >= 0, got ${value}`);
    return value;
  }
  const m = /^\s*(\d+(?:\.\d+)?)\s*(ms|s|m|h)?\s*$/.exec(value);
  if (!m) throw new Error(`nsh-chaos: ${what} "${value}" is not a duration (try "250ms", "1.5s", "2m")`);
  const n = Number(m[1]);
  const unit = m[2] ?? "ms";
  return Math.round(n * (unit === "ms" ? 1 : unit === "s" ? 1000 : unit === "m" ? 60_000 : 3_600_000));
}

export const METHODS = ["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"] as const;

/** A route or target pattern, as `open`'s `network` reads it: `"<METHOD> <URL>"`, a bare URL meaning GET
 * for routes and any method for targets, `*` matching any text. */
export interface Pattern {
  method: string | null;
  url: RegExp;
  source: string;
}

export function globToRegex(glob: string): RegExp {
  return new RegExp("^" + glob.split("*").map(escapeRegExp).join(".*") + "$");
}

export function pattern(source: string, bareMethod: string | null): Pattern {
  const m = /^([A-Z]+)\s+(\S.*)$/.exec(source.trim());
  const method = m ? m[1] : bareMethod;
  const url = m ? m[2] : source.trim();
  return { method, url: globToRegex(url), source };
}

export function matches(p: Pattern, method: string, url: string): boolean {
  return (p.method === null || p.method === method) && p.url.test(url);
}

function escapeRegExp(s: string): string {
  return s.replace(/[.+?^${}()|[\]\\]/g, "\\$&");
}

/** The endpoint a request counts against: its method and URL without query or fragment. */
export function endpoint(method: string, url: string): string {
  const cut = url.search(/[?#]/);
  return method + " " + (cut < 0 ? url : url.slice(0, cut));
}

export function sentinel(kind: string, payload: unknown): string {
  return `@@nsh-chaos ${kind} ${JSON.stringify(payload)}`;
}
