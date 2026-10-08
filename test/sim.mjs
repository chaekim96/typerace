// End-to-end room simulation against a running dev server:
//   npm run dev   (in another terminal), then   npm run sim [-- http://localhost:5182]
import assert from "node:assert/strict";

const BASE = process.argv[2] ?? "http://localhost:5182";
const WS = BASE.replace(/^http/, "ws");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let ok = 0;
const pass = (msg) => (ok++, console.log("  ✓", msg));

class Bot {
  constructor(name, code, pid = Math.random().toString(36).slice(2)) {
    Object.assign(this, { name, code, pid, msgs: [], state: null, race: null, you: null, bytes: [] });
  }
  open() {
    return new Promise((resolve) => {
      this.ws = new WebSocket(`${WS}/ws/${this.code}`);
      this.ws.onopen = () => {
        this.send({ t: "hello", name: this.name, pid: this.pid });
      };
      this.ws.onmessage = (e) => {
        const m = JSON.parse(e.data);
        this.msgs.push(m);
        if (m.t === "p") this.bytes.push(e.data.length);
        if (m.t === "welcome") this.you = m.you;
        if (m.t === "race") this.race = m;
        if (m.t === "state") {
          this.state = m;
          resolve(this);
        }
        if (m.t === "err" && m.fatal) resolve(this);
      };
      this.ws.onclose = () => resolve(this);
    });
  }
  send(m) {
    this.ws.send(JSON.stringify(m));
  }
  last(t) {
    return this.msgs.findLast((m) => m.t === t);
  }
  async waitFor(pred, ms = 15000) {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      if (pred(this)) return;
      await sleep(20);
    }
    throw new Error(`${this.name}: timed out waiting; last state ${JSON.stringify(this.state?.players)}`);
  }
  me() {
    return this.state.players.find((p) => p.id === this.you);
  }
  close() {
    this.ws.close();
  }
}

async function newRoom() {
  // Unranked: test bots must never land on the real leaderboard.
  const r = await fetch(`${BASE}/api/new?unranked=1`, { method: "POST" });
  const { code } = await r.json();
  assert.match(code, /^[A-Z]{4}$/);
  return code;
}

console.log(`TypeRace sim against ${BASE}`);

// Against a live site, make sure the current version is the one answering:
// mid-deploy, an old Worker can ignore ?unranked=1 while the new Room posts
// to the real leaderboard (happened once, 2026-10-07).
if (!/localhost|127\.0\.0\.1/.test(BASE)) {
  let ok = false;
  for (let k = 0; k < 12 && !ok; k++) {
    const r = await fetch(`${BASE}/api/leaderboard`).catch(() => null);
    ok = !!r && r.ok && "week" in (await r.json().catch(() => ({})));
    if (!ok) await sleep(5000);
  }
  if (!ok) throw new Error("Live site isn't serving the current version yet; wait a minute after deploying.");
  await sleep(30_000); // let the rollout finish everywhere
}

// Unknown room is rejected
{
  const b = await new Bot("x", "ZZZZ").open();
  assert.equal(b.last("err")?.fatal, true);
  pass("unknown room code is rejected");
}

const code = await newRoom();
pass(`created room ${code}`);
const a = await new Bot("Ana", code).open();
const b = await new Bot("Ben", code).open();
const c = await new Bot("Cy", code).open();
assert.equal(a.state.host, a.you);
pass("first joiner is host");

const dup = await new Bot("ana", code).open();
assert.match(dup.last("err").m, /taken/);
pass("duplicate nickname (case-insensitive) rejected");

// Non-host can't start
b.send({ t: "start" });
await sleep(150);
assert.equal(a.state.phase, "lobby");
pass("non-host can't start");

// Start: all get the same text and start time, before startAt
a.send({ t: "start" });
await Promise.all([a, b, c].map((x) => x.waitFor((y) => y.race)));
const { text, startAt } = a.race;
assert.ok([b, c].every((x) => x.race.text === text && x.race.startAt === startAt));
assert.ok(startAt - Date.now() > 2500, "start is in the future (countdown)");
assert.ok(!/[{}]/.test(text));
pass(`synced start: same text (${text.split(" ").length} words) + startAt for all`);

// Early progress before startAt is ignored
a.send({ t: "p", i: 5 });
await sleep(100);
assert.equal(b.msgs.filter((m) => m.t === "p").length, 0);
pass("progress before the start is ignored");

await sleep(startAt - Date.now() + 20);

// Ana types at ~120 WPM (10 chars/s), sending every 100 ms; Ben slower; Cy pastes.
const L = text.length;
c.send({ t: "p", i: Math.min(L, 200) });
let ai = 0,
  bi = 0;
