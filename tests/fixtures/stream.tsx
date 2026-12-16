// Reads the full response body via `r.text()` so a mid-stream stall (`open: true`) keeps it loading.
import { mount, signal, Text, View } from "nsh";
function App() {
  const state = signal<"loading" | "ready" | "error">("loading");
  fetch("https://api.test/data")
    .then((r) => (r.ok ? r.text() : Promise.reject(new Error("bad status"))))
    .then(() => state.set("ready"))
    .catch(() => state.set("error"));
  return (
    <View>
      {state() === "loading" ? <Text testID="loading">Loading</Text> : state() === "error" ? <Text testID="error">Failed</Text> : <Text testID="ready">Data</Text>}
    </View>
  );
}
mount(App);
