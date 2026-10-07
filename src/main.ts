import "./style.css";
import { accuracy, applyInput, newTyping, type Typing } from "../shared/engine.ts";
import {
  COUNTDOWN_MS,
  NAME_MAX,
  wpmOf,
  type C2S,
  type Len,
  type MyBlank,
  type PublicPlayer,
  type S2C,
} from "../shared/protocol.ts";

type State = Extract<S2C, { t: "state" }>;

// ---------- tiny DOM helper ----------

// Set as attributes: Safari's boolean `autocorrect` property would read "off" as on.
const ATTRS = new Set(["autocorrect", "list"]);
type Kid = Node | string | null | undefined | false;
function h<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  props: Record<string, unknown> = {},
  ...kids: Kid[]
): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (v === undefined || v === false) continue;
    if (k.startsWith("on")) el.addEventListener(k.slice(2), v as EventListener);
    else if (k === "class") el.className = String(v);
    else if (k in el && !ATTRS.has(k)) (el as unknown as Record<string, unknown>)[k] = v;
    else el.setAttribute(k, v === true ? "" : String(v));
  }
  for (const c of kids) if (c !== null && c !== undefined && c !== false) el.append(c);
  return el;
}
const byId = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T | null;

const app = byId("app")!;
const hcode = byId("hcode")!;
const banner = byId("banner")!;

// ---------- local prefs (best effort: storage can be blocked) ----------

function load(store: Storage, k: string): string {
  try {
    return store.getItem(k) ?? "";
  } catch {
    return "";
  }
}
function save(store: Storage, k: string, v: string) {
  try {
    store.setItem(k, v);
  } catch {
    /* private mode */
  }
}
// pid is per tab (sessionStorage) so a refresh rejoins as the same player,
// while two tabs in one browser are two players.
let pid = load(sessionStorage, "tr_pid");
if (!pid) {
  pid = Array.from(crypto.getRandomValues(new Uint8Array(12)), (b) => b.toString(16).padStart(2, "0")).join("");
  save(sessionStorage, "tr_pid", pid);
}
// The name is remembered across visits (localStorage), but a refreshed tab
// rejoins with the name it was using (sessionStorage).
let nick = load(sessionStorage, "tr_name") || load(localStorage, "tr_name");

// ---------- clock sync ----------

const localNow = () => performance.timeOrigin + performance.now();
let offset = 0; // serverTime - localTime
let pongs: { rtt: number; off: number }[] = [];
const serverNow = () => localNow() + offset;
function onPong(c: number, s: number) {
  const t1 = localNow();
  const rtt = t1 - c;
  pongs = [...pongs, { rtt, off: s + rtt / 2 - t1 }].slice(-12);
  // The lowest-RTT sample has the least queueing noise.
  offset = pongs.reduce((a, b) => (b.rtt < a.rtt ? b : a)).off;
}

// ---------- sound + tab title (players are in different rooms) ----------

let audio: AudioContext | null = null;
function unlockAudio() {
  try {
    audio ??= new AudioContext();
    if (audio.state === "suspended") void audio.resume();
  } catch {
    /* no audio */
  }
}
addEventListener("pointerdown", unlockAudio, { capture: true });
addEventListener("keydown", unlockAudio, { capture: true });
function beep(freq: number, ms: number) {
  if (!audio) return;
  const o = audio.createOscillator();
  const g = audio.createGain();
  o.frequency.value = freq;
  g.gain.setValueAtTime(0.08, audio.currentTime);
  g.gain.exponentialRampToValueAtTime(0.0001, audio.currentTime + ms / 1000);
  o.connect(g).connect(audio.destination);
  o.start();
  o.stop(audio.currentTime + ms / 1000);
}

const baseTitle = "TypeRace";
let flashTimer: ReturnType<typeof setInterval> | undefined;
function flashTitle(msg: string) {
  stopFlash();
  if (!document.hidden) return;
  let on = false;
  flashTimer = setInterval(() => {
    on = !on;
    document.title = on ? msg : baseTitle;
  }, 700);
  document.title = msg;
}
function stopFlash() {
  clearInterval(flashTimer);
  flashTimer = undefined;
  document.title = baseTitle;
}
document.addEventListener("visibilitychange", () => {
  if (!document.hidden) stopFlash();
});

// ---------- connection ----------

let ws: WebSocket | null = null;
let code = "";
let you = "";
let st: State | null = null;
let fatal = false;
let retries = 0;
let retryTimer: ReturnType<typeof setTimeout> | undefined;
let pingTimer: ReturnType<typeof setInterval> | undefined;

function send(m: C2S) {
  if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify(m));
}

