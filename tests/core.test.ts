// The pure parts of nsh-chaos: parsing, patterns, randomness, scenario generation and the request oracles.
import { describe, expect, test } from "nsh/test";
import { checkTelemetry, checkWsEvents, corruptBody, corruptFrame, corruptStorageValue, extractCoverage, generateScenario, GuidedScheduler, ms, mutateScenario, parseTelemetryPayload, PRESET_NAMES, resolveConfig, rng, wrapWebSocket, WS_PRESET_NAMES, type RequestRecord, type TelemetryRecord, type TraceEvent, type WsRecord } from "nsh-chaos";
import { checkRequests } from "../src/oracles";
import { endpoint, matches, pattern } from "../src/util";

const cfg = resolveConfig({ entry: "./fixtures/healthy.tsx" });

let nextId = 0;
function req(t: number, opts: Partial<RequestRecord> = {}): RequestRecord {
  const status = opts.status === undefined ? 200 : opts.status;
  return {
    id: nextId++,
    t,
    method: "GET",
    url: "https://api.test/data",
    endpoint: "GET https://api.test/data",
    faults: [],
    status,
    error: null,
    hang: false,
    end: t + 20,
    unrouted: false,
    cause: "app",
    ...opts,
  };
}

/** A chain of failing requests, each made `gaps[i]` ms after the one before it was answered (20 ms each). */
function retries(gaps: number[], opts: Partial<RequestRecord> = {}): RequestRecord[] {
  const out: RequestRecord[] = [];
  let t = 0;
  out.push(req(t, { status: 503, ...opts }));
  for (const g of gaps) {
    t += 20 + g;
    out.push(req(t, { status: 503, ...opts }));
  }
  return out;
}

const oracles = (requests: RequestRecord[]) => checkRequests(cfg, requests).violations.map((v) => v.oracle);

describe("parsing", () => {
  test("durations", () => {
    expect(ms(250)).toBe(250);
    expect(ms("250ms")).toBe(250);
    expect(ms("1.5s")).toBe(1500);
    expect(ms("2m")).toBe(120_000);
    expect(() => ms("soon")).toThrow("not a duration");
    expect(() => ms(-1)).toThrow();
  });

  test("patterns: a bare URL route is a GET, a bare target any method, * any text", () => {
    const route = pattern("https://api.test/*", "GET");
    expect(matches(route, "GET", "https://api.test/a?b=1")).toBe(true);
    expect(matches(route, "POST", "https://api.test/a")).toBe(false);
    const target = pattern("https://api.test/*", null);
    expect(matches(target, "POST", "https://api.test/a")).toBe(true);
    expect(matches(pattern("POST https://api.test/x", null), "POST", "https://api.test/x")).toBe(true);
    expect(matches(pattern("https://api.test/x.json", null), "GET", "https://api.test/xajson")).toBe(false);
    expect(endpoint("GET", "https://api.test/a?b=1#c")).toBe("GET https://api.test/a");
  });

  test("configuration errors are reported, not ignored", () => {
    expect(() => resolveConfig({ entry: "x", durration: "1m" } as never)).toThrow('unknown key "durration"');
    expect(() => resolveConfig({ entry: "x", oracles: { maxRate: 3 } as never })).toThrow('unknown key "maxRate"');
    expect(() => resolveConfig({ entry: "x", probes: { redy: "id:feed" } as never })).toThrow('unknown key "redy" in probes');
    expect(() => resolveConfig({ entry: "x", oracles: { backoff: { minGapp: 100 } as never } })).toThrow('unknown key "minGapp"');
    expect(() => resolveConfig({ entry: "x", faults: [{ start: 0, end: 1, mach: "*", fault: { kind: "hang" } } as never] })).toThrow('unknown key "mach" in faults[0]');
    expect(() => resolveConfig({ entry: "x", presets: ["nope"] })).toThrow('unknown preset "nope"');
    expect(() => resolveConfig({ entry: "x", presets: ["route-churn"] })).toThrow("needs `actions`");
    expect(() => resolveConfig({ entry: "x", presets: ["optional-outage"] })).toThrow("needs `optionalTargets`");
    expect(() => resolveConfig({ entry: "x", faults: [{ start: 0, end: 1000, fault: { kind: "module", module: "", export: "" } }] })).toThrow("module fault needs");
    expect(() => resolveConfig({ entry: "x", duration: "10s", recovery: "20s" })).toThrow("recovery must be shorter");
  });

  test("presets wildcard and optionalTargets auto-enable optional-outage", () => {
    const withOpt = resolveConfig({ entry: "x", optionalTargets: "https://api.test/recs*" });
    expect(withOpt.presets).toContain("optional-outage");
    expect(withOpt.oracles.dependencyIsolation).toBe(true);
    const all = resolveConfig({ entry: "x", presets: ["*"], actions: [{ press: "Refresh" }], optionalTargets: "https://api.test/recs*", wsRoutes: { "ws://api.test/ws": {} }, open: { storage: { k: "v" } } });
    expect(all.presets).toEqual(PRESET_NAMES);
  });
});

