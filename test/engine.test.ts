import { test } from "node:test";
import assert from "node:assert/strict";
import { accuracy, applyInput, newTyping, MAX_WRONG } from "../shared/engine.ts";

// Simulate a user typing key by key into the input, as the browser would.
function type(t: ReturnType<typeof newTyping>, keys: string) {
  for (const k of keys) applyInput(t, k === "\b" ? t.buf.slice(0, -1) : t.buf + k);
  return t;
}

test("correct typing advances and commits words", () => {
  const t = type(newTyping("hi there"), "hi ");
  assert.equal(t.pos, 3);
  assert.equal(t.ws, 3);
  assert.equal(t.buf, "");
  type(t, "there");
  assert.equal(t.done, true);
  assert.equal(accuracy(t), 1);
});

test("a wrong char blocks progress until fixed", () => {
  const t = type(newTyping("cat dog"), "cx");
  assert.equal(t.pos, 1);
  assert.equal(t.wrong, 1);
  type(t, "at"); // still blocked: wrong chars pile up, no progress
  assert.equal(t.pos, 1);
  assert.equal(t.wrong, 3);
  type(t, "\b\b\bat dog");
  assert.equal(t.done, true);
  assert.equal(t.errs, 3);
  assert.equal(t.keys, 10); // backspaces aren't keystrokes for accuracy
  assert.ok(Math.abs(accuracy(t) - 7 / 10) < 1e-9);
});

test("a space typed over a wrong word does not commit it", () => {
  const t = type(newTyping("ab cd"), "ax ");
  assert.equal(t.ws, 0);
  assert.equal(t.wrong, 2);
});

test("wrong run is capped", () => {
  const t = type(newTyping("abc"), "zzzzzzzzzzzzzzzzzzzz");
  assert.equal(t.wrong, MAX_WRONG);
  assert.equal(t.buf.length, MAX_WRONG);
});

test("curly apostrophes from phone keyboards count as straight", () => {
  const t = type(newTyping("it's"), "it’s");
  assert.equal(t.done, true);
  assert.equal(t.errs, 0);
});

test("autocorrect replacing the whole word is re-evaluated", () => {
  const t = newTyping("the cat");
  applyInput(t, "teh");
  assert.equal(t.pos, 1);
  applyInput(t, "the "); // keyboard rewrites the word
  assert.equal(t.pos, 4);
  assert.equal(t.buf, "");
});

test("rejoin mid-race starts from server position", () => {
  const t = newTyping("hello world", 6);
  type(t, "world");
  assert.equal(t.done, true);
});