function connect(roomCode: string) {
  code = roomCode;
  fatal = false;
  clearTimeout(retryTimer);
  const sock = new WebSocket(`${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/ws/${code}`);
  ws = sock;
  sock.onopen = () => {
    retries = 0;
    showBanner("");
    send({ t: "hello", name: nick, pid });
    for (let i = 0; i < 6; i++) setTimeout(() => send({ t: "ping", c: localNow() }), i * 120);
    clearInterval(pingTimer);
    pingTimer = setInterval(() => send({ t: "ping", c: localNow() }), 5000);
  };
  sock.onmessage = (ev) => {
    if (ws !== sock) return;
    onMessage(JSON.parse(ev.data) as S2C);
  };
  sock.onclose = () => {
    if (ws !== sock) return;
    clearInterval(pingTimer);
    ws = null;
    if (fatal || !code) return;
    // Rejoin within the server's 10 s grace window keeps race progress.
    if (retries++ < 12) {
      showBanner("Connection lost. Reconnecting…");
      retryTimer = setTimeout(() => connect(code), Math.min(250 * 2 ** retries, 3000));
    } else {
      showBanner("Couldn't reconnect. Check your connection and reload.");
    }
  };
}

function leaveRoom() {
  clearRaceTimers();
  code = "";
  you = "";
  st = null;
  race = null;
  clearTimeout(retryTimer);
  clearInterval(pingTimer);
  const s = ws;
  ws = null;
  s?.close();
}

function showBanner(msg: string) {
  banner.textContent = msg;
  banner.hidden = !msg;
}

function onMessage(m: S2C) {
  switch (m.t) {
    case "pong":
      return onPong(m.c, m.s);
    case "welcome":
      you = m.you;
      return;
    case "err":
      if (m.fatal) {
        fatal = true;
        const c = code;
        leaveRoom();
        save(sessionStorage, "tr_room", "");
        return showJoin(c, m.m);
      }
      return toast(m.m);
    case "state":
      return onState(m);
    case "race":
      return onRace(m);
    case "p":
      return onProgress(m.id, m.i);
  }
}

// ---------- routing ----------

const CODE_RE = /^[A-Z]{4}$/;
function route() {
  const c = decodeURIComponent(location.pathname.slice(1)).toUpperCase();
  if (CODE_RE.test(c)) {
    if (c === code && ws) return;
    leaveRoom();
    // Refreshed tab that was already in this room: rejoin straight away so
    // it lands inside the 10 s grace window and keeps race progress.
    if (nick && load(sessionStorage, "tr_room") === c) enterRoom(c);
    else showJoin(c);
  } else {
    leaveRoom();
    showHome();
  }
}
addEventListener("popstate", route);

let view: "home" | "join" | "lobby" | "race" | "results" = "home";
function mount(v: typeof view, ...nodes: Node[]) {
  view = v;
  app.replaceChildren(...nodes);
  app.dataset.view = v;
  hcode.replaceChildren(
    code && v !== "home" && v !== "join" ? h("span", {}, "Room ", h("b", {}, code)) : "",
  );
}

function nameInput(id: string) {
  return h("input", {
    id,
    class: "field",
    value: nick,
    maxLength: NAME_MAX,
    autocomplete: "nickname",
    spellcheck: false,
    placeholder: "e.g. Chae",
    required: true,
  });
}

function takeName(input: HTMLInputElement, err: HTMLElement): boolean {
  const v = input.value.trim().slice(0, NAME_MAX);
  if (!v) {
    err.textContent = "Pick a nickname (1 to 16 characters).";
    input.focus();
    return false;
  }
  nick = v;
  save(localStorage, "tr_name", v);
  save(sessionStorage, "tr_name", v);
  return true;
}

// ---------- home ----------

function showHome(msg = "") {
  const name = nameInput("name");
  const err = h("p", { class: "err", role: "alert" }, msg);
  const newBtn = h("button", { class: "btn primary big", type: "submit" }, "New race");
  const codeIn = h("input", {
    class: "field code-in",
    placeholder: "ABCD",
    maxLength: 4,
    autocomplete: "off",
    autocapitalize: "characters",
    spellcheck: false,
    "aria-label": "Room code",
    oninput: () => (codeIn.value = codeIn.value.toUpperCase().replace(/[^A-Z]/g, "")),
  });
  const createForm = h(
    "form",
    {
      class: "stack",
      onsubmit: async (e: Event) => {
        e.preventDefault();
        if (!takeName(name, err)) return;
        newBtn.disabled = true;
        try {
          const res = await fetch("/api/new", { method: "POST" });
          const j = (await res.json()) as { code?: string; error?: string };
          if (!j.code) throw new Error(j.error);
          history.pushState(null, "", `/${j.code}`);
          enterRoom(j.code);
        } catch (x) {
          err.textContent = (x as Error).message || "Couldn't create a room. Try again.";
          newBtn.disabled = false;
        }
      },
    },
    h("label", { class: "lbl", for: "name" }, "Your nickname"),
    name,
    newBtn,
  );
  const joinForm = h(
    "form",
    {
      class: "joinrow",
      onsubmit: (e: Event) => {
        e.preventDefault();
        if (!CODE_RE.test(codeIn.value)) {
          err.textContent = "Room codes are 4 letters.";
          return codeIn.focus();
        }
        if (!takeName(name, err)) return;
        history.pushState(null, "", `/${codeIn.value}`);
        enterRoom(codeIn.value);
      },
    },
    codeIn,
    h("button", { class: "btn", type: "submit" }, "Join"),
  );
  mount(
    "home",
    h(
      "section",
      { class: "card home" },
      h("h1", {}, "Race your friends."),
      h("p", { class: "muted" }, "Share a link, type the same story, first to finish wins. No sign-up."),
      createForm,
      h("div", { class: "or" }, h("span", {}, "or join with a code")),
      joinForm,
      err,
    ),
  );
  name.focus();
}

