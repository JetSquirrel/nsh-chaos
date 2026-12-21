// The runner on real (tiny) apps: each fixture breaks one oracle, and the healthy one breaks none.
import { describe, expect, test } from "nsh/test";
import { resolveConfig, runAndExplain, runGuided, runScenario, type ChaosConfig, type Scenario } from "nsh-chaos";
import type { App } from "nsh/test";

/** A scenario with no faults and no steps: what the app does on a healthy network. */
function quiet(duration = 30_000): Scenario {
  return { version: 1, seed: 1, presets: [], duration, tick: 50, faultEnd: duration - 10_000, episodes: [], steps: [] };
}

async function oraclesOf(config: ChaosConfig, scenario: Scenario): Promise<string[]> {
  const out = await runScenario(resolveConfig(config), scenario);
  return out.violations.map((v) => v.oracle);
}

const data = { "https://api.test/data": { body: { ok: true } } };

describe("runner", () => {
  test("a healthy poller passes, and its trace starts and ends", async () => {
    const out = await runScenario(resolveConfig({ entry: "./fixtures/healthy.tsx", routes: data, probes: { ready: "id:ready" } }), quiet());
    expect(out.violations).toEqual([]);
    expect(out.metrics.requests).toBe(16); // at 0, 2, ..., 30 s
    expect(out.trace[0].type).toBe("start");
    expect(out.trace[out.trace.length - 1].type).toBe("end");
  }, 60_000);

  test("an uncaught exception is app-crash", async () => {
    expect(await oraclesOf({ entry: "./fixtures/crash.tsx" }, quiet())).toEqual(["app-crash"]);
  }, 60_000);

  test("a blocked event loop is event-loop-stall (the engine's JS budget interrupts it)", async () => {
    expect(await oraclesOf({ entry: "./fixtures/spin.tsx" }, quiet())).toEqual(["event-loop-stall"]);
  }, 60_000);

  test("no text on screen for more than maxBlank is blank-screen", async () => {
    expect(await oraclesOf({ entry: "./fixtures/blank.tsx" }, quiet())).toEqual(["blank-screen"]);
  }, 60_000);

  test("an app that gives up for good after a failure breaks recovery", async () => {
    const outage: Scenario = {
      ...quiet(),
      episodes: [{ id: 0, source: "custom", start: 0, end: 5_000, match: "*", p: 1, fault: { kind: "offline" } }],
    };
    const config: ChaosConfig = { entry: "./fixtures/once.tsx", routes: data, probes: { loading: "id:loading", error: "id:error", ready: "id:ready" } };
    expect(await oraclesOf(config, outage)).toEqual(["recovery"]);
    expect(await oraclesOf(config, quiet())).toEqual([]);
  }, 60_000);

  test("a request that never answers keeps loading up: loading-timeout", async () => {
    const hang: Scenario = {
      ...quiet(),
      episodes: [{ id: 0, source: "custom", start: 0, end: 20_000, match: "*", p: 1, fault: { kind: "hang" } }],
    };
    const out = await oraclesOf({ entry: "./fixtures/once.tsx", routes: data, probes: { loading: "id:loading", ready: "id:ready" } }, hang);
    expect(out).toContain("loading-timeout");
  }, 60_000);

  test("requests no route answers are counted", async () => {
    const out = await runScenario(resolveConfig({ entry: "./fixtures/healthy.tsx" }), quiet(10_000));
    expect(out.metrics.unrouted).toBe(out.metrics.requests);
  }, 60_000);

  test("oracles that need probes say why they were skipped and leave recoveryMs null", async () => {
    const scenario: Scenario = {
      ...quiet(10_000),
      faultEnd: 6_000,
      steps: [{ t: 1_000, step: { sleep: 2_345 } }],
    };
    const out = await runScenario(resolveConfig({ entry: "./fixtures/healthy.tsx", routes: data }), scenario);
    expect(Object.keys(out.skipped).sort()).toEqual(["loading-timeout", "recovery"]);
    expect(out.metrics.recoveryMs).toBeNull();
  }, 60_000);

  test("deterministic workCounts catches a render-storm", async () => {
    const out = await runScenario(resolveConfig({ entry: "./fixtures/render-storm.tsx", probes: { ready: "id:ready" } }), quiet(5_000));
    expect(out.violations.map((v) => v.oracle)).toContain("render-storm");
    expect(out.metrics.maxCommitRate).toBeGreaterThan(120);
    // A 5 s storm in a 60 s run is still one: the rate is the peak second, not the run's mean.
    const burst = await runScenario(resolveConfig({ entry: "./fixtures/render-burst.tsx", probes: { ready: "id:ready" } }), quiet(60_000));
    expect(burst.violations.map((v) => v.oracle)).toContain("render-storm");
    expect(burst.violations.find((v) => v.oracle === "render-storm")!.t).toBeLessThan(6_000);
  }, 60_000);

  test("the commits a step makes in its own tick are not a render-storm", async () => {
    // One step presses 200 times (as a drag sends its moves): 200 commits, all in the tick the step was taken in.
    const press200 = { custom: "press-200", run: async (app: App) => { for (let i = 0; i < 200; i++) await app.press("id:add"); } };
    const config = resolveConfig({ entry: "./fixtures/presses.tsx", probes: { ready: "id:ready" }, actions: [press200] });
    const out = await runScenario(config, { ...quiet(5_000), steps: [{ t: 1_000, step: { custom: "press-200", seed: 1 } }] });
    expect(out.trace.find((e) => e.type === "step")).toMatchObject({ outcome: "ok" });
    expect(out.metrics.commits).toBeGreaterThanOrEqual(200);
    expect(out.violations.map((v) => v.oracle)).not.toContain("render-storm");
  }, 60_000);

  test("layout-thrash is layout work that keeps coming, not a big screen mounting", async () => {
    const run = async (entry: string, steps: Scenario["steps"] = []) =>
      (await runScenario(resolveConfig({ entry, probes: { ready: "id:ready" } }), { ...quiet(15_000), steps })).metrics;
    // 1,500 rows mount on a timer at 1 s, then on each press: thousands of layouts, each time in one commit.
    const mount = await run("./fixtures/heavy-mount.tsx", [2_000, 2_300, 2_600].map((t) => ({ t, step: { press: "id:toggle" } })));
    expect(mount.layouts).toBeGreaterThan(2_000);
    expect(mount.maxLayoutRate).toBeLessThan(100);
    // 300 rows change width every 50 ms.
    const out = await runScenario(resolveConfig({ entry: "./fixtures/layout-thrash.tsx", probes: { ready: "id:ready" } }), quiet(15_000));
    expect(out.violations.map((v) => v.oracle)).toEqual(["layout-thrash"]);
  }, 60_000);

  test("dependency-isolation catches an optional endpoint outage breaking the core screen", async () => {
    const routes = {
      "https://api.test/feed": { body: { items: [1, 2] } },
      "https://api.test/recs": { body: { items: [3, 4] } },
    };
    const scenario: Scenario = {
      ...quiet(10_000),
      faultEnd: 6_000,
      episodes: [{ id: 0, source: "optional-outage", start: 0, end: 6_000, match: "https://api.test/recs*", p: 1, fault: { kind: "status", status: 503 } }],
    };
    const out = await runScenario(
      resolveConfig({
        entry: "./fixtures/cascade.tsx",
        routes,
        optionalTargets: "https://api.test/recs*",
        probes: { loading: "id:loading", error: "id:error", ready: "id:ready" },
      }),
      scenario,
    );
    expect(out.violations.map((v) => v.oracle)).toContain("dependency-isolation");
  }, 60_000);

  test("corrupt fault (empty & truncate) breaks a fragile JSON consumer", async () => {
    const routes = { "https://api.test/profile": { body: { user: { name: "Ada" } } } };
    const probes = { loading: "id:loading", ready: "id:ready" };
    const emptyScenario: Scenario = {
      ...quiet(10_000),
      faultEnd: 4_000,
      episodes: [{ id: 0, source: "corrupt-data", start: 0, end: 4_000, match: "*", p: 1, fault: { kind: "corrupt", mode: "empty" } }],
    };
    // Setting empty payload crashes render and leaves a blank screen.
    expect(await oraclesOf({ entry: "./fixtures/fragile-json.tsx", routes, probes }, emptyScenario)).toContain("blank-screen");

    const truncScenario: Scenario = {
      ...quiet(25_000),
      faultEnd: 20_000,
      episodes: [{ id: 0, source: "corrupt-data", start: 0, end: 20_000, match: "*", p: 1, fault: { kind: "corrupt", mode: "truncate" } }],
    };
    expect(await oraclesOf({ entry: "./fixtures/fragile-json.tsx", routes, probes }, truncScenario)).toContain("loading-timeout");
  }, 60_000);

  test("stream stall holds the connection open and trips loading-timeout", async () => {
    const stallScenario: Scenario = {
      ...quiet(25_000),
      faultEnd: 20_000,
      episodes: [{ id: 0, source: "stream-stall", start: 0, end: 20_000, match: "*", p: 1, fault: { kind: "stream", chunks: 3, chunkDelay: [50, 100], stall: true } }],
    };
    const out = await oraclesOf(
      { entry: "./fixtures/stream.tsx", routes: data, probes: { loading: "id:loading", ready: "id:ready" } },
      stallScenario,
    );
    expect(out).toContain("loading-timeout");
  }, 60_000);

  test("a11y explore discovers a dynamic recovery button without static selectors", async () => {
    const scenario: Scenario = {
      ...quiet(15_000),
      faultEnd: 4_000,
      episodes: [{ id: 0, source: "custom", start: 0, end: 4_000, match: "*", p: 1, fault: { kind: "status", status: 503 } }],
      steps: [{ t: 5_000, step: { explore: 42 } }],
    };
    const out = await runScenario(
      resolveConfig({ entry: "./fixtures/a11y-retry.tsx", routes: data, probes: { loading: "id:loading", error: "id:error", ready: "id:ready" } }),
      scenario,
    );
    expect(out.violations).toEqual([]);
    const stepEvent = out.trace.find((e) => e.type === "step");
    expect(stepEvent && stepEvent.type === "step" ? stepEvent.outcome : null).toBe("ok");
  }, 60_000);

  test("clockSkew, sleep, failImages, viewport and colorScheme steps execute cleanly", async () => {
    const scenario: Scenario = {
      ...quiet(15_000),
      faultEnd: 10_000,
      steps: [
        { t: 500, step: { clockSkew: -3_600_000 } },
        { t: 1_000, step: { failImages: "*" } },
        { t: 1_500, step: { viewport: [844, 390] } },
        { t: 2_000, step: { colorScheme: "dark" } },
        { t: 3_000, step: { sleep: 3_000 } },
      ],
    };
    const out = await runScenario(resolveConfig({ entry: "./fixtures/healthy.tsx", routes: data, probes: { ready: "id:ready" } }), scenario);
    expect(out.violations).toEqual([]);
    const stepEvents = out.trace.filter((e) => e.type === "step");
    expect(stepEvents.length).toBe(5);
    expect(stepEvents.every((e) => e.type === "step" && e.outcome === "ok")).toBe(true);
  }, 60_000);

  test("native module fault injection intercepts open.modules deterministically", async () => {
    const scenario: Scenario = {
      ...quiet(10_000),
      faultEnd: 3_000,
      episodes: [{
        id: 0,
        source: "custom",
        start: 0,
        end: 3_000,
        match: "*",
        p: 1,
        fault: { kind: "module", module: "nsh", export: "Clipboard.readText", error: "keychain locked" },
      }],
      steps: [{ t: 4_000, step: { explore: 7 } }],
    };
    const out = await runScenario(
      resolveConfig({
        entry: "./fixtures/module-fault.tsx",
        open: { modules: { nsh: { "Clipboard.readText": () => "ok" } } },
        probes: { loading: "id:loading", error: "id:error", ready: "id:ready" },
      }),
      scenario,
    );
    expect(out.violations).toEqual([]);
    const modEvents = out.trace.filter((e) => e.type === "module");
    expect(modEvents.length).toBe(2);
    expect(modEvents[0].type === "module" && modEvents[0].error).toBe("keychain locked");
    expect(modEvents[1].type === "module" && modEvents[1].error).toBeNull();
  }, 60_000);

  test("fine-grained shrinking shortens duration and narrows fault windows", async () => {
    const longScenario: Scenario = {
      version: 1,
      seed: 7,
      presets: ["slow-loris"],
      duration: 60_000,
      tick: 50,
      faultEnd: 40_000,
      episodes: [
        { id: 0, source: "slow-loris", start: 0, end: 35_000, match: "*", p: 1, fault: { kind: "hang" } },
      ],
      steps: [
        { t: 5_000, step: { colorScheme: "dark" } },
        { t: 10_000, step: { viewport: [844, 390] } },
      ],
    };
    const cfg = resolveConfig({
      entry: "./fixtures/once.tsx",
      routes: data,
      probes: { loading: "id:loading", ready: "id:ready" },
      oracles: { maxLoading: "3s" },
      checkReproducible: false,
      shrink: { maxRuns: 40 },
    });
    const res = await runAndExplain(cfg, longScenario);
    expect(res.passed).toBe(false);
    expect(res.minimized).toBeDefined();
    const min = res.minimized!.scenario;
    // Unrelated steps dropped, duration dramatically shortened from 60s, and fault window narrowed from 35s.
    expect(min.steps.length).toBe(0);
    expect(min.duration).toBeLessThan(15_000);
    expect(min.episodes.length).toBe(1);
    expect(min.episodes[0].end - min.episodes[0].start).toBeLessThan(10_000);
  }, 60_000);

  test("runGuided mutates corpus scenarios and aggregates behavioral coverage", async () => {
    const out = await runGuided(
      {
        entry: "./fixtures/healthy.tsx",
        duration: "5s",
        recovery: "2s",
        routes: data,
        probes: { ready: "id:ready" },
        presets: ["flaky-network", "env-churn"],
      },
      [1, 2, 3, 4, 5, 6],
      { warmup: 2, mutateRatio: 0.9 },
    );
    expect(out.results.length).toBe(6);
    expect(out.corpusSize).toBeGreaterThan(0);
    expect(out.mutatedRuns).toBeGreaterThan(0);
    expect(out.coverage).toContain("probe:ready");
  }, 60_000);

  test("a11y explore disambiguates duplicate selectors via >> nth=k", async () => {
    const scenario: Scenario = {
      ...quiet(5_000),
      faultEnd: 3_000,
      steps: [{ t: 500, step: { explore: 99 } }],
    };
    const out = await runScenario(
      resolveConfig({ entry: "./fixtures/a11y-ambiguous.tsx", probes: { ready: "id:ready" } }),
      scenario,
    );
    expect(out.violations).toEqual([]);
    const stepEvent = out.trace.find((e) => e.type === "step");
    expect(stepEvent && stepEvent.type === "step" ? stepEvent.outcome : null).toBe("ok");
    expect(stepEvent && stepEvent.type === "step" ? stepEvent.detail : "").toMatch(/>> nth=[01]$/);
    expect(out.coverage).toContain("probe:ready");
  }, 60_000);

  test("explore records crashing selector and shifts steps earlier before shortening duration", async () => {
    const scenario: Scenario = {
      version: 1,
      seed: 20,
      presets: ["a11y-explore", "env-churn"],
      duration: 25_000,
      tick: 50,
      faultEnd: 20_000,
      episodes: [],
      steps: [
        { t: 2_000, step: { colorScheme: "dark" } },
        { t: 12_000, step: { explore: 12345 } },
      ],
    };
    const cfg = resolveConfig({
      entry: "./fixtures/a11y-crash.tsx",
      checkReproducible: false,
      shrink: { maxRuns: 30 },
    });
    const res = await runAndExplain(cfg, scenario);
    expect(res.passed).toBe(false);
    expect(res.violations[0].oracle).toBe("app-crash");
    const origStep = res.trace?.find((e) => e.type === "step" && "explore" in e.step);
    expect(origStep && origStep.type === "step" ? origStep.outcome : null).toBe("failed");
    expect(origStep && origStep.type === "step" ? origStep.detail : null).toBe("role:button[Explode]");
    expect(res.minimized).toBeDefined();
    const min = res.minimized!.scenario;
    expect(min.steps.length).toBe(1);
    expect(min.steps[0].t).toBe(0);
    expect(min.duration).toBeLessThanOrEqual(2_000);
    const minStep = res.minimized!.trace.find((e) => e.type === "step");
    expect(minStep && minStep.type === "step" ? minStep.detail : null).toBe("role:button[Explode]");
    expect(minStep && minStep.type === "step" ? minStep.outcome : null).toBe("failed");
  }, 60_000);

  test("WebSocket chaos catches reconnect storms and missing backoff on ws-storm", async () => {
    const scenario: Scenario = {
      version: 1,
      seed: 1,
      presets: ["ws-disconnect-storm"],
      duration: 12_000,
      tick: 50,
      faultEnd: 6_000,
      episodes: [
        { id: 0, source: "ws-disconnect-storm", start: 500, end: 5_000, match: "*", p: 1, fault: { kind: "ws", action: "drop", code: 1006 } },
        { id: 1, source: "ws-disconnect-storm", start: 500, end: 5_000, match: "*", p: 1, fault: { kind: "ws", action: "reject" } },
      ],
      steps: [],
    };
    const out = await runScenario(
      resolveConfig({
        entry: "./fixtures/ws-storm.tsx",
        wsRoutes: {
          "ws://api.test/ws": {
            onOpen: (ws) => ws.send(JSON.stringify({ type: "hello" })),
          },
        },
        probes: { loading: "id:loading", error: "id:error", ready: "id:ready" },
      }),
      scenario,
    );
    const oracles = out.violations.map((v) => v.oracle);
    expect(oracles).toContain("ws-reconnect-storm");
    expect(oracles).toContain("ws-reconnect-backoff");
    expect(out.metrics.wsConnects).toBeGreaterThan(10);
    expect(out.metrics.wsFailedConnects).toBeGreaterThan(5);
    expect(out.metrics.maxWsConnectRate).toBeGreaterThan(5);
    expect(out.coverage).toContain("ws:ws://api.test/ws:ws:drop");
    expect(out.coverage).toContain("ws:ws://api.test/ws:ws:reject");
  }, 60_000);

  test("resilient WebSocket client survives drops, corrupt frames, reorder and blackhole via heartbeat", async () => {
    const scenario: Scenario = {
      version: 1,
      seed: 3,
      presets: ["ws-disconnect-storm", "ws-frame-chaos", "ws-blackhole"],
      duration: 28_000,
      tick: 50,
      faultEnd: 16_000,
      episodes: [
        { id: 0, source: "ws-frame-chaos", start: 0, end: 2_500, match: "*", p: 1, fault: { kind: "ws", action: "corrupt", corruptMode: "truncate" } },
        { id: 1, source: "ws-disconnect-storm", start: 2_500, end: 5_000, match: "*", p: 1, fault: { kind: "ws", action: "drop", code: 1006 } },
        { id: 2, source: "ws-disconnect-storm", start: 2_500, end: 5_000, match: "*", p: 1, fault: { kind: "ws", action: "reject" } },
        { id: 3, source: "ws-blackhole", start: 7_000, end: 15_000, match: "*", p: 1, fault: { kind: "ws", action: "blackhole" } },
      ],
      steps: [],
    };
    const out = await runScenario(
      resolveConfig({
        entry: "./fixtures/ws-resilient.tsx",
        wsRoutes: {
          "ws://api.test/ws": {
            onOpen: (ws) => ws.send(JSON.stringify({ type: "hello" })),
            onMessage: (data, ws) => {
              try {
                const msg = JSON.parse(data) as { type?: string };
                if (msg.type === "ping") ws.send(JSON.stringify({ type: "pong" }));
              } catch {}
            },
          },
        },
        probes: { loading: "id:loading", error: "id:error", ready: "id:ready" },
      }),
      scenario,
    );
    expect(out.violations).toEqual([]);
    expect(out.metrics.wsConnects).toBeGreaterThanOrEqual(3);
    expect(out.metrics.wsDroppedFrames).toBeGreaterThan(0);
    expect(out.coverage).toContain("ws:ws://api.test/ws:ws:blackhole");
    expect(out.coverage).toContain("ws:ws://api.test/ws:ws:corrupt:truncate");
    expect(out.coverage).toContain("ws:ws://api.test/ws:ws:drop");
  }, 60_000);

  test("a socket opens after the screen that made the first one is gone", async () => {
    const out = await runScenario(
      resolveConfig({
        entry: "./fixtures/ws-remount.tsx",
        wsRoutes: { "ws://api.test/ws": { onOpen: (ws) => ws.send("hello") } },
        probes: { loading: "id:loading", ready: "id:ready" },
      }),
      quiet(5_000),
    );
    expect(out.violations).toEqual([]);
    expect(out.metrics.wsConnects).toBe(2);
  }, 60_000);

  test("telemetry verification passes when OTLP error spans are exported and catches blindspots", async () => {
    const failOnce: Scenario = {
      ...quiet(10_000),
      faultEnd: 3_000,
      episodes: [{ id: 0, source: "custom", start: 0, end: 2_000, match: "https://api.test/*", p: 1, fault: { kind: "status", status: 503 } }],
      steps: [{ t: 3_500, step: { press: "Retry" } }],
    };

    const good = await runScenario(
      resolveConfig({
        entry: "./fixtures/otel-observed.tsx",
        routes: data,
        telemetry: { endpoint: "POST https://otel.test/v1/traces", expectWithin: "5s", verifyTracePropagation: true, minErrorContextSpans: 2 },
        probes: { loading: "id:loading", error: "id:error", ready: "id:ready" },
      }),
      failOnce,
    );
    expect(good.violations).toEqual([]);
    expect(good.metrics.telemetryExports).toBeGreaterThanOrEqual(1);
    expect(good.metrics.telemetryErrorSpans).toBeGreaterThanOrEqual(2);
    expect(good.metrics.telemetryDetected).toBe(true);
    expect(good.coverage).toContain("telemetry:otlp:error");
    expect(good.coverage).toContain("otel:span:load data:error");
    expect(good.coverage).toContain("otel:span:GET:error");
    expect(good.coverage).toContain("otel:edge:load data->GET");

    const blind = await runScenario(
      resolveConfig({
        entry: "./fixtures/otel-blindspot.tsx",
        routes: data,
        telemetry: { endpoint: "POST https://otel.test/v1/traces", expectWithin: "5s" },
        probes: { loading: "id:loading", error: "id:error", ready: "id:ready" },
        oracles: { recoverWithin: false },
      }),
      { ...failOnce, steps: [] },
    );
    expect(blind.metrics.telemetryDetected).toBe(false);
    expect(blind.violations.map((v) => v.oracle)).toContain("telemetry-blindspot");
  }, 60_000);

  test("zero-config accessibility busy heuristic triggers loading-timeout without probes.loading", async () => {
    const out = await runScenario(
      resolveConfig({
        entry: "./fixtures/busy-spinner.tsx",
        oracles: { maxLoading: "1s", recoverWithin: false },
      }),
      quiet(3_000),
    );
    expect(out.violations.map((v) => v.oracle)).toContain("loading-timeout");
    expect(out.skipped["loading-timeout"]).toBeUndefined();
    expect(out.metrics.maxLoadingMs).toBeGreaterThan(1_000);
    expect(out.metrics.mountItems).toBeGreaterThanOrEqual(0);
  }, 60_000);

  test("a11y explore discovers role-less text inputs, fuzz-types, and submits them", async () => {
    const scenario: Scenario = {
      ...quiet(5_000),
      faultEnd: 4_000,
      steps: [
        { t: 500, step: { explore: 1 } },
        { t: 1_000, step: { explore: 2 } },
        { t: 1_500, step: { explore: 3 } },
      ],
    };
    const out = await runScenario(
      resolveConfig({ entry: "./fixtures/a11y-input.tsx", probes: { ready: "id:ready" } }),
      scenario,
    );
    expect(out.violations).toEqual([]);
    const stepDetails = out.trace
      .filter((e): e is Extract<typeof e, { type: "step" }> => e.type === "step" && e.outcome === "ok")
      .map((e) => e.detail ?? "");
    expect(stepDetails.some((d) => d.startsWith("type"))).toBe(true);
    expect(stepDetails.some((d) => d.includes("Server URL"))).toBe(true);
  }, 60_000);

  test("storage-corrupt mutates open.storage at cold start and breaks a fragile JSON consumer", async () => {
    const base = {
      entry: "./fixtures/storage-fragile.tsx",
      open: { storage: { session: '{"name":"Ada"}' } },
      probes: { loading: "id:loading", ready: "id:ready" },
      oracles: { maxLoading: "1s", recoverWithin: false },
    };
    // Healthy storage loads cleanly.
    const ok = await runScenario(resolveConfig(base), quiet(2_000));
    expect(ok.violations).toEqual([]);

    // Corrupting storage with invalid JSON leaves Storage.getItem().then(JSON.parse) hanging in loading.
    const corruptScenario: Scenario = {
      ...quiet(3_000),
      faultEnd: 1_000,
      episodes: [{ id: 0, source: "storage-corrupt", start: 0, end: 1_000, match: "session", p: 1, fault: { kind: "storage", key: "session", mode: "corrupt-json" } }],
    };
    const broken = await runScenario(resolveConfig(base), corruptScenario);
    expect(broken.violations.map((v) => v.oracle)).toContain("loading-timeout");
  }, 60_000);
});