const t0 = Date.now();
while (ai < L) {
  ai = Math.min(L, ai + 1 + (Math.random() < 0.5 ? 1 : 0)); // ~15 chars/s ≈ 180 WPM
  bi = Math.min(L, bi + 1);
  a.send({ t: "p", i: ai });
  b.send({ t: "p", i: bi });
  await sleep(100);
}
a.send({ t: "fin", ms: Date.now() - startAt, keys: L + 4, errs: 4 });
await b.waitFor((x) => x.state.players.find((p) => p.id === a.you).status === "done");
const ana = b.state.players.find((p) => p.id === a.you);
assert.equal(ana.place, 1);
// Compare with the pace Ana actually managed (timers stretch on a busy machine).
const expected = L / 5 / ((Date.now() - startAt) / 60000);
assert.ok(ana.wpm > 0 && ana.wpm <= 250 && Math.abs(ana.wpm - expected) / expected < 0.15, `ana wpm ${ana.wpm} vs ~${Math.round(expected)}`);
assert.ok(ana.acc < 100 && ana.acc > 90);
assert.ok(b.state.endsAt > Date.now() + 50_000, "60s end timer starts after the winner");
pass(`Ana finishes 1st at ${ana.wpm} WPM, ${ana.acc}% acc; 60s end timer started`);

const pmsgs = b.msgs.filter((m) => m.t === "p");
assert.ok(pmsgs.length > 10);
assert.ok(Math.max(...b.bytes) < 50, `max progress msg ${Math.max(...b.bytes)} bytes`);
pass(`progress relayed (${pmsgs.length} msgs to Ben, max ${Math.max(...b.bytes)} bytes)`);

// Cy "pasted" 200 chars in one go -> flagged on finish
c.send({ t: "p", i: L });
c.send({ t: "fin", ms: 1000, keys: L, errs: 0 });
await a.waitFor((x) => x.state.players.find((p) => p.id === c.you).status === "dnf");
assert.equal(a.state.players.find((p) => p.id === c.you).flagged, true);
pass("pasted / too-fast finish is flagged as DNF");

// Ben drops and rejoins within 10 s, keeps progress
const benPos = bi;
b.close();
await a.waitFor((x) => x.state.players.find((p) => p.id === b.you)?.conn === false);
const b2 = await new Bot("Ben", code, b.pid).open();
await b2.waitFor((x) => x.race);
assert.equal(b2.you, b.you);
assert.equal(b2.race.pos, benPos);
assert.equal(b2.me().status, "racing");
pass(`Ben reconnects within 10s and keeps progress (pos ${benPos})`);

// Ben finishes -> everyone done -> results
for (let i = benPos; i < L; ) {
  i = Math.min(L, i + 3); // ~360 WPM bursts: under the paste threshold
  b2.send({ t: "p", i });
  await sleep(100);
}
b2.send({ t: "fin", ms: Date.now() - startAt, keys: L, errs: 0 });
await a.waitFor((x) => x.state.phase === "results");
const ranked = a.state.players;
assert.equal(ranked.find((p) => p.id === b.you).place, 2);
pass("race ends when everyone finished; Ben 2nd; results phase");

// Host leaves -> next joiner becomes host after grace
// (first: kick test) Host kicks Cy
a.send({ t: "kick", id: c.you });
await c.waitFor((x) => x.last("err")?.m.includes("removed"));
await a.waitFor((x) => !x.state.players.some((p) => p.id === c.you));
const c2 = await new Bot("Cy", code, c.pid).open();
assert.match(c2.last("err").m, /removed/);
pass("host can kick; kicked player can't rejoin");

a.send({ t: "again" });
await b2.waitFor((x) => x.state.phase === "lobby");
pass("Race again -> back to lobby");

// Lengths are random across races (not fixed by the host)
const lens = new Set();
for (let k = 0; k < 6; k++) {
  b2.race = null;
  a.send({ t: "start" });
  await b2.waitFor((x) => x.race);
  const words = b2.race.text.split(" ").length;
  lens.add(words < 45 ? "short" : words < 85 ? "medium" : "long");
  // End fast: instant finishes are flagged DNF, which still ends the race.
  await sleep(b2.race.startAt - Date.now() + 10);
  for (const x of [a, b2]) {
    x.send({ t: "p", i: b2.race.text.length });
    x.send({ t: "fin", ms: 600_000, keys: 1, errs: 0 });
  }
  await a.waitFor((x) => x.state.phase === "results");
  a.send({ t: "again" });
  await a.waitFor((x) => x.state.phase === "lobby");
}
assert.ok(lens.size >= 2, `lengths seen: ${[...lens]}`);
pass(`passage length varies race to race (${[...lens].join(", ")})`);

a.close();
await b2.waitFor((x) => x.state.host === b2.you, 13000);
pass("host leaves -> next player becomes host (after 10s grace)");

// Leaderboard endpoint works, and unranked rooms never post to it
{
  const r = await fetch(`${BASE}/api/leaderboard`);
  assert.equal(r.status, 200);
  const { week, rows } = await r.json();
  assert.match(week, /^\d{4}-\d{2}-\d{2}$/);
  assert.equal(new Date(`${week}T12:00:00Z`).getUTCDay(), 1, "week starts on Monday");
  assert.ok(Array.isArray(rows) && rows.length <= 10);
  assert.ok(!rows.some((x) => ["ana", "ben", "cy"].includes(x.name.toLowerCase()) && x.wpm === ana.wpm));
  pass(`weekly leaderboard (week of ${week}, ${rows.length} rows); sim bots stayed off it`);
}

b2.close();
console.log(`\n${ok} checks passed`);
process.exit(0);
