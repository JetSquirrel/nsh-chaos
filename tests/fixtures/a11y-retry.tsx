// Shows a dynamic recovery button only after a failure: tests deterministic `explore` via app.accessibility().
import { mount, signal, Text, View } from "nsh";
function App() {
  const state = signal<"loading" | "error" | "ready">("loading");
  const load = () => {
    state.set("loading");
    fetch("https://api.test/data")
      .then((r) => state.set(r.ok ? "ready" : "error"))
      .catch(() => state.set("error"));
  };
  load();
  return (
    <View>
      {state() === "loading" ? (
        <Text testID="loading">Loading</Text>
      ) : state() === "error" ? (
        <View testID="error">
          <View role="button" onPress={load}><Text>Recover Now</Text></View>
        </View>
      ) : (
        <Text testID="ready">Recovered</Text>
      )}
    </View>
  );
}
mount(App);
