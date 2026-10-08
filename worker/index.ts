import { DurableObject } from "cloudflare:workers";
import stories from "../shared/stories.json";
import {
  END_AFTER_WINNER_MS,
  GRACE_MS,
  MAX_PLAYERS,
  MAX_WPM,
  NAME_MAX,
  START_LEAD_MS,
  wpmOf,
  type C2S,
  type Board,
  type LeaderRow,
  type Len,
  type Phase,
  type PublicPlayer,
  type S2C,
  type Status,
} from "../shared/protocol.ts";

interface Env {
  ROOMS: DurableObjectNamespace<Room>;
  LEADERBOARD: DurableObjectNamespace<Leaderboard>;
}

interface Story {
  id: string;
  len: Len;
  text: string;
}

const STORIES = stories as Story[];
const CODE_CHARS = "ABCDEFGHJKLMNPQRSTUVWXYZ"; // no I/O: easy to read aloud
const IDLE_MS = 30 * 60_000;
const RACE_CAP_MS = 5 * 60_000; // safety net if nobody ever finishes
const CLAIM_KEY = "claimedAt";
const UNRANKED_KEY = "unranked";
const BOARD_SIZE = 10;

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    const url = new URL(req.url);
    if (url.pathname === "/api/leaderboard" && req.method === "GET") {
      const data = await board(env).board(BOARD_SIZE);
      return Response.json(data, { headers: { "Cache-Control": "no-store" } });
    }
    if (url.pathname === "/api/new" && req.method === "POST") {
      // ?unranked=1 keeps test bots (npm run sim) off the real leaderboard.
      const claim = url.searchParams.get("unranked") === "1" ? "https://room/claim?unranked=1" : "https://room/claim";
      for (let tries = 0; tries < 8; tries++) {
        let code = "";
        for (let i = 0; i < 4; i++) code += CODE_CHARS[Math.floor(Math.random() * CODE_CHARS.length)];
        const res = await roomStub(env, code).fetch(claim, { method: "POST" });
        if (res.ok) return Response.json({ code });
      }
      return Response.json({ error: "Could not create a room, try again." }, { status: 503 });
    }
    const m = url.pathname.match(/^\/ws\/([A-Za-z]{4})$/);
    if (m) {
      if (req.headers.get("Upgrade") !== "websocket") return new Response("Expected WebSocket", { status: 426 });
      return roomStub(env, m[1].toUpperCase()).fetch(req);
    }
    return new Response("Not found", { status: 404 });
  },
} satisfies ExportedHandler<Env>;

function roomStub(env: Env, code: string) {
  return env.ROOMS.get(env.ROOMS.idFromName(code));
}

function board(env: Env) {
  return env.LEADERBOARD.get(env.LEADERBOARD.idFromName("global"));
}

// Weekly class leaderboard: best WPM per nickname (case-insensitive) for
// the current week, Monday 12am Pacific to the next. Old weeks are kept, so
// we can show last week's champion.
export class Leaderboard extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.storage.sql.exec(`DROP TABLE IF EXISTS best`); // pre-weekly schema (never deployed)
    // One-time cleanup: test bots posted these two rows while a deploy was
    // rolling out (2026-10-07). Bounded by time, so a real "Ana" later is safe.
    ctx.storage.sql.exec(`CREATE TABLE IF NOT EXISTS weekly (
      week TEXT NOT NULL, key TEXT NOT NULL, name TEXT NOT NULL,
      wpm INTEGER NOT NULL, acc REAL NOT NULL, at INTEGER NOT NULL,
      PRIMARY KEY (week, key))`);
    ctx.storage.sql.exec(
      `DELETE FROM weekly WHERE week = '2026-10-05' AND key IN ('ana', 'ben') AND at < 1791424200000`,
    );
  }

  submit(name: string, wpm: number, acc: number) {
    this.ctx.storage.sql.exec(
      `INSERT INTO weekly (week, key, name, wpm, acc, at) VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(week, key) DO UPDATE SET name = excluded.name, wpm = excluded.wpm, acc = excluded.acc, at = excluded.at
       WHERE excluded.wpm > weekly.wpm OR (excluded.wpm = weekly.wpm AND excluded.acc > weekly.acc)`,
      weekOf(Date.now()),
      name.toLowerCase(),
      name,
      wpm,
      acc,
      Date.now(),
    );
  }

  board(n: number): Board {
    const week = weekOf(Date.now());
    const rows = (w: string, limit: number) =>
      this.ctx.storage.sql
        .exec<LeaderRow & Record<string, SqlStorageValue>>(
          "SELECT name, wpm, acc, at FROM weekly WHERE week = ? ORDER BY wpm DESC, acc DESC, at ASC LIMIT ?",
          w,
          limit,
        )
        .toArray();
    return { week, rows: rows(week, n), lastWeek: rows(weekOf(Date.now() - 7 * 86_400_000), 1)[0] };
  }
}

