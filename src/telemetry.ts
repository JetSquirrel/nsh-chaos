// Client-side observability & telemetry verification (Detection plane).
// Parses OpenTelemetry OTLP/JSON (`resourceSpans[].scopeSpans[].spans[]`, as exported by `nsh-otel`)
// as well as generic JSON error beacons, and checks `telemetry-blindspot` and `telemetry-storm`.

import type { ResolvedConfig } from "./config";
import { failed } from "./network";
import { fmt } from "./oracles";
import type { RequestRecord, Scenario, TelemetryRecord, TelemetrySpan, Violation, WsRecord } from "./types";
import { matches } from "./util";

interface OtlpAttr {
  key?: string;
  value?: { stringValue?: string; intValue?: string | number; boolValue?: boolean };
}

interface OtlpSpan {
  name?: string;
  traceId?: string;
  spanId?: string;
  parentSpanId?: string;
  startTimeUnixNano?: string | number;
  endTimeUnixNano?: string | number;
  status?: { code?: number; message?: string };
  events?: { name?: string; attributes?: OtlpAttr[] }[];
  attributes?: OtlpAttr[];
}

function spanDurationMs(start: string | number | undefined, end: string | number | undefined): number | undefined {
  if (start === undefined || end === undefined) return undefined;
  try {
    const s = typeof start === "string" ? BigInt(start) : BigInt(Math.trunc(start));
    const e = typeof end === "string" ? BigInt(end) : BigInt(Math.trunc(end));
    if (e < s) return undefined;
    const diffNs = e - s;
    return Number(diffNs / 100_000n) / 10;
  } catch {
    return undefined;
  }
}