// ---------- join (opened a room link) ----------

function showJoin(roomCode: string, msg = "") {
  const name = nameInput("jname");
  const err = h("p", { class: "err", role: "alert" }, msg);
  mount(
    "join",
    h(
      "section",
      { class: "card home" },
      h("h1", {}, "Join room ", h("span", { class: "code-big" }, roomCode)),
      h(
        "form",
        {
          class: "stack",
          onsubmit: (e: Event) => {
            e.preventDefault();
            if (takeName(name, err)) enterRoom(roomCode);
          },
        },
        h("label", { class: "lbl", for: "jname" }, "Your nickname"),
        name,
        h("button", { class: "btn primary big", type: "submit" }, "Join race"),
      ),
      err,
      h("p", { class: "muted small" }, h("a", { href: "/", onclick: goHome }, "Start a new race instead")),
    ),
  );
  name.focus();
  name.select();
}

function goHome(e?: Event) {
  e?.preventDefault();
  leaveRoom();
  save(sessionStorage, "tr_room", "");
  history.pushState(null, "", "/");
  showHome();
}

function enterRoom(roomCode: string) {
  save(sessionStorage, "tr_room", roomCode);
  app.replaceChildren(h("p", { class: "muted center pad" }, "Joining…"));
  connect(roomCode);
}

// ---------- state dispatch ----------

const me = () => st?.players.find((p) => p.id === you);
const isHost = () => !!st && st.host === you;

function onState(s: State) {
  st = s;
  if (s.phase !== "race") clearRaceTimers();
  if (s.phase === "lobby") {
    race = null;
    if (view === "lobby") updateLobby();
    else renderLobby();
  } else if (s.phase === "race") {
    if (view === "race") updateRaceMeta();
  } else {
    if (view === "results") updateResults();
    else renderResults();
  }
}

// ---------- lobby ----------

let lobbyEls: {
  plist: HTMLElement;
  blanks: HTMLElement;
  lenBox: HTMLElement;
  startBox: HTMLElement;
  count: HTMLElement;
} | null = null;
let blankKey = "";

function renderLobby() {
  const link = `${location.origin}/${code}`;
  const copyBtn = h(
    "button",
    {
      class: "btn",
      onclick: async () => {
        try {
          await navigator.clipboard.writeText(link);
          copyBtn.textContent = "Copied!";
        } catch {
          linkEl.select();
          copyBtn.textContent = "Press ⌘C";
        }
        setTimeout(() => (copyBtn.textContent = "Copy link"), 1600);
      },
    },
    "Copy link",
  );
  const linkEl = h("input", { class: "field link", value: link, readOnly: true, "aria-label": "Room link" });
  lobbyEls = {
    plist: h("ul", { class: "plist" }),
    blanks: h("div", { class: "blanks" }),
    lenBox: h("div", { class: "lenbox" }),
    startBox: h("div", { class: "startbox" }),
    count: h("span", { class: "muted" }),
  };
  blankKey = "";
  mount(
    "lobby",
    h(
      "section",
      { class: "lobby" },
      h(
        "div",
        { class: "card share" },
        h("div", {}, h("div", { class: "lbl" }, "Room code"), h("div", { class: "code-big" }, code)),
        h("div", { class: "sharelink" }, linkEl, copyBtn),
      ),
      h(
        "div",
        { class: "cols" },
        h("div", { class: "card" }, h("h2", {}, "Players ", lobbyEls.count), lobbyEls.plist),
        h(
          "div",
          { class: "card" },
          h("h2", {}, "Your words"),
          h("p", { class: "muted small" }, "Fill in the blanks. Nobody sees the story until the race starts."),
          lobbyEls.blanks,
          h("h2", { class: "mt" }, "Passage length"),
          lobbyEls.lenBox,
          lobbyEls.startBox,
        ),
      ),
    ),
  );
  updateLobby();
}

