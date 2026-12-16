// A feed that does what many first versions do: on any failure it retries after 100 ms, forever, with no
// timeout. Fine on a good network; under a 503 storm it hammers the upstream, and a request that never
// answers leaves the spinner up for good. nsh-chaos finds both.
import { mount, signal, Text, View } from "nsh";

type Item = { id: number; title: string };

function App() {
  const items = signal<Item[] | null>(null);

  async function load(): Promise<void> {
    try {
      const res = await fetch("https://api.example.com/feed");
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      items.set((await res.json()) as Item[]);
    } catch {
      setTimeout(load, 100); // the bug: no backoff, no cap, no timeout
    }
  }
  load();

  return (
    <View class="flex-1 p-4 gap-2 bg-background">
      <View testID="refresh" role="button" onPress={() => load()} class="self-start rounded-md bg-primary px-3 py-2">
        <Text class="text-primary-foreground">Refresh</Text>
      </View>
      {items() ? (
        <View testID="feed" class="gap-2">
          {items()!.map((item) => <Text class="text-foreground">{item.title}</Text>)}
        </View>
      ) : (
        <Text testID="loading" class="text-muted-foreground">Loading…</Text>
      )}
    </View>
  );
}

mount(App);
