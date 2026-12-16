import { chaos } from "nsh-chaos";

chaos(
  {
    entry: "./App.tsx",
    routes: { "GET https://api.example.com/feed": { body: [{ id: 1, title: "Hello" }, { id: 2, title: "World" }] } },
    probes: { loading: "id:loading", error: "id:error", ready: "id:feed" },
    actions: [{ press: "Refresh" }],
    shrink: { maxRuns: 24 },
  },
  { seeds: 30 },
);
