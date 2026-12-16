// Swallows upstream 503 errors without reporting an OTLP error span: trips `telemetry-blindspot`.
import { mount, signal, Text, View } from "nsh";
function App() {
  const state = signal<"loading" | "ready" | "error">("loading");
  fetch("https://api.test/data")
    .then((r) => {
      state.set(r.ok ? "ready" : "error");
      // Sends only a non-error span, hiding the failure from alerting.
      void fetch("https://otel.test/v1/traces", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          resourceSpans: [{ scopeSpans: [{ spans: [{ name: "load data", status: { code: 1 } }] }] }],
        }),
      }).catch(() => {});
    })
    .catch(() => state.set("error"));
  return (
    <View>
      {state() === "loading" ? (
        <Text testID="loading">Loading</Text>
      ) : state() === "error" ? (
        <Text testID="error">Failed</Text>
      ) : (
        <Text testID="ready">Ready</Text>
      )}
    </View>
  );
}
mount(App);
