// Stores raw 200 JSON in state and reads `profile().user.name.toUpperCase()` during render:
// crashes on `corrupt: empty` / `partial`, and hangs in loading on `corrupt: truncate`.
import { mount, signal, Text, View } from "nsh";
function App() {
  const profile = signal<any>(null);
  fetch("https://api.test/profile")
    .then((r) => r.json())
    .then((d) => profile.set(d));
  return (
    <View>
      {profile() ? <Text testID="ready">{profile().user.name.toUpperCase()}</Text> : <Text testID="loading">Loading</Text>}
    </View>
  );
}
mount(App);
