# TypeRace: PRD

My PRD for TypeRace, from the [blueprint template](https://github.com/chaekim96/product-blueprint/blob/main/prd-template.md). TypeRace shipped before this file existed, so it was filled in afterward from the code, the git history, the README and the [case page](https://chaekim.vercel.app/projects/typerace) on 2026-12-26.

Anything marked **TBD** needs my input. Nothing here is guessed: if the repo doesn't show it, it says so.

| Field | Value |
| --- | --- |
| Product | TypeRace |
| One-line pitch | A typing race for classmates: share a link, everyone types the same short story, first to finish wins. No accounts, no ads. |
| Owner | Chae Kim |
| Builder | Claude Code |
| Theme | Its own: ink on near-white, Fraunces headings and numbers, Poppins body, no accent color. Closest to Paper (see [design system](https://github.com/chaekim96/product-blueprint/blob/main/design-system.md)) |
| Mark accent | `#0a84ff` (see [accents in use](https://github.com/chaekim96/product-blueprint/blob/main/brand/marks.md#accents-in-use)) |
| Portfolio page | `/projects/typerace` |
| Loop | 1 |
| Started | 2026-10-07 (first commit) |

---

## 1. Discover

**Problem in one sentence:** TBD. The case page's version: there's no typing race a class can join from one link in a few seconds, on a laptop or a phone, without accounts or ads.

**Who has it (be specific):** Classmates who want a quick, friendly typing competition (README and case page). TBD: which class or group, and how many people.

**Evidence it's real:**

1. TBD
2. TBD
3. TBD

**What they do today instead:** TBD. Presumably existing typing-race sites, which need accounts or show ads. Name them.

Prompts to use: `discover-problem-framing`, `discover-competitor-scan`

### Gate G1: Problem

| Check | Pass? |
| --- | --- |
| Problem fits in one sentence without "and" | TBD |
| A named type of user, not "everyone" | Yes (classmates) |
| At least 3 pieces of evidence | No |
| You know the current workaround | TBD |

---

## 2. Define

**Hypothesis:** TBD. A draft to confirm: if a race starts from one shared link with no sign-up, classmates will race each other every week, measured by the number of players on the weekly leaderboard.

**Primary metric (one only):** TBD. Candidate: unique nicknames with a clean finish per week. The weekly leaderboard already stores the best run per nickname per week, so this can be counted without adding analytics.

**Target and timeframe:** TBD

**Core flow:**

1. Enter a nickname and start a new race.
2. Share the link or the four-letter code.
3. Friends join the lobby; the host starts the race.
4. Everyone types the same story, with live progress for each player.
5. See results: order, WPM, accuracy and a WPM chart.

**In scope (v1):** all shipped:

- Rooms by four-letter code, up to 10 players, unique nicknames
- Synced countdown so everyone starts at the same instant
- Typing checked in the browser, one input path for desktop, phone, autocorrect and smart quotes
- Live progress, results with a WPM chart, Race again
- Rejoin within 10 seconds after a refresh or disconnect, host hand-off, kick
- Light anti-cheat (pasted jumps, finishes above 250 WPM)
- A weekly top-10 class leaderboard, resetting Monday at midnight Pacific
- 20 original stories in three lengths

**Not doing (v1):** from the README and the case page:

- Accounts or sign-up (leaderboard names aren't tied to a person)
- Ads
- A database (each room lives in memory in its own Durable Object)
- Server-side checks of accuracy

**Risks and open questions:**

- **Leaderboard names can be taken.** Anyone can race under any nickname, so a classmate's name can be used on the board.
- **Anti-cheat is light.** It catches pasted jumps and finishes above 250 WPM. Accuracy is counted in the browser and not checked by the server.
- **Test traffic in production.** Right after one deploy, the simulation put two bots on the live leaderboard because the old server was still answering. They were removed, and the simulation now uses unranked rooms and waits for the new version.

### Gate G2: Brief

| Check | Pass? |
| --- | --- |
| Hypothesis is written and dated | No (draft above, not confirmed) |
| One primary metric with a target | No |
| Core flow is 5 steps or fewer | Yes |
| "Not doing" list has at least 3 items | Yes |

---

## 3. Design

**Theme:** TypeRace's own, applied 2026-10-11: ink `#111110` on near-white `#FEFEFC` and `#F8F8F6`, small text `#6B6862`, Fraunces for headings and numbers, Poppins for everything else. Red marks typos only, as an error state. Untyped passage text is 3.3:1 against the background.

**Accent color (token):** none in the product (ink only). The mark uses `#0a84ff`.

**Font:** Fraunces (headings, numbers), Poppins (body)

**Key screens:**

| Screen | Purpose | Primary action |
| --- | --- | --- |
| Home | Start or join, see this week's fastest | New race |
| Lobby | Gather players | Copy link, then Start race (host) |
| Race | Type the story, watch the others | Type |
| Results | See who won and how | Race again |

**Headline and subhead:** "Race your friends." / "Share a link, type the same story, first to finish wins. No sign-up."

### Build mark

| Field | Value |
| --- | --- |
| Pictogram (what the build does, no letters) | Three speed lines racing toward a text cursor |
| Spark (the one detail that turns white) | The cursor |
| Accent and nearest neighbor | `#0a84ff`, nearest task-progress at 33.9 |
| `npm run check:mark` result | PASS (2026-12-26) |
| Checked at 16px next to its neighbors | Yes (portfolio home grid) |
| Avoids other companies' logos and colors | Yes |

### Gate G3: Design

Not scored yet. Score with the [design rubric](https://github.com/chaekim96/product-blueprint/blob/main/design-system.md#design-rubric-gate-g3).

| D1 | D2 | D3 | D4 | D5 | D6 | D7 | D8 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| | | | | | | | |

| Brand check | Pass? |
| --- | --- |
| The product uses its own theme, not my Stamp look | Partly. It uses my personal ink, near-white and fonts, with no accent of its own. |
| The brush name mark doesn't appear anywhere in the product | Yes (removed 2026-11-12) |
| The mark passes `npm run check:mark` | Yes |

---

## 4. Build

**Repo:** [chaekim96/typerace](https://github.com/chaekim96/typerace)

**Preview URL:** https://typerace.typerace.workers.dev

**Stack notes:**

- Vite and vanilla TypeScript, no framework. The client is about 11.7 KB gzipped (JS 7.7, CSS 3.1, HTML 0.9).
- One Cloudflare Worker serves the static files and the API (`POST /api/new`, `GET /ws/:code`, `GET /api/leaderboard`).
- Each room is a Durable Object held in memory. The weekly leaderboard is one global Durable Object on SQLite. No other database, no auth.
- Progress updates are under 30 bytes, about ten a second. Stories stay on the server so players can't read ahead.

**AI features:** none. TypeRace doesn't call a model.

| Feature | Prompt ID | Model | Called from |
| --- | --- | --- | --- |
| none | | | |

Prompts to use: `build-add-feature`, `build-fix-bug`

### Gate G4: Build

Checked 2026-12-26 against the local dev server (client and room server in one process).

| Check | Pass? |
| --- | --- |
| Core flow works end to end | Yes. `npm run sim` raced 3 bots through join, start, finish, results, kick, Race again and host hand-off: 17 of 17 checks passed. |
| Works at 375px and 1440px | Yes, no sideways scroll at either width. The README says it works down to 320px. |
| No console errors on the core flow | Yes on the home screen. Not checked by hand mid-race. |
| No API keys or secrets in client code | Yes. There are no keys; the app has none to leak. |
| Empty, loading and error states exist | Empty: yes ("No races yet this week. Finish one to take the top spot."). Others not checked. |
| Data survives a page reload | Yes for what's meant to: a refresh mid-race rejoins with progress kept (10 seconds' grace). Rooms close after 30 minutes idle by design. |

`npm test` passes (7 typing-engine tests) and `npm run build` type-checks the client and the worker.

---

## 5. Evaluate

**AI feature evals:** not applicable (no AI features).

**Usability check:** not run. TBD: has a class raced on it? If so, how many people, and where did they get stuck?

| Person | Finished unaided? | Where they got stuck |
| --- | --- | --- |
| | | |

### Gate G5: Quality

| Check | Pass? |
| --- | --- |
| Every AI feature meets its pass target | Not applicable |
| Prompt-injection and empty-input cases pass | Not applicable. Nicknames are unique per room and checked case-insensitively. |
| At least 3 of 5 users finish the core task unaided | Not run |
| Top usability issue is fixed or logged | Not run |

---

## 6. Ship

**Live URL:** https://typerace.typerace.workers.dev

**Name and domain check:** the title is "TypeRace" and og:url matches the live URL. There's no canonical link, and the meta description ("A tiny typing race for friends") doesn't match the share description ("Settle who types fastest, with one link and no sign-up").

**Baseline (day 1) for primary metric:** not recorded. The leaderboard keeps the current and last week, so earlier weeks can't be counted.

### Gate G6: Launch

| Check | Pass? |
| --- | --- |
| Name, title, meta and canonical URL match | Partly: no canonical link, and two different descriptions |
| OG image and description set | Yes |
| Analytics tracks the primary metric | Partly: the leaderboard holds unique names per week, but only for two weeks |
| AI calls run on the server | Not applicable |
| Baseline recorded | No |
| Launch post written and scheduled | TBD |
| Launch post and README pass `eval-copy-review` | README: yes (em dashes removed 2026-12-18) |

---

## 7. Show it (portfolio)

| Item | Done? | Link or note |
| --- | --- | --- |
| Case page `scripts/projects/typerace.py` | Yes | [/projects/typerace](https://chaekim.vercel.app/projects/typerace). Its first bullet says "Wrote a PRD first", but no PRD was ever in the repo. Reword it, or point it here. |
| Mark `assets/img/brand/typerace.svg`, accent added to marks.md | Yes | `#0a84ff` |
| Share card and touch icon rendered | Yes | |
| Profile README row | Yes | |
| Sample data labeled in every screenshot | Yes | README, 2026-12-18: test players Chae and Sam, test runs on the board |
| Status is honest | Yes | README "Known issues" section |

---

## Decision log

Filled in from commits and the README. The options weighed at the time weren't written down, so that column says so.

| Date | Decision | Options considered | Why this one |
| --- | --- | --- | --- |
| 2026-10-07 | One Durable Object per room, no database | Not recorded | A race is short-lived; memory is enough, and Durable Objects run free on SQLite-backed classes |
| 2026-10-07 | Check typing in the browser, send only progress | Not recorded | Zero network delay while typing; updates stay under 30 bytes |
| 2026-10-07 | Drop Mad Libs blanks from the stories | Not recorded | Simplify the lobby to link, players and Start |
| 2026-10-07 | Leaderboard resets weekly instead of all-time | All-time board (shipped first, same day) | TBD |
| 2026-10-07 | Flag paste by typing rate, not by the size of the jump | Size of the jump (shipped first) | TBD |
| 2026-10-07 | Sim bots race in unranked rooms and wait for the new deploy | Not recorded | Test bots landed on the live board once |
| 2026-10-11 | No accent color in the UI; red only for typos | Not recorded | Brand rules at the time |

## Results and next loop

**Hypothesis held?** Unclear. No hypothesis was written before building, and no metric was tracked.

**What we learned:** Keep test traffic out of production by design, before the first deploy, not after bots reach the live board (case page).

**Lesson for the blueprint:** TBD. The test-traffic lesson isn't in in [lessons.md](https://github.com/chaekim96/product-blueprint/blob/main/lessons.md) yet. Add it if it should apply to every build.

**Next problem to take into Discover:** TBD

## Changelog

| Date | Loop | Change |
| --- | --- | --- |
| 2026-12-26 | 1 | PRD written after the fact from the code, history and case page. G4 checked against the local dev server and the 3-bot sim. |
