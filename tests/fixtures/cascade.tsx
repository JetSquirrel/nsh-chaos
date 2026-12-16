// Couples a core endpoint (/feed) and an optional endpoint (/recs) in Promise.all:
// when only /recs fails, the whole screen enters the error state (dependency-isolation violation).
import { mount, signal, Text, View } from "nsh";
function App() {
  const state = signal<"loading" | "ready" | "error">("loading");
  Promise.all([
    fetch("https://api.test/feed").then((r) => { if (!r.ok) throw new Error("feed"); return r.json(); }),
    fetch("https://api.test/recs").then((r) => { if (!r.ok) throw new Error("recs"); return r.json(); }),
  ])
    .then(() => state.set("ready"))
    .catch(() => state.set("error"));
  return (
    <View>
      {state() === "loading" ? <Text testID="loading">Loading</Text> : state() === "error" ? <Text testID="error">Error</Text> : <Text testID="ready">Feed Ready</Text>}
    </View>
  );
}
mount(App);
