// Properly reports OTLP/JSON error spans (with parent+child hierarchy and W3C traceparent) when an upstream request fails.
import { mount, signal, Text, View } from "nsh";
const TRACE_ID = "4bf92f3577b34da6a3ce929d0e0e4736";
const ROOT_SPAN_ID = "00f067aa0ba902b7";
const CHILD_SPAN_ID = "b7ad6b7169203331";

function App() {
  const state = signal<"loading" | "ready" | "error">("loading");
  const load = () => {
    state.set("loading");
    const t0Ns = `${Date.now()}000000`;
    fetch("https://api.test/data", {
      headers: { traceparent: `00-${TRACE_ID}-${CHILD_SPAN_ID}-01` },
    })
      .then((r) => {
        if (!r.ok) {
          state.set("error");
          const t1Ns = `${Date.now()}000000`;
          void fetch("https://otel.test/v1/traces", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              resourceSpans: [{
                scopeSpans: [{
                  spans: [
                    {
                      name: "load data",
                      traceId: TRACE_ID,
                      spanId: ROOT_SPAN_ID,
                      startTimeUnixNano: t0Ns,
                      endTimeUnixNano: t1Ns,
                      status: { code: 2, message: `HTTP ${r.status}` },
                      events: [{ name: "exception" }],
                    },
                    {
                      name: "GET",
                      traceId: TRACE_ID,
                      spanId: CHILD_SPAN_ID,
                      parentSpanId: ROOT_SPAN_ID,
                      startTimeUnixNano: t0Ns,
                      endTimeUnixNano: t1Ns,
                      status: { code: 2, message: `HTTP ${r.status}` },
                      attributes: [{ key: "http.response.status_code", value: { intValue: String(r.status) } }],
                    },
                  ],
                }],
              }],
            }),
          }).catch(() => {});
          return;
        }
        state.set("ready");
      })
      .catch((e) => {
        state.set("error");
        void fetch("https://otel.test/v1/traces", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            resourceSpans: [{
              scopeSpans: [{
                spans: [{ name: "load data", traceId: TRACE_ID, spanId: ROOT_SPAN_ID, status: { code: 2, message: String(e) }, events: [{ name: "exception" }] }],
              }],
            }],
          }),
        }).catch(() => {});
      });
  };
  load();
  return (
    <View>
      {state() === "loading" ? (
        <Text testID="loading">Loading</Text>
      ) : state() === "error" ? (
        <View testID="error"><View role="button" onPress={load}><Text>Retry</Text></View></View>
      ) : (
        <Text testID="ready">Ready</Text>
      )}
    </View>
  );
}
mount(App);