function updateLobby() {
  if (!st || !lobbyEls) return;
  const host = isHost();
  const { plist, blanks, lenBox, startBox, count } = lobbyEls;
  count.textContent = `${st.players.length}/10`;
  plist.replaceChildren(
    ...st.players.map((p) =>
      h(
        "li",
        { class: p.id === you ? "you" : "" },
        h("span", { class: `dot ${p.conn ? "on" : ""}`, title: p.conn ? "Connected" : "Reconnecting" }),
        h("span", { class: "pname" }, p.name),
        p.id === st!.host && h("span", { class: "tag" }, "host"),
        p.id === you && h("span", { class: "tag ghost" }, "you"),
        h("span", { class: `ready ${p.ready ? "ok" : ""}` }, p.ready ? "ready" : "writing…"),
        host &&
          p.id !== you &&
          h(
            "button",
            {
              class: "x",
              title: `Remove ${p.name}`,
              "aria-label": `Remove ${p.name}`,
              onclick: () => send({ t: "kick", id: p.id }),
            },
            "×",
          ),
      ),
    ),
  );

  // Rebuild blank inputs only when the assignment changes, so typing in
  // them isn't interrupted by other players' updates.
  const key = st.blanks.map((b) => `${b.j}:${b.hint}`).join("|");
  if (key !== blankKey) {
    blankKey = key;
    blanks.replaceChildren(
      ...(st.blanks.length
        ? st.blanks.map((b) => blankField(b))
        : [h("p", { class: "muted small" }, "No blanks left for you this round. Enjoy the surprise.")]),
    );
  } else {
    for (const b of st.blanks) {
      const ok = blanks.querySelector<HTMLElement>(`[data-ok="${b.j}"]`);
      const inp = blanks.querySelector<HTMLInputElement>(`input[data-j="${b.j}"]`);
      if (ok && inp) ok.hidden = !b.word || b.word !== inp.value.toLowerCase();
    }
  }

  if (host) {
    const lens: Len[] = ["short", "medium", "long"];
    const words = { short: "~30 words", medium: "~60 words", long: "~100 words" };
    lenBox.replaceChildren(
      h(
        "div",
        { class: "seg", role: "radiogroup", "aria-label": "Passage length" },
        ...lens.map((l) =>
          h(
            "button",
            {
              role: "radio",
              "aria-checked": String(st!.len === l),
              class: st!.len === l ? "on" : "",
              onclick: () => send({ t: "len", v: l }),
            },
            h("b", {}, l[0].toUpperCase() + l.slice(1)),
            h("small", {}, words[l]),
          ),
        ),
      ),
    );
    const waiting = st.players.filter((p) => !p.ready).length;
    startBox.replaceChildren(
      h("button", { id: "start", class: "btn primary big", onclick: () => send({ t: "start" }) }, "Start race"),
      h(
        "p",
        { class: "muted small" },
        waiting ? `${waiting} still writing. Empty blanks get a default word. ` : "Everyone's ready. ",
        h("kbd", {}, "Enter"),
        " to start",
      ),
    );
  } else {
    lenBox.replaceChildren(h("p", { class: "muted" }, `${cap(st.len)} passage · the host picks`));
    startBox.replaceChildren(h("p", { class: "muted waiting" }, "Waiting for the host to start…"));
  }
}

function blankField(b: MyBlank) {
  const inp = h("input", {
    class: "field",
    value: b.word ?? "",
    maxLength: 15,
    autocomplete: "off",
    autocapitalize: "off",
    spellcheck: false,
    placeholder: b.hint,
    "data-j": String(b.j),
    "aria-label": b.hint,
  });
  const ok = h("span", { class: "okmark", "data-ok": String(b.j), hidden: !b.word, "aria-label": "saved" }, "✓");
  const commit = () => {
    const w = inp.value;
    if (w && /^[A-Za-z]{1,15}$/.test(w)) send({ t: "w", j: b.j, w });
  };
  inp.addEventListener("input", () => {
    inp.value = inp.value.replace(/[^A-Za-z]/g, "");
    ok.hidden = true;
  });
  inp.addEventListener("change", commit);
  inp.addEventListener("keydown", (e) => {
    if (e.key !== "Enter") return;
    e.preventDefault();
    commit();
    const all = [...document.querySelectorAll<HTMLInputElement>(".blanks input")];
    const next = all[all.indexOf(inp) + 1];
    (next ?? byId("start"))?.focus();
  });
  return h("label", { class: "blank" }, h("span", { class: "lbl" }, b.hint), h("span", { class: "inrow" }, inp, ok));
}

addEventListener("keydown", (e) => {
  if (e.key !== "Enter" || view !== "lobby" || !isHost()) return;
  const t = e.target as HTMLElement;
  if (t.closest("input, button, a, textarea")) return;
  e.preventDefault();
  send({ t: "start" });
});

