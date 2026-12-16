// Renders an unlabeled-role <Input> (like real NSH apps) whose submit crashes on invalid JSON input.
import { mount, signal, Text, View } from "nsh";
import { Input } from "nsh/base";

function App() {
  const value = signal("");
  const submitted = signal<string | null>(null);
  return (
    <View>
      <Text testID="ready">Form</Text>
      <Input
        accessibilityLabel="Server URL"
        placeholder="Server URL"
        value={value()}
        onChange={(next) => value.set(next)}
        onSubmit={() => {
          submitted.set(value());
        }}
      />
      {submitted() !== null ? <Text testID="submitted">{`Submitted:${submitted()}`}</Text> : null}
    </View>
  );
}
mount(App);