function normalizeId(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const s = raw.trim().toLowerCase();
  return s.length > 0 && !/^0+$/.test(s) ? s : undefined;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function otlpAttrString(attrs: OtlpAttr[] | undefined, key: string): string | undefined {
  const v = attrs?.find((a) => a.key === key)?.value;
  if (!v) return undefined;
  if (v.stringValue !== undefined) return v.stringValue;
  if (v.intValue !== undefined) return String(v.intValue);
  if (v.boolValue !== undefined) return String(v.boolValue);
  return undefined;
}

function isErrorLikeGeneric(obj: Record<string, unknown>): string | null {
  const level = typeof obj.level === "string" ? obj.level.toLowerCase() : "";
  if (level === "error" || level === "fatal" || level === "critical") {
    return String(obj.message ?? obj.error ?? obj.type ?? level);
  }
  const type = typeof obj.type === "string" ? obj.type.toLowerCase() : "";
  if (type.includes("error") || type.includes("exception") || type.includes("crash") || type.includes("failure")) {
    return String(obj.message ?? obj.error ?? obj.type);
  }
  if (obj.error !== undefined && obj.error !== null && obj.error !== false && obj.error !== "") {
    return typeof obj.error === "string" ? obj.error : String((obj.error as Record<string, unknown>).message ?? "error");
  }
  if (obj.exception !== undefined && obj.exception !== null) {
    return typeof obj.exception === "string" ? obj.exception : "exception";
  }
  if (typeof obj.stack === "string" && obj.stack.length > 0) {
    return String(obj.message ?? "exception");
  }
  if (typeof obj.status === "number" && obj.status >= 500) {
    return `HTTP ${obj.status}`;
  }
  return null;
}

export interface ParsedTelemetry {
  format: "otlp" | "generic";
  spans: number;
  errorSpans: number;
  errors: string[];
  spanDetails?: TelemetrySpan[];
}

/** Parses an OTLP/JSON traces payload (e.g. from `nsh-otel`) or a generic JSON error report. */
export function parseTelemetryPayload(rawBody: unknown, format: "auto" | "otlp" | "generic" = "auto"): ParsedTelemetry {
  let parsed: unknown = rawBody;
  if (typeof rawBody === "string") {
    const trimmed = rawBody.trim();
    if (trimmed.length === 0) return { format: format === "otlp" ? "otlp" : "generic", spans: 0, errorSpans: 0, errors: [] };
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      // Non-JSON text beacon (e.g. protobuf or plain text error log).
      const looksError = /error|exception|fail|crash|timeout|50[0-9]/i.test(trimmed);
      return {
        format: format === "otlp" ? "otlp" : "generic",
        spans: 1,
        errorSpans: looksError ? 1 : 0,
        errors: looksError ? [trimmed.slice(0, 80)] : [],
      };
    }
  }

  // OTLP/JSON (`{ resourceSpans: [{ scopeSpans: [{ spans: [...] }] }] }`).
  if (format !== "generic" && isRecord(parsed) && Array.isArray(parsed.resourceSpans)) {
    let spans = 0;
    let errorSpans = 0;
    const errors: string[] = [];
    const spanDetails: TelemetrySpan[] = [];
    for (const rs of parsed.resourceSpans) {
      if (!isRecord(rs) || !Array.isArray(rs.scopeSpans)) continue;
      for (const ss of rs.scopeSpans) {
        if (!isRecord(ss) || !Array.isArray(ss.spans)) continue;
        for (const s of ss.spans as OtlpSpan[]) {
          spans++;
          const name = s.name || "span";
          const hasErrorCode = s.status?.code === 2; // OTel STATUS_CODE_ERROR
          const hasException = Array.isArray(s.events) && s.events.some((ev) => ev?.name === "exception");
          const errorType = otlpAttrString(s.attributes, "error.type");
          const httpStatus = Number(otlpAttrString(s.attributes, "http.response.status_code") ?? 0);
          const isError = hasErrorCode || hasException || errorType !== undefined || httpStatus >= 500;
          let errorDetail: string | undefined;
          if (isError) {
            errorSpans++;
            errorDetail = s.status?.message || errorType || (httpStatus >= 500 ? `HTTP ${httpStatus}` : "ERROR");
            if (errors.length < 10) errors.push(`${name}: ${errorDetail}`);
          }
          if (spanDetails.length < 64) {
            const traceId = normalizeId(s.traceId);
            const spanId = normalizeId(s.spanId);
            const parentSpanId = normalizeId(s.parentSpanId);
            const durationMs = spanDurationMs(s.startTimeUnixNano, s.endTimeUnixNano);
            const status: TelemetrySpan["status"] = isError ? "error" : s.status?.code === 1 ? "ok" : "unset";
            spanDetails.push({
              name,
              ...(traceId ? { traceId } : {}),
              ...(spanId ? { spanId } : {}),
              ...(parentSpanId ? { parentSpanId } : {}),
              status,
              ...(durationMs !== undefined ? { durationMs } : {}),
              ...(errorDetail ? { error: errorDetail } : {}),
            });
          }
        }
      }
    }
    return { format: "otlp", spans, errorSpans, errors, spanDetails };
  }

  // Generic JSON beacon (single object or batch array).
  const items = Array.isArray(parsed)
    ? parsed
    : isRecord(parsed) && Array.isArray(parsed.events)
    ? parsed.events
    : isRecord(parsed)
    ? [parsed]
    : [];
  let spans = 0;
  let errorSpans = 0;
  const errors: string[] = [];
  for (const item of items) {
    spans++;
    if (isRecord(item)) {
      const err = isErrorLikeGeneric(item);
      if (err !== null) {
        errorSpans++;
        if (errors.length < 10) errors.push(err);
      }
    }
  }
  return { format: "generic", spans, errorSpans, errors };
}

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

export interface TelemetryFindings {
  violations: Violation[];
  telemetryExports: number;
  telemetrySpans: number;
  telemetryErrorSpans: number;
  maxTelemetrySpanMs: number;
  telemetryDetected: boolean | null;
}

/**
 * Evaluates Detection-plane oracles (`telemetry-storm`, `telemetry-blindspot`, `telemetry-trace-gap`,
 * `telemetry-error-context`, `telemetry-span-latency`) against a run's telemetry records.
 */