// ---------- race ----------

interface Race {
  raceId: number;
  text: string;
  startAt: number; // server time
  typing: Typing;
  sentI: number;
  started: boolean;
  samples: Map<string, [number, number][]>; // id -> [ms since start, chars]
  lastBeep: number;
  finSent: boolean;
}
let race: Race | null = null;
let raceEls: {
  lanes: HTMLElement;
  passage: HTMLElement;
  ptext: HTMLElement;
  done: HTMLElement;
  bad: HTMLElement;
  cur: HTMLElement;
  rest: HTMLElement;
  input: HTMLInputElement;
  count: HTMLElement;
  wpm: HTMLElement;
  acc: HTMLElement;
  msg: HTMLElement;
} | null = null;
let shift = -1;

function onRace(m: Extract<S2C, { t: "race" }>) {
  if (race && race.raceId === m.raceId && race.text === m.text) {
    // Reconnected mid-race in the same tab: keep local typing state, but
    // trust the server if it's behind (e.g. updates lost while offline).
    if (m.pos < race.typing.pos) race.typing = newTyping(m.text, m.pos);
    race.sentI = m.pos;
  } else {
    race = {
      raceId: m.raceId,
      text: m.text,
      startAt: m.startAt,
      typing: newTyping(m.text, m.pos),
      sentI: m.pos,
      started: false,
      samples: new Map(),
      lastBeep: 4,
      finSent: false,
    };
    lastPos.clear();
    scheduleRace();
  }
  renderRace();
}

function renderRace() {
  if (!race) return;
  const input = h("input", {
    class: "ti",
    autocomplete: "off",
    autocapitalize: "off",
    autocorrect: "off",
    spellcheck: false,
    enterKeyHint: "next",
    "aria-label": "Type the passage here",
    disabled: true,
  });
  raceEls = {
    lanes: h("div", { class: "lanes", role: "list" }),
    passage: h("div", { class: "passage" }),
    ptext: h("div", { class: "ptext", "aria-hidden": "true" }),
    done: h("span", { class: "d" }),
    bad: h("span", { class: "e" }),
    cur: h("span", { class: "c" }),
    rest: h("span", { class: "r" }),
    input,
    count: h("div", { class: "count", "aria-live": "assertive" }),
    wpm: h("b", {}, "0"),
    acc: h("b", {}, "100"),
    msg: h("p", { class: "rmsg", "aria-live": "polite" }),
  };
  const e = raceEls;
  e.ptext.append(e.done, e.bad, e.cur, e.rest);
  e.passage.append(e.ptext, e.input, e.count);
  e.passage.addEventListener("pointerdown", () => setTimeout(() => e.input.focus()));
  input.addEventListener("input", onType);
  input.addEventListener("paste", (ev) => ev.preventDefault());
  input.addEventListener("drop", (ev) => ev.preventDefault());
  input.addEventListener("beforeinput", (ev) => {
    if (ev.inputType.startsWith("insertFromPaste") || ev.inputType === "insertFromDrop") ev.preventDefault();
  });
  input.addEventListener("keydown", (ev) => {
    if (ev.key === "Enter") ev.preventDefault();
  });
  shift = -1;
  mount(
    "race",
    h(
      "section",
      { class: "race" },
      e.lanes,
      e.passage,
      h(
        "div",
        { class: "stats" },
        h("div", { class: "stat" }, e.wpm, h("span", {}, "WPM")),
        h("div", { class: "stat" }, e.acc, h("span", {}, "% accuracy")),
      ),
      e.msg,
    ),
  );
  buildLanes();
  drawPassage();
  if (race.started) {
    e.count.textContent = "";
    syncInput();
    updateStats();
  } else {
    e.passage.classList.add("pre");
    if (!ticking) {
      ticking = true;
      requestAnimationFrame(countdownFrame);
    }
  }
  updateRaceMsg();
}

function racers(): PublicPlayer[] {
  return st?.players.filter((p) => p.status !== "watching" && p.status !== "idle") ?? [];
}

function buildLanes() {
  if (!raceEls) return;
  const list = racers();
  // You first, then everyone else in join order.
  list.sort((a, b) => (a.id === you ? -1 : b.id === you ? 1 : 0));
  raceEls.lanes.replaceChildren(
    ...list.map((p) =>
      h(
        "div",
        { class: `lane ${p.id === you ? "me" : ""}`, role: "listitem", "data-id": p.id },
        h("span", { class: "ln" }, p.name),
        h("div", { class: "track" }, h("div", { class: "fill" }), h("div", { class: "carw" }, h("span", { class: "car" }))),
        h("span", { class: "lw" }, ""),
      ),
    ),
  );
  for (const p of list) setLane(p.id, p.id === you && race ? race.typing.pos : p.pos);
  updateLaneLabels();
}