describe("corruptBody", () => {
  test("mutates objects, arrays, truncated JSON, and GraphQL partial data deterministically", () => {
    const sample = { id: 1, title: "Hello", author: "Ada", tags: ["a", "b"] };
    const p1 = corruptBody(sample, "partial", rng(11));
    const p2 = corruptBody(sample, "partial", rng(11));
    expect(p1).toEqual(p2);
    expect(p1.body).not.toEqual(sample);

    expect(corruptBody(sample, "empty", rng(1)).body).toEqual({});
    expect(corruptBody([1, 2, 3], "empty", rng(1)).body).toEqual([]);

    const trunc = corruptBody(sample, "truncate", rng(5));
    expect(trunc.truncated).toBe(true);
    expect(typeof trunc.body).toBe("string");
    expect(() => JSON.parse(trunc.body as string)).toThrow();

    const gql = { data: { feed: [{ id: 1 }], recs: [{ id: 2 }] } };
    const gp = corruptBody(gql, "graphql-partial", rng(3)).body as { data: Record<string, unknown>; errors: unknown[] };
    expect(gp.errors.length).toBe(1);
    expect(Object.values(gp.data)).toContain(null);
  });
});

describe("determinism", () => {
  test("a seed is a fixed random stream; forks are independent of the parent's draws", () => {
    const a = rng(7);
    const b = rng(7);
    expect([a.next(), a.next(), a.next()]).toEqual([b.next(), b.next(), b.next()]);
    expect(rng(7).fork("x").next()).toBe(rng(7).fork("x").next());
    expect(rng(7).fork("x").next()).not.toBe(rng(7).fork("y").next());
  });

  test("a seed expands to the same scenario every time, different seeds to different ones", () => {
    const withActions = resolveConfig({ entry: "x", actions: [{ press: "Refresh" }, { type: "id:q", text: ["a", "b"] }] });
    const a = JSON.stringify(generateScenario(withActions, 42));
    expect(JSON.stringify(generateScenario(withActions, 42))).toBe(a);
    const distinct = new Set(Array.from({ length: 20 }, (_, i) => JSON.stringify(generateScenario(withActions, i))));
    expect(distinct.size).toBe(20);
  });

  test("preset faults stop when recovery starts, and steps are in time order", () => {
    for (let seed = 1; seed <= 200; seed++) {
      const s = generateScenario(cfg, seed);
      expect(s.presets.length).toBeGreaterThan(0);
      for (const e of s.episodes) {
        expect(e.start).toBeGreaterThanOrEqual(0);
        expect(e.end).toBeLessThanOrEqual(s.faultEnd);
        expect(e.end).toBeGreaterThan(e.start);
      }
      for (let i = 1; i < s.steps.length; i++) expect(s.steps[i].t).toBeGreaterThanOrEqual(s.steps[i - 1].t);
    }
  });
});

