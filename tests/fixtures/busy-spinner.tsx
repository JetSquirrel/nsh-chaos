// Renders a busy accessibility state with no explicit probes.loading testID:
// tests zero-config heuristic loading-timeout detection via AccessibilityNode.busy.
import { mount, Text, View } from "nsh";

function App() {
  return (
    <View accessibilityLabel="Syncing" accessibilityState={{ busy: true }}>
      <Text>Syncing workspace…</Text>
    </View>
  );
}
mount(App);