function setLane(id: string, i: number) {
  if (!race || !raceEls) return;
  const lane = raceEls.lanes.querySelector<HTMLElement>(`[data-id="${id}"]`);
  if (!lane) return;
  const f = Math.min(1, i / race.text.length);
  lane.style.setProperty("--p", String(f));
  lane.dataset.pct = `${Math.round(f * 100)}%`;
}

function updateLaneLabels() {
  if (!race || !raceEls || !st) return;
  const el = serverNow() - race.startAt;
  for (const p of racers()) {
    const lane = raceEls.lanes.querySelector<HTMLElement>(`[data-id="${p.id}"]`);
    if (!lane) continue;
    const lw = lane.querySelector<HTMLElement>(".lw")!;
    lane.classList.toggle("off", !p.conn && p.status === "racing");
    let label: string;
    if (p.status === "done") label = `${ordinal(p.place!)} · ${p.wpm}`;
    else if (p.status === "dnf") label = "DNF";
    else {
      const pos = p.id === you ? race.typing.pos : (lastPos.get(p.id) ?? p.pos);
      label = el > 1000 ? String(Math.round(wpmOf(pos, el))) : "0";
    }
    if (lw.textContent !== label) lw.textContent = label;
    lane.classList.toggle("fin", p.status === "done");
  }
}

const lastPos = new Map<string, number>();
function onProgress(id: string, i: number) {
  if (!race) return;
  lastPos.set(id, i);
  setLane(id, i);
  const s = race.samples.get(id) ?? [];
  s.push([serverNow() - race.startAt, i]);
  race.samples.set(id, s);
}

function updateRaceMeta() {
  if (!raceEls || !st) return;
  const ids = racers()
    .map((p) => p.id)
    .join();
  const have = [...raceEls.lanes.querySelectorAll<HTMLElement>(".lane")].map((l) => l.dataset.id).join();
  if (ids.split(",").sort().join() !== have.split(",").sort().join()) buildLanes();
  else updateLaneLabels();
  updateRaceMsg();
  syncInput();
}

function updateRaceMsg() {
  if (!raceEls || !race || !st) return;
  const p = me();
  let msg = "";
  if (!p || p.status === "watching") msg = "Race in progress. You'll be in the next one.";
  else if (p.status === "done") msg = `You finished ${ordinal(p.place!)}! ${p.wpm} WPM · ${p.acc}% accuracy`;
  else if (p.status === "dnf") msg = p.flagged ? "That run was flagged as too fast to be real." : "Did not finish.";
  if (st.endsAt) {
    const left = Math.max(0, Math.ceil((st.endsAt - serverNow()) / 1000));
    msg += `${msg ? " · " : ""}Race ends in ${left}s`;
  }
  if (raceEls.msg.textContent !== msg) raceEls.msg.textContent = msg;
}

function canType() {
  const p = me();
  return !!race && race.started && !race.typing.done && !!p && p.status === "racing";
}

function onType() {
  if (!race || !raceEls) return;
  const inp = raceEls.input;
  if (!canType()) {
    inp.value = "";
    return;
  }
  const t = applyInput(race.typing, inp.value);
  if (inp.value !== t.buf) inp.value = t.buf;
  drawPassage();
  setLane(you, t.pos);
  if (t.done) finishMine();
  else queueProgress();
}

function drawPassage() {
  if (!race || !raceEls) return;
  const { text, typing } = race;
  const e = raceEls;
  const a = typing.pos;
  const b = Math.min(text.length, a + typing.wrong);
  e.done.textContent = text.slice(0, a);
  e.bad.textContent = text.slice(a, b);
  e.cur.textContent = text.slice(b, b + 1);
  e.rest.textContent = text.slice(b + 1);
  keepLineInView();
}

// Scroll the passage so the line being typed is the 2nd visible line (the
// 1st on phones), keeping it above an on-screen keyboard.
function keepLineInView() {
  if (!raceEls) return;
  const { cur, bad, ptext } = raceEls;
  const anchor = cur.textContent ? cur : bad.textContent ? bad : null;
  if (!anchor) return;
  const lh = parseFloat(getComputedStyle(ptext).lineHeight) || 40;
  const keep = matchMedia("(max-width: 600px)").matches ? 0 : 1;
  const want = Math.max(0, Math.round(anchor.offsetTop / lh - keep) * lh);
  if (want !== shift) {
    shift = want;
    ptext.style.transform = `translateY(${-want}px)`;
  }
}
addEventListener("resize", () => {
  shift = -1;
  keepLineInView();
});

function finishMine() {
  if (!race || race.finSent) return;
  race.finSent = true;
  const ms = serverNow() - race.startAt;
  send({ t: "p", i: race.typing.pos });
  race.sentI = race.typing.pos;
  recordSample();
  send({ t: "fin", ms, keys: race.typing.keys, errs: race.typing.errs });
  raceEls?.input.blur();
}