describe("request oracles", () => {
  test("a healthy request log passes", () => {
    expect(oracles([req(0), req(2_000), req(4_000)])).toEqual([]);
  });

  test("retrying every 100 ms while failing breaks retry-backoff", () => {
    expect(oracles(retries([100, 100, 100, 100]))).toContain("retry-backoff");
  });

  test("exponential backoff passes, jittered or capped", () => {
    expect(oracles(retries([500, 1_000, 2_000, 4_000, 8_000, 8_000, 8_000, 8_000]))).toEqual([]);
    expect(oracles(retries([300, 900, 1_400, 3_800, 5_000, 9_000]))).toEqual([]);
  });

  test("a fixed wait that never grows breaks retry-backoff once the streak is long enough", () => {
    expect(oracles(retries([400, 400, 400, 400, 400, 400]))).toContain("retry-backoff");
    // ...unless the wait is already long (cap: 5 s).
    expect(oracles(retries([6_000, 6_000, 6_000, 6_000, 6_000, 6_000]))).toEqual([]);
  });

  test("requests a step caused (a user's Refresh) are not retries and end the streak", () => {
    const log = retries([100, 100]);
    log.push(req(log[log.length - 1].t + 120, { status: 503, cause: "step" }));
    log.push(req(log[log.length - 1].t + 120, { status: 503, cause: "step" }));
    expect(oracles(log)).toEqual([]);
  });

  test("rates: more than 10 requests to an endpoint, or 30 in all, in any second", () => {
    const burst = (n: number, url = "https://api.test/data") => Array.from({ length: n }, (_, i) => req(i * 90, { url, endpoint: `GET ${url}` }));
    expect(oracles(burst(10))).toEqual([]);
    expect(oracles(burst(11))).toContain("endpoint-rate");
    const spread = [0, 1, 2, 3].flatMap((k) => burst(8, `https://api.test/${k}`));
    expect(oracles(spread)).toEqual(["total-rate"]);
  });

  test("in flight: more than 8 unanswered requests at once; hung ones are not counted", () => {
    const slow = (n: number, extra: Partial<RequestRecord> = {}) =>
      Array.from({ length: n }, (_, i) => req(i * 200, { url: `https://api.test/${i}`, endpoint: `GET https://api.test/${i}`, end: i * 200 + 5_000, ...extra }));
    expect(oracles(slow(8))).toEqual([]);
    expect(oracles(slow(9))).toContain("max-inflight");
    expect(oracles(slow(9, { end: null, hang: true, status: null }))).toEqual([]);
  });

  test("the signature follows behaviour, not timing", () => {
    const a = checkRequests(cfg, [req(0), req(100, { status: 503 })]).signature;
    const b = checkRequests(cfg, [req(50), req(150, { status: 503 })]).signature;
    const c = checkRequests(cfg, [req(0), req(100, { status: 500 })]).signature;
    expect(a).toBe(b);
    expect(a).not.toBe(c);
  });
});

describe("coverage and guided mutation", () => {
  test("extractCoverage captures probe transitions, request outcome classes, steps and modules", () => {
    const trace: TraceEvent[] = [
      { type: "probe", t: 0, state: "loading" },
      { type: "request", t: 50, request: req(50, { status: 503, faults: ["status:503"] }) },
      { type: "probe", t: 100, state: "error" },
      { type: "step", t: 150, step: { explore: 1 }, outcome: "ok", detail: "role:button[Retry]" },
      { type: "module", t: 200, module: "nsh", export: "Clipboard.readText", fault: "module-error", error: "locked" },
      { type: "request", t: 250, request: req(250, { status: 200, faults: ["corrupt:partial"] }) },
      { type: "probe", t: 300, state: "ready" },
    ];
    const cov = extractCoverage(trace);
    expect(cov).toContain("transition:loading->error");
    expect(cov).toContain("transition:error->ready");
    expect(cov).toContain("req:GET https://api.test/data:status:503");
    expect(cov).toContain("req:GET https://api.test/data:corrupt:partial");
    expect(cov).toContain("step:explore:role:button[Retry]");
    expect(cov).toContain("mod:nsh.Clipboard.readText:error");
  });

  test("mutateScenario is deterministic and keeps episode and step invariants intact", () => {
    const withActions = resolveConfig({ entry: "x", actions: [{ press: "Refresh" }] });
    const base = generateScenario(withActions, 1);
    const m1 = mutateScenario(base, withActions, 99);
    const m2 = mutateScenario(base, withActions, 99);
    expect(JSON.stringify(m1)).toBe(JSON.stringify(m2));
    expect(m1.seed).toBe(99);
    for (const e of m1.episodes) {
      expect(e.start).toBeGreaterThanOrEqual(0);
      expect(e.end).toBeGreaterThan(e.start);
      expect(e.end).toBeLessThanOrEqual(m1.faultEnd);
    }
    for (let i = 1; i < m1.steps.length; i++) {
      expect(m1.steps[i].t).toBeGreaterThanOrEqual(m1.steps[i - 1].t);
    }
  });

  test("GuidedScheduler warms up with fresh seeds then mutates corpus entries", () => {
    const sched = new GuidedScheduler(cfg, 10, { warmup: 2, mutateRatio: 1 });
    const first = sched.nextScenario(1);
    expect(first.mutated).toBe(false);
    expect(sched.observe(first.scenario, ["probe:loading", "transition:loading->ready"])).toBe(2);
    const second = sched.nextScenario(2);
    expect(second.mutated).toBe(false);
    expect(sched.observe(second.scenario, ["probe:loading"])).toBe(0);
    expect(sched.corpus.length).toBe(1);
    const third = sched.nextScenario(3);
    expect(third.mutated).toBe(true);
  });
});

