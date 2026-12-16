// Calls a native module export (`Clipboard.readText` from `nsh`) on mount and on press.
import { Clipboard, mount, signal, Text, View } from "nsh";

function App() {
  const state = signal<"loading" | "ready" | "error">("loading");
  const load = () => {
    Promise.resolve()
      .then(() => Clipboard.readText())
      .then(() => state.set("ready"))
      .catch(() => state.set("error"));
  };
  load();
  return (
    <View>
      <View role="button" onPress={load}><Text>Read</Text></View>
      {state() === "loading" ? <Text testID="loading">Loading</Text> : state() === "error" ? <Text testID="error">Module Failed</Text> : <Text testID="ready">Module OK</Text>}
    </View>
  );
}
mount(App);
