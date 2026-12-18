<a href="https://typerace.typerace.workers.dev">
<picture>
  <source media="(prefers-color-scheme: dark)" srcset="brand/readme/header-dark.png">
  <img src="brand/readme/header-light.png" alt="TypeRace: Settling who types fastest, with one link and no sign-up.">
</picture>
</a>

**[Try it live →](https://typerace.typerace.workers.dev)**

A tiny browser typing race for classmates. Share a link, everyone types the same short story, first to finish wins. No accounts, no ads.

## Screenshots

Screenshots use sample data: a scripted race between two test players (Chae and Sam) on a local server, with test runs on the leaderboard.

<p align="center"><img src="docs/screenshots/race.png" alt="A sample race between two test players: progress lanes for each, live WPM, and a red typo highlighted in the passage"></p>

| Home + weekly leaderboard | Lobby | Results |
| --- | --- | --- |
| <img src="docs/screenshots/home.png" alt="Home screen with a nickname field, a New race button, a join-by-code field, and this week's leaderboard of test runs"> | <img src="docs/screenshots/lobby.png" alt="Lobby for room EBAY: the room code, a share link with Copy link, two test players (Chae as host, Sam), and a Start race button"> | <img src="docs/screenshots/results.png" alt="Results for a sample race: Chae first at 150 WPM, Sam second at 105 WPM, and a WPM-over-time chart"> |

On a phone, and in dark mode:

<p>
  <img src="docs/screenshots/race-mobile.png" alt="Mid-race on a phone: the passage and current line at the top, above the keyboard" width="280">
  <img src="docs/screenshots/results-mobile.png" alt="Results table and WPM chart on a phone" width="280">
</p>

<img src="docs/screenshots/race-dark.png" alt="The same sample race in dark mode">

## Run it

```bash
npm install
npm run dev        # http://localhost:5173 (client + room server in one process)
```

Open the page in two browser windows (or two tabs) to race yourself.

| Command | What it does |
| --- | --- |
| `npm test` | Typing-engine unit tests |
| `npm run sim -- http://localhost:5173` | 3-bot end-to-end race against a running server (default URL: port 5182) |
| `npm run screenshots` | Regenerate README screenshots against the local dev server (default port 5182; pass another URL after `--`) |
| `npm run build` | Type-check client + worker, build to `dist/` |
| `npm run deploy` | Build and deploy to Cloudflare (run `npx wrangler login` once first). Running the sim against the live site waits for the new version first, so its bots never reach the real leaderboard. |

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
- **`Leaderboard`** (also in `worker/index.ts`): one global Durable Object holding each nickname's best run per week; served at `GET /api/leaderboard` as `{ week, rows, lastWeek }`.
- **`src/main.ts`**: the whole client (vanilla TS, no framework): home, join, lobby, race, results.
- **`shared/stories.json`**: 20 original passages (7 short, about 30 words; 7 medium, about 60; 6 long, about 100). Each race picks one at random, any length, avoiding the room's last few. They stay on the server, so players can't peek.

### Fair start
On connect the client pings the server a few times and keeps the clock offset from the lowest-latency sample. The server broadcasts `startAt` (server time, about 3.4 s ahead), and every client schedules its countdown and GO against its synced clock. Beeps, GO and progress sends run on timers, not `requestAnimationFrame`, so they still fire in background tabs (the tab title flashes too).

### Rules
- WPM = (correct chars ÷ 5) ÷ minutes. Fixed errors lower accuracy, not WPM. The live WPM is a rolling 5-second average.
- Race ends when everyone finishes or 60 s after the winner (5 min hard cap).
- Disconnect mid-race → 10 s to rejoin with progress kept (a refresh auto-rejoins), then DNF.
- Host leaves → next player by join order becomes host (after the 10 s grace).
- Anti-cheat: a progress jump of more than 25 chars at a rate above 0.04 chars/ms (about 480 WPM), or a finish above 250 WPM, is flagged as DNF.
- Rooms: max 10 players, unique nicknames (case-insensitive), closed after 30 min idle.
- Weekly class leaderboard: the home screen shows this week's top 10 by WPM (week = Monday 12am to Monday 12am Pacific), best run per nickname (case-insensitive), plus last week's champion. Every clean finish counts, solo races included; flagged runs don't. Stored in a `Leaderboard` Durable Object (SQLite, one row per week and name). `npm run sim` uses unranked rooms (`POST /api/new?unranked=1`), so test bots never post to it.
- Phones: the layout works down to 320 px. The passage and current line sit at the top, above the on-screen keyboard. iOS only opens the keyboard from a real tap, so racers get a "Tap to type" button (from the countdown on) whenever the input isn't focused. Autocorrect, QuickType suggestions and smart quotes are handled by the typing engine.

### Keyboard
Enter starts (host). On results, Tab + Enter = Race again. "Back to home" appears once you finish and on the results screen.

## Known issues

- Leaderboard names aren't tied to accounts. Anyone can race under any nickname, and the best run per name (case-insensitive) counts.
- Anti-cheat is light. It catches pasted jumps and finishes above 250 WPM. Accuracy is counted in the browser and not checked by the server.
- Tests cover the typing engine only (`npm test`, 7 tests). The room server and leaderboard are checked by the 3-bot `npm run sim`, not by unit tests.

## Deploy notes
Deploys as a single Worker with static assets (same platform as Cloudflare Pages; one deploy instead of two). Durable Objects on the free plan need SQLite-backed classes, which is what the `v1` migration declares. After `npx wrangler login`, `npm run deploy` prints the `*.workers.dev` URL.

---

<p align="center"><a href="https://chaekim.vercel.app"><img src="brand/readme/seal.svg" width="10" height="10" alt=""> <sub>a Chae Kim build</sub></a></p>
