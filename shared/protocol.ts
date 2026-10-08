// Wire protocol between browser and room server. Kept tiny: progress
// updates are the hot path and stay under ~30 bytes.

export type Len = "short" | "medium" | "long";
export type Phase = "lobby" | "race" | "results";
export type Status = "idle" | "racing" | "done" | "dnf" | "watching";

export const MAX_PLAYERS = 10;
export const NAME_MAX = 16;
export const COUNTDOWN_MS = 3000;
export const START_LEAD_MS = 3400; // countdown + delivery slack
export const GRACE_MS = 10_000; // rejoin window
export const END_AFTER_WINNER_MS = 60_000;
export const MAX_WPM = 250;

export interface PublicPlayer {
  id: string;
  name: string;
  conn: boolean;
  status: Status;
  pos: number;
  place?: number;
  wpm?: number;
  acc?: number;
  ms?: number;
  flagged?: boolean;
}

// client -> server
export type C2S =
  | { t: "hello"; name: string; pid: string }
  | { t: "ping"; c: number }
  | { t: "start" }
  | { t: "p"; i: number }
  | { t: "fin"; ms: number; keys: number; errs: number }
  | { t: "kick"; id: string }
  | { t: "again" };

// server -> client
export type S2C =
  | { t: "welcome"; you: string }
  | { t: "pong"; c: number; s: number }
  | {
      t: "state";
      phase: Phase;
      host: string;
      players: PublicPlayer[];
      raceId: number;
      endsAt?: number; // server time the race force-ends (after a winner)
    }
  | { t: "race"; raceId: number; text: string; startAt: number; pos: number }
  | { t: "p"; id: string; i: number }
  | { t: "err"; m: string; fatal?: boolean };

export interface LeaderRow {
  name: string;
  wpm: number;
  acc: number;
  at: number; // when it was set (ms epoch)
}

export interface Board {
  week: string; // Monday (Pacific) the week started, YYYY-MM-DD
  rows: LeaderRow[];
  lastWeek?: LeaderRow; // last week's champion
}

export function wpmOf(chars: number, ms: number): number {
  return ms > 0 ? chars / 5 / (ms / 60000) : 0;
}