export function checkTelemetry(
  cfg: ResolvedConfig,
  records: TelemetryRecord[],
  requests: RequestRecord[],
  wsEvents: WsRecord[],
  existingViolations: Violation[],
  scenario: Scenario,
  errorProbeAt: number | null,
): TelemetryFindings {
  const tel = cfg.telemetry;
  const telemetryExports = records.length;
  const telemetrySpans = records.reduce((s, r) => s + r.spans, 0);
  const telemetryErrorSpans = records.reduce((s, r) => s + r.errorSpans, 0);
  let maxTelemetrySpanMs = 0;
  for (const r of records) {
    for (const sp of r.spanDetails ?? []) {
      if (sp.durationMs !== undefined && sp.durationMs > maxTelemetrySpanMs) {
        maxTelemetrySpanMs = sp.durationMs;
      }
    }
  }
  if (!tel) {
    return { violations: [], telemetryExports, telemetrySpans, telemetryErrorSpans, maxTelemetrySpanMs, telemetryDetected: null };
  }

  const violations: Violation[] = [];

  // 1. Telemetry storm check: prevent telemetry/alerting SDKs from amplifying storms.
  if (tel.maxRate !== null) {
    const rate = peakRate(records.map((r) => r.t), 1_000);
    if (rate.peak > tel.maxRate) {
      violations.push({
        oracle: "telemetry-storm",
        t: rate.at,
        message: `${rate.peak} telemetry exports in 1 s (limit ${tel.maxRate})`,
      });
    }
  }

  // 2. Span latency budget check: catches slow internal operations tracked by OTel spans.
  if (tel.maxSpanDuration !== null) {
    let reportedSlow = false;
    for (const rec of records) {
      if (reportedSlow) break;
      for (const sp of rec.spanDetails ?? []) {
        if (sp.durationMs !== undefined && sp.durationMs > tel.maxSpanDuration) {
          reportedSlow = true;
          violations.push({
            oracle: "telemetry-span-latency",
            t: rec.t,
            message: `span "${sp.name}" took ${fmt(sp.durationMs)} (limit ${fmt(tel.maxSpanDuration)})`,
          });
          break;
        }
      }
    }
  }

  // 3. Error context / breadcrumb check (e.g. nsh-otel errorBuffer or parent+child spans).
  if (tel.minErrorContextSpans !== null && tel.minErrorContextSpans > 1) {
    const spansByTrace = new Map<string, number>();
    for (const rec of records) {
      for (const sp of rec.spanDetails ?? []) {
        if (sp.traceId) spansByTrace.set(sp.traceId, (spansByTrace.get(sp.traceId) ?? 0) + 1);
      }
    }
    const errRec = records.find((r) => r.errorSpans > 0);
    if (errRec) {
      const errTraces = new Set(
        (errRec.spanDetails ?? []).filter((s) => s.status === "error" && s.traceId).map((s) => s.traceId!),
      );
      let maxContext = errRec.spans;
      for (const tid of errTraces) {
        maxContext = Math.max(maxContext, spansByTrace.get(tid) ?? 0);
      }
      if (maxContext < tel.minErrorContextSpans) {
        violations.push({
          oracle: "telemetry-error-context",
          t: errRec.t,
          message: `error export contained only ${maxContext} span${maxContext === 1 ? "" : "s"} (expected at least ${tel.minErrorContextSpans} with breadcrumb/parent context)`,
        });
      }
    }
  }

  const isTelOrOptional = (method: string, url: string) =>
    matches(tel.pattern, method, url) || cfg.optionalPatterns.some((p) => matches(p, method, url));

  // 4. W3C traceparent correlation check: failed core requests carrying `traceparent` should have their
  //    `traceId` exported to telemetry (detects broken context propagation or dropped error traces).
  if (tel.verifyTracePropagation) {
    const exportedTraceIds = new Set<string>();
    for (const rec of records) {
      for (const sp of rec.spanDetails ?? []) {
        if (sp.traceId) exportedTraceIds.add(sp.traceId);
      }
    }
    const failedTraced = requests.filter(
      (r) =>
        r.traceId &&
        !isTelOrOptional(r.method, r.url) &&
        (failed(r) || r.faults.some((f) => f.startsWith("corrupt:") || f.startsWith("stream:stall"))),
    );
    for (const r of failedTraced) {
      const failAt = r.end ?? r.t;
      if (failAt + tel.expectWithin > scenario.duration) continue;
      if (!exportedTraceIds.has(r.traceId!)) {
        violations.push({
          oracle: "telemetry-trace-gap",
          t: Math.min(scenario.duration, failAt + tel.expectWithin),
          message: `failed request ${r.endpoint} at ${fmt(failAt)} propagated traceparent ${r.traceId!.slice(0, 8)}… but no span with that traceId was exported`,
        });
        break;
      }
    }
  }

  // 5. Telemetry blindspot check: if a core failure occurred, did the app emit error telemetry?
  if (!tel.expectOnFailure) {
    return { violations, telemetryExports, telemetrySpans, telemetryErrorSpans, maxTelemetrySpanMs, telemetryDetected: null };
  }

  const failureEvents: { t: number; reason: string }[] = [];
  for (const r of requests) {
    if (isTelOrOptional(r.method, r.url)) continue;
    if (failed(r) || r.faults.some((f) => f.startsWith("corrupt:") || f.startsWith("stream:stall"))) {
      failureEvents.push({ t: r.end ?? r.t, reason: `${r.endpoint} (${r.error ?? (r.status !== null ? `HTTP ${r.status}` : r.faults.join(","))})` });
    }
  }
  for (const w of wsEvents) {
    if (w.kind === "drop" || w.kind === "reject" || w.kind === "blackhole") {
      failureEvents.push({ t: w.t, reason: `ws ${w.kind} on ${w.url}` });
    }
  }
  if (errorProbeAt !== null) {
    failureEvents.push({ t: errorProbeAt, reason: "app entered probes.error" });
  }
  for (const v of existingViolations) {
    if (v.oracle === "loading-timeout" || v.oracle === "blank-screen") {
      failureEvents.push({ t: v.t, reason: v.oracle });
    }
  }

  if (failureEvents.length === 0) {
    return { violations, telemetryExports, telemetrySpans, telemetryErrorSpans, maxTelemetrySpanMs, telemetryDetected: null };
  }

  failureEvents.sort((a, b) => a.t - b.t);
  const firstFailure = failureEvents[0];

  const errorExports = records.filter((r) => r.errorSpans > 0 && r.t + cfg.tick >= firstFailure.t);
  const detected = errorExports.length > 0;

  // If the scenario ended before the allowed export window elapsed and no error span arrived yet,
  // don't flag a false blindspot (prevents shrinking from truncating a scenario shorter than `expectWithin`).
  if (!detected && firstFailure.t + tel.expectWithin > scenario.duration) {
    return { violations, telemetryExports, telemetrySpans, telemetryErrorSpans, maxTelemetrySpanMs, telemetryDetected: null };
  }

  if (!detected) {
    violations.push({
      oracle: "telemetry-blindspot",
      t: Math.min(scenario.duration, firstFailure.t + tel.expectWithin),
      message: `core failure at ${fmt(firstFailure.t)} (${firstFailure.reason}) produced 0 error spans/events within ${fmt(tel.expectWithin)} (${telemetryExports} export${telemetryExports === 1 ? "" : "s"}, ${telemetrySpans} non-error span${telemetrySpans === 1 ? "" : "s"} observed)`,
    });
  } else {
    const firstReport = errorExports[0];
    if (firstReport.t - firstFailure.t > tel.expectWithin + cfg.tick) {
      violations.push({
        oracle: "telemetry-blindspot",
        t: firstReport.t,
        message: `error telemetry for ${firstFailure.reason} arrived ${fmt(firstReport.t - firstFailure.t)} late (limit ${fmt(tel.expectWithin)})`,
      });
    }
  }

  return { violations, telemetryExports, telemetrySpans, telemetryErrorSpans, maxTelemetrySpanMs, telemetryDetected: detected };
}