// Timers, not requestAnimationFrame, drive the start, the beeps and the
// progress sends: rAF pauses in background tabs, and the beeps exist for
// exactly the players who are on another tab. rAF only animates the digits.
let raceTimers: ReturnType<typeof setTimeout>[] = [];
let statTimer: ReturnType<typeof setInterval> | undefined;
let sendTimer: ReturnType<typeof setTimeout> | undefined;
let lastSend = 0;
let ticking = false;

function clearRaceTimers() {
  raceTimers.forEach(clearTimeout);
  raceTimers = [];
  clearInterval(statTimer);
  clearTimeout(sendTimer);
  statTimer = sendTimer = undefined;
}

function scheduleRace() {
  clearRaceTimers();
  if (!race) return;
  const until = (serverT: number) => Math.max(0, serverT - serverNow());
  for (const n of [3, 2, 1]) {
    const at = race.startAt - n * 1000;
    if (at > serverNow()) {
      raceTimers.push(
        setTimeout(() => {
          beep(660, 120);
          flashTitle(`${n}… Race starting!`);
        }, until(at)),
      );
    }
  }
  raceTimers.push(setTimeout(startTyping, until(race.startAt)));
  statTimer = setInterval(() => {
    if (!race?.started) return;
    recordSample();
    updateStats();
    updateLaneLabels();
    updateRaceMsg();
  }, 1000);
}

function countdownFrame() {
  if (!race || !raceEls || view !== "race" || race.started) {
    ticking = false;
    return;
  }
  const left = race.startAt - serverNow();
  raceEls.count.textContent = left > COUNTDOWN_MS ? "Get ready" : String(Math.max(1, Math.ceil(left / 1000)));
  requestAnimationFrame(countdownFrame);
}

// Progress goes out at most every 100 ms, the first keystroke immediately.
function queueProgress() {
  if (sendTimer) return;
  sendTimer = setTimeout(flushProgress, Math.max(0, 100 - (localNow() - lastSend)));
}
function flushProgress() {
  sendTimer = undefined;
  if (!race || me()?.status !== "racing") return;
  lastSend = localNow();
  if (race.typing.pos !== race.sentI) {
    send({ t: "p", i: race.typing.pos });
    race.sentI = race.typing.pos;
  }
  recordSample();
}
function recordSample() {
  if (!race) return;
  const t = serverNow() - race.startAt;
  const s = race.samples.get(you) ?? [];
  const last = s[s.length - 1];
  if (!last || last[1] !== race.typing.pos || t - last[0] >= 1000) s.push([t, race.typing.pos]);
  race.samples.set(you, s);
}

function startTyping() {
  if (!race || !raceEls) return;
  const late = serverNow() - race.startAt > 1000; // rejoined mid-race
  race.started = true;
  raceEls.passage.classList.remove("pre");
  raceEls.count.textContent = "";
  if (!late) {
    beep(990, 260);
    if (document.hidden) flashTitle("GO! · TypeRace");
    else stopFlash();
  }
  syncInput();
  updateRaceMsg();
}

function syncInput() {
  if (!raceEls) return;
  const ok = canType();
  const inp = raceEls.input;
  if (inp.disabled !== ok) return;
  inp.disabled = !ok;
  if (ok) inp.focus();
}

// Live WPM: rolling 5-second window so it doesn't jump around.
function updateStats() {
  if (!race || !raceEls) return;
  const t = race.typing;
  const s = race.samples.get(you) ?? [];
  const now = serverNow() - race.startAt;
  let wpm = 0;
  if (t.done && me()?.wpm) wpm = me()!.wpm!;
  else if (now > 500) {
    const from = Math.max(0, now - 5000);
    let base: [number, number] = [0, 0];
    for (const x of s) if (x[0] <= from) base = x;
    wpm = wpmOf(t.pos - base[1], now - base[0]);
  }
  raceEls.wpm.textContent = String(Math.round(wpm));
  const done = t.done ? me()?.acc : undefined;
  raceEls.acc.textContent = done !== undefined ? String(done) : String(Math.round(accuracy(t) * 100));
}

// Keep focus on the passage mid-race (e.g. after clicking elsewhere).
addEventListener("keydown", (e) => {
  if (view !== "race" || !raceEls || !canType()) return;
  if (document.activeElement !== raceEls.input && e.key.length === 1 && !e.metaKey && !e.ctrlKey) {
    raceEls.input.focus();
  }
});

// ---------- results ----------

function renderResults() {
  mount("results", h("section", { class: "results" }));
  stopFlash();
  updateResults();
  // Tab lands on "Race again" first; Enter fires it.
}