describe("WebSocket chaos", () => {
  test("wsRoutes auto-enables WS presets and validates ws fault actions", () => {
    const withWs = resolveConfig({ entry: "x", wsRoutes: { "ws://api.test/ws": {} } });
    for (const p of WS_PRESET_NAMES) expect(withWs.presets).toContain(p);
    const withoutWs = resolveConfig({ entry: "x" });
    for (const p of WS_PRESET_NAMES) expect(withoutWs.presets).not.toContain(p);
    expect(() => resolveConfig({
      entry: "x",
      faults: [{ start: 0, end: 1000, fault: { kind: "ws", action: "bogus" as "drop" } }],
    })).toThrow(/fault\.action/);
  });

  test("corruptFrame mutates JSON and non-JSON payloads deterministically", () => {
    const raw = JSON.stringify({ type: "delta", text: "hello", seq: 42 });
    const trunc = corruptFrame(raw, "truncate", rng(1));
    expect(trunc.length).toBeLessThan(raw.length);
    expect(() => JSON.parse(trunc)).toThrow();
    expect(corruptFrame(raw, "empty", rng(1))).toBe("{}");
    const partial = JSON.parse(corruptFrame(raw, "partial", rng(2)));
    expect(Object.keys(partial).length).toBeLessThanOrEqual(3);
    expect(corruptFrame("plain-frame", "empty", rng(1))).toBe("");
  });

  test("checkWsEvents catches reconnect storms and missing backoff, and passes exponential backoff", () => {
    let id = 0;
    const ev = (t: number, kind: WsRecord["kind"], extra: Partial<WsRecord> = {}): WsRecord => ({
      id: id++,
      connId: 1,
      t,
      url: "ws://api.test/ws",
      kind,
      fault: kind === "reject" ? "ws:reject" : null,
      ...extra,
    });
    // Rapid reconnect storm: 6 attempts within 500 ms.
    const storm: WsRecord[] = [];
    for (let i = 0; i < 6; i++) {
      storm.push(ev(i * 80, "connect"), ev(i * 80 + 10, "reject"));
    }
    const stormOracles = checkWsEvents(cfg, storm).violations.map((v) => v.oracle);
    expect(stormOracles).toContain("ws-reconnect-storm");
    expect(stormOracles).toContain("ws-reconnect-backoff");

    // Exponential backoff passes both oracles.
    const good: WsRecord[] = [];
    let t = 0;
    for (const wait of [0, 300, 600, 1200, 2400, 4800, 5000]) {
      t += wait;
      good.push(ev(t, "connect"), ev(t + 20, "reject"));
      t += 20;
    }
    expect(checkWsEvents(cfg, good).violations).toEqual([]);
  });

  test("wrapWebSocket injects blackhole, frame corrupt and reject deterministically", () => {
    let virtualNow = 0;
    const seen: WsRecord[] = [];
    const serverReceived: string[] = [];
    const clientReceived: string[] = [];
    let serverPush: ((msg: string) => void) | null = null;

    const baseFactory = (_addr: string, events: { open?: () => void; message?: (d: string) => void }) => {
      serverPush = (msg: string) => events.message?.(msg);
      events.open?.();
      return {
        send: (d: string) => serverReceived.push(d),
        close: () => {},
      };
    };

    const chaotic = wrapWebSocket(baseFactory, {
      seed: 7,
      now: () => virtualNow,
      onEvent: (e) => seen.push(e),
      episodes: [
        { id: 0, source: "custom", start: 1000, end: 5000, match: "*", p: 1, fault: { kind: "ws", action: "blackhole" } },
        { id: 1, source: "custom", start: 6000, end: 9000, match: "*", p: 1, fault: { kind: "ws", action: "corrupt", corruptMode: "empty" } },
      ],
    });

    const sock = chaotic("ws://api.test/ws", { message: (d) => clientReceived.push(d) });
    sock.send("ping-1");
    serverPush?.(JSON.stringify({ type: "pong" }));
    expect(serverReceived).toEqual(["ping-1"]);
    expect(clientReceived).toEqual([JSON.stringify({ type: "pong" })]);

    // Inside blackhole window: outbound pings and inbound frames are silently swallowed.
    virtualNow = 2000;
    sock.send("ping-2");
    serverPush?.(JSON.stringify({ type: "pong" }));
    expect(serverReceived).toEqual(["ping-1"]);
    expect(clientReceived.length).toBe(1);

    // Inside corrupt window: inbound JSON arrives emptied.
    virtualNow = 7000;
    serverPush?.(JSON.stringify({ type: "event", id: 9 }));
    expect(clientReceived[1]).toBe("{}");
    expect(seen.some((e) => e.fault === "ws:blackhole")).toBe(true);
    expect(seen.some((e) => e.fault === "ws:corrupt:empty")).toBe(true);
    sock.close();
  });
});

