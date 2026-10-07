import { DurableObject } from "cloudflare:workers";
import stories from "../shared/stories.json";
import {
  END_AFTER_WINNER_MS,
  GRACE_MS,
  MAX_PLAYERS,
  MAX_WPM,
  NAME_MAX,
  START_LEAD_MS,
  WORD_RE,
  wpmOf,
  type C2S,
  type Len,
  type MyBlank,
  type Phase,
  type PublicPlayer,
  type S2C,
  type Status,
} from "../shared/protocol.ts";

interface Env {
  ROOMS: DurableObjectNamespace<Room>;
}

interface Story {
  id: string;
  len: Len;
  text: string;
  blanks: [string, string][];
}

const STORIES = stories as Story[];
const CODE_CHARS = "ABCDEFGHJKLMNPQRSTUVWXYZ"; // no I/O: easy to read aloud
const IDLE_MS = 30 * 60_000;
const RACE_CAP_MS = 5 * 60_000; // safety net if nobody ever finishes
const CLAIM_KEY = "claimedAt";

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    const url = new URL(req.url);
    if (url.pathname === "/api/new" && req.method === "POST") {
      for (let tries = 0; tries < 8; tries++) {
        let code = "";
        for (let i = 0; i < 4; i++) code += CODE_CHARS[Math.floor(Math.random() * CODE_CHARS.length)];
        const res = await roomStub(env, code).fetch("https://room/claim", { method: "POST" });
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

interface Player {
  id: string; // public
  pid: string; // secret, per browser tab, used to rejoin
  name: string;
  seq: number; // join order, for host hand-off and blank assignment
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
  players: Player[] = [];
  banned = new Set<string>();
  seq = 0;
  host = "";
  phase: Phase = "lobby";
  len: Len = "short";
  story!: Story;
  recent: string[] = [];
  words: ({ by: string; w: string } | undefined)[] = [];
  owner: (string | null)[] = [];
  raceId = 0;
  text = "";
  startAt = 0;
  endsAt?: number;
  endTimer?: number;
  lastActivity = Date.now();
  idleTimer?: number;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.pickStory();
  }

  async fetch(req: Request): Promise<Response> {
    const url = new URL(req.url);
    if (!this.claimed) this.claimed = (await this.ctx.storage.get<number>(CLAIM_KEY)) !== undefined;

    if (url.pathname === "/claim") {
      if (this.claimed) return new Response("taken", { status: 409 });
      this.claimed = true;
      await this.ctx.storage.put(CLAIM_KEY, Date.now());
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
      if (this.phase === "lobby") this.assignBlanks();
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
    if (this.phase === "lobby") this.assignBlanks();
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
    this.pickStory();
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
      void this.ctx.storage.delete(CLAIM_KEY);
      stopTimer(this.idleTimer);
      this.idleTimer = undefined;
    }, 60_000);
  }

  // ---- messages ----

  handle(me: Player, msg: C2S) {
    const isHost = me.id === this.host;
    switch (msg.t) {
      case "w": {
        if (this.phase !== "lobby" || this.owner[msg.j] !== me.id) return;
        const w = String(msg.w ?? "");
        if (!WORD_RE.test(w)) return this.sendTo(me.ws!, { t: "err", m: "Letters only, 1 to 15 characters." });
        this.words[msg.j] = { by: me.id, w: w.toLowerCase() };
        return this.broadcastState();
      }
      case "len": {
        if (!isHost || this.phase !== "lobby" || !["short", "medium", "long"].includes(msg.v)) return;
        if (msg.v === this.len) return;
        this.len = msg.v;
        this.pickStory();
        this.assignBlanks();
        return this.broadcastState();
      }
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

  pickStory() {
    const pool = STORIES.filter((s) => s.len === this.len && !this.recent.includes(s.id));
    this.story = pool[Math.floor(Math.random() * pool.length)];
    this.recent = [...this.recent, this.story.id].slice(-4);
    this.words = [];
    this.owner = [];
  }

  // Each player fills one or two blanks. Blanks someone already filled stay
  // theirs; the rest go round-robin to whoever has the fewest, in join order.
  assignBlanks() {
    const present = new Set(this.players.map((p) => p.id));
    const count = new Map(this.players.map((p) => [p.id, 0]));
    const B = this.story.blanks.length;
    this.owner = new Array(B).fill(null);
    for (let j = 0; j < B; j++) {
      const w = this.words[j];
      if (w && present.has(w.by)) {
        this.owner[j] = w.by;
        count.set(w.by, count.get(w.by)! + 1);
      } else this.words[j] = undefined;
    }
    const order = [...this.players].sort((a, b) => a.seq - b.seq);
    for (let j = 0; j < B; j++) {
      if (this.owner[j]) continue;
      let best: Player | undefined;
      for (const p of order) {
        const c = count.get(p.id)!;
        if (c < 2 && (!best || c < count.get(best.id)!)) best = p;
      }
      if (!best) break;
      this.owner[j] = best.id;
      count.set(best.id, count.get(best.id)! + 1);
    }
  }

  buildText() {
    return this.story.text.replace(/\{(\d)\}/g, (_, j) => this.words[+j]?.w ?? this.story.blanks[+j][1]);
  }

  startRace() {
    this.raceId++;
    this.phase = "race";
    this.text = this.buildText();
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
    // Light anti-cheat: progress updates arrive ~10x/s, so a big jump in a
    // short gap means pasted or scripted input.
    if (i - me.lastP.i > 25 && now - me.lastP.t < 150) me.flagged = true;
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
    this.pickStory();
    this.assignBlanks();
    this.broadcastState();
  }

  // ---- output ----

  publicPlayers(): PublicPlayer[] {
    return this.players.map((p) => {
      const mine = this.owner.flatMap((o, j) => (o === p.id ? [j] : []));
      return {
        id: p.id,
        name: p.name,
        conn: !!p.ws,
        status: p.status,
        ready: mine.every((j) => this.words[j]),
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
      const blanks: MyBlank[] =
        this.phase === "lobby"
          ? this.owner.flatMap((o, j) =>
              o === p.id ? [{ j, hint: this.story.blanks[j][0], word: this.words[j]?.w }] : [],
            )
          : [];
      this.sendTo(p.ws, {
        t: "state",
        phase: this.phase,
        host: this.host,
        len: this.len,
        players,
        blanks,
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
