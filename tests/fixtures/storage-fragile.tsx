// Reads persisted JSON from Storage on startup without try/catch or schema validation:
// crashes when storage-corrupt injects invalid JSON or wrong-type payloads.
import { mount, signal, Storage, Text, View } from "nsh";

function App() {
  const user = signal<{ name: string } | null>(null);
  const loaded = signal(false);
  Storage.getItem("session").then((raw) => {
    if (raw !== null) {
      const parsed = JSON.parse(raw) as { name: string };
      user.set({ name: parsed.name.toUpperCase() });
    }
    loaded.set(true);
  });
  return (
    <View>
      {loaded() ? <Text testID="ready">{user()?.name ?? "Guest"}</Text> : <Text testID="loading">Loading</Text>}
    </View>
  );
}
mount(App);