function updateResults() {
  if (!st) return;
  const sec = app.querySelector(".results")!;
  const rows = st.players
    .filter((p) => p.status === "done" || p.status === "dnf")
    .sort((a, b) => (a.place ?? 99) - (b.place ?? 99) || b.pos - a.pos);
  const len = Math.max(1, race?.text.length ?? 0);
  const table = h(
    "table",
    { class: "rtable" },
    h("thead", {}, h("tr", {}, h("th", {}, "#"), h("th", {}, "Name"), h("th", {}, "WPM"), h("th", {}, "Accuracy"), h("th", {}, "Time"))),
    h(
      "tbody",
      {},
      ...rows.map((p) =>
        h(
          "tr",
          { class: p.id === you ? "you" : "" },
          h("td", {}, p.place ? ordinal(p.place) : "–"),
          h("td", {}, p.name),
          h("td", { class: "num" }, p.status === "done" ? String(p.wpm) : "DNF"),
          h("td", { class: "num" }, p.acc !== undefined ? `${p.acc}%` : "–"),
          h(
            "td",
            { class: "num" },
            p.ms ? `${(p.ms / 1000).toFixed(1)}s` : p.flagged ? "flagged" : `${Math.round((p.pos / len) * 100)}%`,
          ),
        ),
      ),
    ),
  );
  const again = isHost()
    ? h("button", { class: "btn primary big", onclick: () => send({ t: "again" }) }, "Race again")
    : h("p", { class: "muted waiting" }, "Waiting for the host to start the next race…");
  sec.replaceChildren(
    h("div", { class: "card" }, h("h1", {}, "Results"), table, chart(rows), h("div", { class: "again" }, again)),
  );
}

// WPM over the race for each player (average so far, from progress samples).
function chart(rows: PublicPlayer[]) {
  if (!race) return null;
  const W = 600,
    H = 160,
    P = 28;
  const series = rows
    .map((p) => {
      const s = (race!.samples.get(p.id) ?? []).filter(([t]) => t >= 2000 && (!p.ms || t < p.ms));
      const pts = s.map(([t, i]) => [t, wpmOf(i, t)] as [number, number]);
      if (p.ms && p.wpm) pts.push([p.ms, p.wpm]); // end exactly on their final result
      return { p, pts };
    })
    .filter((x) => x.pts.length > 1);
  if (!series.length) return null;
  const maxT = Math.max(...series.flatMap((x) => x.pts.map((q) => q[0])));
  const top = Math.max(40, ...series.flatMap((x) => x.pts.map((q) => q[1])));
  const step = top > 120 ? 50 : 20;
  const maxW = Math.ceil(top / step) * step;
  const sx = (t: number) => P + ((t - 2000) / Math.max(1, maxT - 2000)) * (W - P - 8);
  const sy = (w: number) => H - 20 - (w / maxW) * (H - 32);
  const ns = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(ns, "svg");
  svg.setAttribute("viewBox", `0 0 ${W} ${H}`);
  svg.setAttribute("class", "chart");
  svg.setAttribute("role", "img");
  svg.setAttribute("aria-label", "WPM over the race for each player");
  const add = (tag: string, attrs: Record<string, string | number>, text?: string) => {
    const el = document.createElementNS(ns, tag);
    for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, String(v));
    if (text) el.textContent = text;
    svg.append(el);
    return el;
  };
  for (let w = 0; w <= maxW; w += step) {
    add("line", { x1: P, x2: W - 8, y1: sy(w), y2: sy(w), class: "grid" });
    add("text", { x: P - 6, y: sy(w) + 4, class: "axis", "text-anchor": "end" }, String(w));
  }
  add("text", { x: W - 8, y: H - 4, class: "axis", "text-anchor": "end" }, `${Math.round(maxT / 1000)}s`);
  for (const { p, pts } of series.sort((a) => (a.p.id === you ? 1 : -1))) {
    add("polyline", {
      points: pts.map(([t, w]) => `${sx(t).toFixed(1)},${sy(w).toFixed(1)}`).join(" "),
      class: p.id === you ? "ln me" : "ln",
    });
    const [lt, lw] = pts[pts.length - 1];
    add("text", { x: Math.min(sx(lt), W - 60), y: Math.max(12, sy(lw) - 6), class: p.id === you ? "lbl me" : "lbl" }, p.name);
  }
  return h("div", { class: "chartwrap" }, svg as unknown as Node);
}

// ---------- misc ----------

function ordinal(n: number) {
  const s = ["th", "st", "nd", "rd"];
  const v = n % 100;
  return n + (s[(v - 20) % 10] || s[v] || s[0]);
}
const cap = (s: string) => s[0].toUpperCase() + s.slice(1);

let toastTimer: ReturnType<typeof setTimeout> | undefined;
function toast(msg: string) {
  showBanner(msg);
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => showBanner(""), 3000);
}

route();