describe("telemetry and observability", () => {
  test("telemetry shorthand auto-adds optionalTarget and default healthy route", () => {
    const resolved = resolveConfig({ entry: "x", telemetry: "POST https://otel.example.com/v1/traces" });
    expect(resolved.telemetry?.endpoint).toBe("POST https://otel.example.com/v1/traces");
    expect(resolved.optionalTargets).toContain("POST https://otel.example.com/v1/traces");
    expect(resolved.presets).toContain("optional-outage");
    expect(resolved.routes.some((r) => r.pattern.source === "POST https://otel.example.com/v1/traces")).toBe(true);
  });

  test("parseTelemetryPayload parses OTLP/JSON and generic JSON beacons", () => {
    const otlp = parseTelemetryPayload(JSON.stringify({
      resourceSpans: [{
        scopeSpans: [{
          spans: [
            { name: "GET", status: { code: 1 }, attributes: [{ key: "http.response.status_code", value: { intValue: "200" } }] },
            { name: "load items", status: { code: 2, message: "HTTP 500" }, events: [{ name: "exception" }] },
          ],
        }],
      }],
    }));
    expect(otlp.format).toBe("otlp");
    expect(otlp.spans).toBe(2);
    expect(otlp.errorSpans).toBe(1);
    expect(otlp.errors[0]).toBe("load items: HTTP 500");

    const generic = parseTelemetryPayload(JSON.stringify({ level: "error", message: "boom" }));
    expect(generic.format).toBe("generic");
    expect(generic.errorSpans).toBe(1);
  });

  test("checkTelemetry catches blindspots and storms while passing timely error reports", () => {
    const telCfg = resolveConfig({
      entry: "x",
      telemetry: { endpoint: "POST https://otel.test/v1/traces", expectWithin: "5s", maxRate: 3 },
    });
    const scenario = generateScenario(telCfg, 1);
    const failedReq = req(1_000, { status: 503, end: 1_100 });

    // No error span exported -> telemetry-blindspot.
    const blind = checkTelemetry(telCfg, [], [failedReq], [], [], scenario, null);
    expect(blind.telemetryDetected).toBe(false);
    expect(blind.violations.map((v) => v.oracle)).toContain("telemetry-blindspot");

    // Timely error span -> detected and clean.
    const goodRec: TelemetryRecord = { id: 0, t: 3_000, url: "https://otel.test/v1/traces", format: "otlp", spans: 2, errorSpans: 1, errors: ["GET: HTTP 503"], delivered: true };
    const ok = checkTelemetry(telCfg, [goodRec], [failedReq], [], [], scenario, null);
    expect(ok.telemetryDetected).toBe(true);
    expect(ok.violations).toEqual([]);

    // 4 exports within 500 ms -> telemetry-storm.
    const stormRecs = Array.from({ length: 4 }, (_, i) => ({ ...goodRec, id: i, t: 1_200 + i * 100 }));
    const storm = checkTelemetry(telCfg, stormRecs, [failedReq], [], [], scenario, null);
    expect(storm.violations.map((v) => v.oracle)).toContain("telemetry-storm");
  });

  test("OTel spanDetails extraction, grey-box span/edge coverage, trace-gap, error-context and span-latency oracles", () => {
    const tid = "4bf92f3577b34da6a3ce929d0e0e4736";
    const parsed = parseTelemetryPayload(JSON.stringify({
      resourceSpans: [{
        scopeSpans: [{
          spans: [
            {
              name: "load items",
              traceId: tid,
              spanId: "1111111111111111",
              startTimeUnixNano: "1767225600000000000",
              endTimeUnixNano: "1767225600750000000",
              status: { code: 2, message: "HTTP 503" },
            },
            {
              name: "GET",
              traceId: tid,
              spanId: "2222222222222222",
              parentSpanId: "1111111111111111",
              startTimeUnixNano: "1767225600050000000",
              endTimeUnixNano: "1767225600700000000",
              status: { code: 2 },
            },
          ],
        }],
      }],
    }));
    expect(parsed.spanDetails?.length).toBe(2);
    expect(parsed.spanDetails?.[0].durationMs).toBe(750);
    expect(parsed.spanDetails?.[1].parentSpanId).toBe("1111111111111111");

    const rec: TelemetryRecord = {
      id: 0,
      t: 2_000,
      url: "https://otel.test/v1/traces",
      format: "otlp",
      spans: parsed.spans,
      errorSpans: parsed.errorSpans,
      errors: parsed.errors,
      delivered: true,
      spanDetails: parsed.spanDetails,
    };
    const cov = extractCoverage([{ type: "telemetry", t: 2_000, record: rec }]);
    expect(cov).toContain("otel:span:load items:error");
    expect(cov).toContain("otel:span:GET:error");
    expect(cov).toContain("otel:edge:load items->GET");

    const strictCfg = resolveConfig({
      entry: "x",
      telemetry: {
        endpoint: "POST https://otel.test/v1/traces",
        expectWithin: "5s",
        verifyTracePropagation: true,
        minErrorContextSpans: 2,
        maxSpanDuration: "1s",
      },
    });
    const scenario = generateScenario(strictCfg, 1);
    const tracedFail = req(1_000, { status: 503, end: 1_100, traceId: tid });
    const pass = checkTelemetry(strictCfg, [rec], [tracedFail], [], [], scenario, null);
    expect(pass.violations).toEqual([]);
    expect(pass.maxTelemetrySpanMs).toBe(750);

    // Mismatched traceId triggers telemetry-trace-gap.
    const orphanFail = req(1_000, { status: 503, end: 1_100, traceId: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" });
    const gap = checkTelemetry(strictCfg, [rec], [orphanFail], [], [], scenario, null);
    expect(gap.violations.map((v) => v.oracle)).toContain("telemetry-trace-gap");

    // Single isolated error span triggers telemetry-error-context; tight latency budget triggers telemetry-span-latency.
    const isolated: TelemetryRecord = { ...rec, spans: 1, spanDetails: [parsed.spanDetails![0]] };
    const slowCfg = resolveConfig({
      entry: "x",
      telemetry: { endpoint: "POST https://otel.test/v1/traces", minErrorContextSpans: 2, maxSpanDuration: "500ms" },
    });
    const issues = checkTelemetry(slowCfg, [isolated], [tracedFail], [], [], scenario, null);
    expect(issues.violations.map((v) => v.oracle)).toContain("telemetry-error-context");
    expect(issues.violations.map((v) => v.oracle)).toContain("telemetry-span-latency");
  });
});

describe("storage corruption", () => {
  test("storage-corrupt requires open.storage keys and corrupts values deterministically", () => {
    expect(() => resolveConfig({ entry: "x", presets: ["storage-corrupt"] })).toThrow(/open\.storage/);
    const withoutStorage = resolveConfig({ entry: "x", presets: ["*"] });
    expect(withoutStorage.presets).not.toContain("storage-corrupt");

    const withStorage = resolveConfig({
      entry: "x",
      presets: ["*"],
      open: { storage: { session: '{"name":"Ada","role":"admin"}' } },
    });
    expect(withStorage.presets).toContain("storage-corrupt");

    const sample = '{"name":"Ada","role":"admin"}';
    expect(corruptStorageValue(sample, "empty", rng(1))).toBe("");
    expect(corruptStorageValue(sample, "corrupt-json", rng(1))).toBe('{"broken":');
    expect(corruptStorageValue(sample, "truncate", rng(1))).toBe(sample.slice(0, Math.floor(sample.length / 2)));
    const wrongType = JSON.parse(corruptStorageValue(sample, "wrong-type", rng(1)));
    expect(typeof wrongType === "object" && wrongType !== null && !Array.isArray(wrongType)).toBe(false);
    const nullFields = JSON.parse(corruptStorageValue(sample, "null-fields", rng(1))) as Record<string, unknown>;
    expect(Object.keys(nullFields).length < 2 || Object.values(nullFields).some((v) => v === null)).toBe(true);
    // The value itself is mutated, not wrapped: only its own keys remain.
    expect(Object.keys(nullFields).every((k) => k === "name" || k === "role")).toBe(true);
  });
});