// "YYYY-MM-DD" of the Monday starting the week, in Pacific time.
export function weekOf(ms: number): string {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/Los_Angeles",
    year: "numeric",
    month: "numeric",
    day: "numeric",
    weekday: "short",
  }).formatToParts(new Date(ms));
  const get = (t: string) => parts.find((p) => p.type === t)!.value;
  const dow = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"].indexOf(get("weekday"));
  const d = new Date(Date.UTC(+get("year"), +get("month") - 1, +get("day") - dow));
  return d.toISOString().slice(0, 10);
}

interface Player {
  id: string; // public
  pid: string; // secret, per browser tab, used to rejoin
  name: string;
  seq: number; // join order, for host hand-off
  ws: WebSocket | null;
  status: Status;
  pos: number;
  lastP: { t: number; i: number };
  place?: number;
  wpm?: number;
  acc?: number;
  ms?: number;
  flagged?: boolean;
  dropTimer?: number;
}

// One instance per room code. All state lives in memory: when everyone has
// left, the object is evicted and the room is gone, which is what we want.
export class Room extends DurableObject<Env> {
  claimed = false;
  ranked = true;
  players: Player[] = [];
  banned = new Set<string>();
  seq = 0;
  host = "";
  phase: Phase = "lobby";
  story!: Story;
  recent: string[] = [];
  raceId = 0;
  text = "";
  startAt = 0;
  endsAt?: number;
  endTimer?: number;
  lastActivity = Date.now();
  idleTimer?: number;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
  }

  async fetch(req: Request): Promise<Response> {
    const url = new URL(req.url);
    if (!this.claimed) {
      this.claimed = (await this.ctx.storage.get<number>(CLAIM_KEY)) !== undefined;
      this.ranked = !(await this.ctx.storage.get<boolean>(UNRANKED_KEY));
    }

    if (url.pathname === "/claim") {
      if (this.claimed) return new Response("taken", { status: 409 });
      this.claimed = true;
      await this.ctx.storage.put(CLAIM_KEY, Date.now());
      if (url.searchParams.get("unranked") === "1") {
        this.ranked = false;
        await this.ctx.storage.put(UNRANKED_KEY, true);
      }
      return new Response("ok");
    }

    const [client, server] = Object.values(new WebSocketPair());
    server.accept();
    if (!this.claimed) {
      this.sendTo(server, { t: "err", m: "Room not found. Check the code or start a new race.", fatal: true });
      server.close(4404, "not found");
      return new Response(null, { status: 101, webSocket: client });
    }
    this.startIdleWatch();
    let me: Player | null = null;
    server.addEventListener("message", (ev) => {
      let msg: C2S;
      try {
        msg = JSON.parse(String(ev.data));
      } catch {
        return;
      }
      if (msg.t === "ping") return this.sendTo(server, { t: "pong", c: msg.c, s: Date.now() });
      this.lastActivity = Date.now();
      if (msg.t === "hello") {
        me = this.join(server, msg);
        return;
      }
      if (me && me.ws === server) this.handle(me, msg);
    });
    const onGone = () => {
      if (me && me.ws === server) this.drop(me);
    };
    server.addEventListener("close", onGone);
    server.addEventListener("error", onGone);
    return new Response(null, { status: 101, webSocket: client });
  }

  // ---- membership ----

  join(ws: WebSocket, msg: Extract<C2S, { t: "hello" }>): Player | null {
    const name = String(msg.name ?? "").trim().slice(0, NAME_MAX);
    const pid = String(msg.pid ?? "").slice(0, 64);
    const fail = (m: string) => {
      this.sendTo(ws, { t: "err", m, fatal: true });
      ws.close(4000, "rejected");
      return null;
    };
    if (!name) return fail("Pick a nickname first.");
    if (!pid || this.banned.has(pid)) return fail("You were removed from this room.");

    let p = this.players.find((x) => x.pid === pid);
    if (p) {
      // Rejoin (refresh or dropped connection): keep progress.
      if (this.nameTaken(name, p)) return fail(`"${name}" is already taken in this room.`);
      stopTimer(p.dropTimer);
      p.dropTimer = undefined;
      if (p.ws && p.ws !== ws) safeClose(p.ws);
      p.ws = ws;
      p.name = name;
    } else {
      if (this.players.length >= MAX_PLAYERS) return fail("This room is full (10 players).");
      if (this.nameTaken(name)) return fail(`"${name}" is already taken in this room.`);
      p = {
        id: (++this.seq).toString(36),
        pid,
        name,
        seq: this.seq,
        ws,
        status: this.phase === "lobby" ? "idle" : "watching",
        pos: 0,
        lastP: { t: 0, i: 0 },
      };
      this.players.push(p);
    }
    if (!this.host) this.host = p.id;
    this.sendTo(ws, { t: "welcome", you: p.id });
    // State first, so a rejoining client knows it's still racing.
    this.broadcastState();
    if (this.phase === "race") {
      this.sendTo(ws, { t: "race", raceId: this.raceId, text: this.text, startAt: this.startAt, pos: p.pos });
    }
    return p;
  }

  nameTaken(name: string, except?: Player) {
    const n = name.toLowerCase();
    return this.players.some((x) => x !== except && x.name.toLowerCase() === n);
  }

  drop(p: Player) {
    p.ws = null;
    this.broadcastState();
    stopTimer(p.dropTimer);
    p.dropTimer = setTimeout(() => {
      p.dropTimer = undefined;
      if (p.ws) return;
      if (this.phase === "lobby") return this.remove(p);
      // Mid-race or on results: keep their row (DNF if unfinished) until
      // the next lobby, but pass the host role on.
      if (p.status === "racing") p.status = "dnf";
      this.handOffHost(p);
      this.maybeEndRace();
      this.broadcastState();
    }, GRACE_MS);
  }

  remove(p: Player) {
    stopTimer(p.dropTimer);
    this.players = this.players.filter((x) => x !== p);
    this.handOffHost(p);
    if (this.players.length === 0) return this.reset();
    if (this.phase === "race") this.maybeEndRace();
    this.broadcastState();
  }

  handOffHost(leaving: Player) {
    if (this.host !== leaving.id) return;
    const next = this.players.filter((x) => x !== leaving && x.ws).sort((a, b) => a.seq - b.seq)[0];
    this.host = next?.id ?? "";
  }

  reset() {
    stopTimer(this.endTimer);
    this.players = [];
    this.host = "";
    this.phase = "lobby";
  }

  startIdleWatch() {
    if (this.idleTimer) return;
    this.idleTimer = setInterval(() => {
      if (Date.now() - this.lastActivity < IDLE_MS) return;
      for (const p of this.players) {
        if (p.ws) {
          this.sendTo(p.ws, { t: "err", m: "Room closed after 30 minutes idle.", fatal: true });
          safeClose(p.ws);
        }
      }
      this.reset();
      this.claimed = false;
      void this.ctx.storage.delete([CLAIM_KEY, UNRANKED_KEY]);
      this.ranked = true;
      stopTimer(this.idleTimer);
      this.idleTimer = undefined;
    }, 60_000);
  }

  // ---- messages ----

  handle(me: Player, msg: C2S) {
    const isHost = me.id === this.host;
    switch (msg.t) {
      case "kick": {
        if (!isHost || msg.id === me.id) return;
        const p = this.players.find((x) => x.id === msg.id);
        if (!p) return;
        this.banned.add(p.pid);
        if (p.ws) {
          this.sendTo(p.ws, { t: "err", m: "The host removed you from this room.", fatal: true });
          safeClose(p.ws);
        }
        return this.remove(p);
      }
      case "start":
        if (isHost && this.phase === "lobby") this.startRace();
        return;
      case "again":
        if (isHost && this.phase === "results") this.backToLobby();
        return;
      case "p":
        return this.progress(me, msg.i);
      case "fin":
        return this.finish(me, msg);
    }
  }

  // ---- lobby ----

  // Any length, at random; avoid the last few stories this room played.
  pickStory() {
    const pool = STORIES.filter((s) => !this.recent.includes(s.id));
    this.story = pool[Math.floor(Math.random() * pool.length)];
    this.recent = [...this.recent, this.story.id].slice(-6);
  }

  startRace() {
    this.raceId++;
    this.phase = "race";
    this.pickStory();
    this.text = this.story.text;
    this.startAt = Date.now() + START_LEAD_MS;
    this.endsAt = undefined;
    for (const p of this.players) {
      p.status = p.ws ? "racing" : "dnf";
      p.pos = 0;
      p.lastP = { t: this.startAt, i: 0 };
      p.place = p.wpm = p.acc = p.ms = p.flagged = undefined;
    }
    for (const p of this.players) {
      if (p.ws) this.sendTo(p.ws, { t: "race", raceId: this.raceId, text: this.text, startAt: this.startAt, pos: 0 });
    }
    this.broadcastState();
    this.setEndTimer(this.startAt + RACE_CAP_MS);
  }

  // ---- race ----

  progress(me: Player, i: number) {
    if (this.phase !== "race" || me.status !== "racing" || !Number.isInteger(i)) return;
    const now = Date.now();
    if (now < this.startAt - 200 || i < 0 || i > this.text.length) return;
    // Light anti-cheat: a big jump at an impossible rate (> 480 WPM, i.e.
    // 0.04 chars/ms) means pasted or scripted input. Judged by rate, not by
    // gap alone, so a paste after a pause (or on a laggy network) still counts.
    const jump = i - me.lastP.i;
    if (jump > 25 && jump / Math.max(1, now - me.lastP.t) > 0.04) me.flagged = true;
    me.lastP = { t: now, i };
    me.pos = i;
    this.broadcast({ t: "p", id: me.id, i }, me);
  }

  finish(me: Player, msg: Extract<C2S, { t: "fin" }>) {
    if (this.phase !== "race" || me.status !== "racing" || me.pos < this.text.length) return;
    const serverMs = Date.now() - this.startAt;
    // Trust the client's clock-synced time if it's plausible (it excludes
    // the one-way network delay); otherwise use ours.
    const ms = Number.isFinite(msg.ms) && msg.ms <= serverMs + 100 && msg.ms >= serverMs - 2000 ? msg.ms : serverMs;
    const keys = Math.max(1, Number(msg.keys) || 0);
    const errs = Math.min(keys, Math.max(0, Number(msg.errs) || 0));
    me.ms = Math.round(ms);
    me.wpm = Math.round(wpmOf(this.text.length, ms));
    me.acc = Math.round(((keys - errs) / keys) * 1000) / 10;
    if (me.wpm > MAX_WPM) me.flagged = true;
    if (me.flagged) {
      me.status = "dnf";
    } else {
      me.status = "done";
      me.place = this.players.filter((p) => p.status === "done").length;
      if (this.ranked) board(this.env).submit(me.name, me.wpm, me.acc).catch(() => {});
    }
    if (me.place === 1) {
      this.endsAt = Date.now() + END_AFTER_WINNER_MS;
      this.setEndTimer(this.endsAt);
    }
    this.maybeEndRace();
    this.broadcastState();
  }

  setEndTimer(at: number) {
    stopTimer(this.endTimer);
    this.endTimer = setTimeout(() => this.endRace(), Math.max(0, at - Date.now()));
  }

  maybeEndRace() {
    if (this.phase === "race" && !this.players.some((p) => p.status === "racing")) this.endRace();
  }

  endRace() {
    if (this.phase !== "race") return;
    stopTimer(this.endTimer);
    for (const p of this.players) if (p.status === "racing") p.status = "dnf";
    this.phase = "results";
    this.endsAt = undefined;
    this.broadcastState();
  }

  backToLobby() {
    this.phase = "lobby";
    for (const p of [...this.players]) {
      if (!p.ws) {
        stopTimer(p.dropTimer);
        this.players = this.players.filter((x) => x !== p);
      }
    }
    for (const p of this.players) {
      p.status = "idle";
      p.pos = 0;
      p.place = p.wpm = p.acc = p.ms = p.flagged = undefined;
    }
    this.broadcastState();
  }

  // ---- output ----

  publicPlayers(): PublicPlayer[] {
    return this.players.map((p) => {
      return {
        id: p.id,
        name: p.name,
        conn: !!p.ws,
        status: p.status,
        pos: p.pos,
        place: p.place,
        wpm: p.wpm,
        acc: p.acc,
        ms: p.ms,
        flagged: p.flagged || undefined,
      };
    });
  }

  broadcastState() {
    const players = this.publicPlayers();
    for (const p of this.players) {
      if (!p.ws) continue;
      this.sendTo(p.ws, {
        t: "state",
        phase: this.phase,
        host: this.host,
        players,
        raceId: this.raceId,
        endsAt: this.endsAt,
      });
    }
  }

  broadcast(msg: S2C, except?: Player) {
    const s = JSON.stringify(msg);
    for (const p of this.players) if (p !== except && p.ws) trySend(p.ws, s);
  }

  sendTo(ws: WebSocket, msg: S2C) {
    trySend(ws, JSON.stringify(msg));
  }
}

function trySend(ws: WebSocket, s: string) {
  try {
    ws.send(s);
  } catch {
    /* socket already closing */
  }
}

function safeClose(ws: WebSocket) {
  try {
    ws.close(4001, "replaced");
  } catch {
    /* already closed */
  }
}

function stopTimer(t: number | undefined) {
  if (t !== undefined) clearTimeout(t);
}
