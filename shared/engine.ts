// Local typing engine. The hidden <input> holds only the current word; its
// value is the single source of truth, which keeps phone keyboards (IME,
// autocorrect, composition) and desktop keyboards on the same code path.

export const MAX_WRONG = 10;

export interface Typing {
  text: string;
  ws: number; // index where the current word starts
  pos: number; // correct characters typed
  wrong: number; // wrong characters after pos (block progress until fixed)
  keys: number; // characters inserted
  errs: number; // wrong characters inserted
  buf: string; // current input value
  done: boolean;
}

export function newTyping(text: string, pos = 0): Typing {
  return { text, ws: pos, pos, wrong: 0, keys: 0, errs: 0, buf: "", done: pos >= text.length };
}

// Phone keyboards swap in curly quotes and non-breaking spaces.
export function normalize(v: string): string {
  return v.replace(/[‘’ʼ]/g, "'").replace(/[“”]/g, '"').replace(/ /g, " ");
}

// Apply a new input value. Mutates and returns t; caller writes t.buf back
// into the input (it may be trimmed, or cleared after a finished word).
export function applyInput(t: Typing, raw: string): Typing {
  if (t.done) return t;
  let v = normalize(raw);
  const { text, ws } = t;
  let k = 0;
  while (k < v.length && ws + k < text.length && v[k] === text[ws + k]) k++;
  let wrong = v.length - k;
  if (wrong > MAX_WRONG) {
    v = v.slice(0, k + MAX_WRONG);
    wrong = MAX_WRONG;
  }
  const added = v.length - t.buf.length;
  if (added > 0) {
    t.keys += added;
    t.errs += Math.max(0, Math.min(added, wrong - t.wrong));
  }
  t.pos = ws + k;
  t.wrong = wrong;
  t.buf = v;
  if (wrong === 0) {
    if (t.pos >= text.length) {
      t.done = true;
    } else if (k > 0 && text[t.pos - 1] === " ") {
      t.ws = t.pos; // word committed; can't backspace into it
      t.buf = "";
    }
  }
  return t;
}

export function accuracy(t: Pick<Typing, "keys" | "errs">): number {
  return t.keys ? (t.keys - t.errs) / t.keys : 1;
}
