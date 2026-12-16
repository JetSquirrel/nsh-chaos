// The same feed written to survive a bad network: one request at a time, a 5 s timeout, exponential backoff
// with jitter (capped at 8 s) that honours Retry-After, an error screen instead of an endless spinner, and the
// last good data kept on screen while it retries. nsh-chaos passes it on every seed.
import { mount, signal, Text, View } from "nsh";

type Item = { id: number; title: string };

const TIMEOUT_MS = 5_000;
const BASE_MS = 500;
const CAP_MS = 8_000;

function App() {
  const items = signal<Item[] | null>(null);
  const failing = signal(false);
  let inFlight = false;
  let attempt = 0;
  let retryTimer: ReturnType<typeof setTimeout> | null = null;

  function scheduleRetry(retryAfterMs: number): void {
    attempt++;
    const ceiling = Math.min(CAP_MS, BASE_MS * 2 ** (attempt - 1));
    const wait = Math.max(retryAfterMs, ceiling / 2 + Math.random() * (ceiling / 2)); // "equal jitter"
    retryTimer = setTimeout(load, wait);
  }

  async function load(): Promise<void> {
    if (inFlight) return; // single flight: a tap while loading does not start a second request
    if (retryTimer !== null) clearTimeout(retryTimer);
    retryTimer = null;
    inFlight = true;
    const abort = new AbortController();
    const timeout = setTimeout(() => abort.abort(), TIMEOUT_MS);
    let retryAfterMs = 0;
    try {
      const res = await fetch("https://api.example.com/feed", { signal: abort.signal });
      if (!res.ok) {
        const ra = Number(res.headers.get("retry-after"));
        if (res.status === 429 && Number.isFinite(ra)) retryAfterMs = ra * 1000;
        throw new Error(`HTTP ${res.status}`);
      }
      items.set((await res.json()) as Item[]);
      failing.set(false);
      attempt = 0;
    } catch {
      failing.set(true);
      scheduleRetry(retryAfterMs);
    } finally {
      clearTimeout(timeout);
      inFlight = false;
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
          {failing() ? <Text testID="stale" class="text-muted-foreground">Can't reach the server: showing saved posts</Text> : null}
          {items()!.map((item) => <Text class="text-foreground">{item.title}</Text>)}
        </View>
      ) : failing() ? (
        <View testID="error" class="gap-2">
          <Text class="text-foreground">Couldn't load the feed. Retrying…</Text>
        </View>
      ) : (
        <Text testID="loading" class="text-muted-foreground">Loading…</Text>
      )}
    </View>
  );
}

mount(App);
