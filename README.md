# TypeRace

A tiny browser typing race for classmates. Share a link, everyone types the same short story, first to finish wins. No accounts, no ads.

## Run it

```bash
npm install
npm run dev        # http://localhost:5173 — client + room server in one process
```

Open the page in two browser windows (or two tabs) to race yourself.

| Command | What it does |
| --- | --- |
| `npm test` | Typing-engine unit tests |
| `npm run sim -- http://localhost:5173` | 3-bot end-to-end race against a running server (default URL: port 5182) |
| `npm run build` | Type-check client + worker, build to `dist/` |
| `npm run deploy` | Build and deploy to Cloudflare (run `npx wrangler login` once first) |

## How it works

```
browser ──(typing checked locally, 0 network)──▶ screen
   │  {"t":"p","i":123}  ~10/s, <30 bytes
   ▼
Cloudflare Worker ──▶ Durable Object "Room" (one per 4-letter code, in memory)
   │  relays progress to everyone else in the room
   ▼
other browsers animate opponent bars between updates
```

- **`shared/engine.ts`**: the typing engine. The hidden `<input>` holds only the current word, and its value is the source of truth, so desktop keyboards, phone keyboards, autocorrect and IME all share one code path. Wrong characters block progress until you backspace. Curly quotes from phones count as straight.
- **`worker/index.ts`**: the Worker (`POST /api/new`, `GET /ws/:code`) and the `Room` Durable Object: lobby, random story pick, synced start, progress relay, finish/anti-cheat, rejoin grace, host hand-off, kick, idle expiry.
- **`src/main.ts`**: the whole client (vanilla TS, no framework): home, join, lobby, race, results.
- **`shared/stories.json`**: 20 original passages (7 short, about 30 words; 7 medium, about 60; 6 long, about 100). Each race picks one at random, any length, avoiding the room's last few. They stay on the server, so players can't peek.

### Fair start
On connect the client pings the server a few times and keeps the clock offset from the lowest-latency sample. The server broadcasts `startAt` (server time, about 3.4 s ahead), and every client schedules its countdown and GO against its synced clock. Beeps, GO and progress sends run on timers, not `requestAnimationFrame`, so they still fire in background tabs (the tab title flashes too).

### Rules (from the PRD)
- WPM = (correct chars ÷ 5) ÷ minutes. Fixed errors lower accuracy, not WPM. The live WPM is a rolling 5-second average.
- Race ends when everyone finishes or 60 s after the winner (5 min hard cap).
- Disconnect mid-race → 10 s to rejoin with progress kept (a refresh auto-rejoins), then DNF.
- Host leaves → next player by join order becomes host (after the 10 s grace).
- Anti-cheat: a progress jump of more than 25 chars in under 150 ms, or a finish above 250 WPM, is flagged as DNF.
- Rooms: max 10 players, unique nicknames (case-insensitive), closed after 30 min idle.

### Keyboard
Enter starts (host). On results, Tab + Enter = Race again. "Back to home" appears once you finish and on the results screen.

## Deploy notes
Deploys as a single Worker with static assets (same platform as Cloudflare Pages; one deploy instead of two). Durable Objects on the free plan need SQLite-backed classes, which is what the `v1` migration declares. After `npx wrangler login`, `npm run deploy` prints the `*.workers.dev` URL.
