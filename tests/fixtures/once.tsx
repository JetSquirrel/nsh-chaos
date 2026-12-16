// Loads once, and on failure shows an error for good: it never comes back by itself.
import { mount, signal, Text, View } from "nsh";
function App() {
  const state = signal<"loading" | "ready" | "error">("loading");
  fetch("https://api.test/data")
    .then((r) => state.set(r.ok ? "ready" : "error"))
    .catch(() => state.set("error"));
  return (
    <View>
      {state() === "loading" ? <Text testID="loading">Loading</Text> : state() === "error" ? <Text testID="error">Failed</Text> : <Text testID="ready">Data</Text>}
    </View>
  );
}
mount(App);
