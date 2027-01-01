// Live Walt: the conversation logic for the spam-waster when it runs as a real
// back-and-forth call. Twilio turns the caller's speech into text and sends it
// here; whatever text we send back, Twilio speaks in a natural voice.
//
// This file has no Cloudflare or network code, so it can be tested on its own.

import { GOODBYE, STALLS } from "./spam";

export type Turn = { role: "user" | "assistant"; content: string };
export type EndReason = "cap" | "silence" | "hangup" | "voicemail";

export interface WaltDeps {
  // Writes Walt's next line. Calls onToken with each piece of text as it arrives.
  reply(history: Turn[], onToken: (text: string) => void, signal: AbortSignal): Promise<string>;
  now(): number;
  setTimer(fn: () => void, ms: number): unknown;
  clearTimer(handle: unknown): void;
}

export const GREETING = "Hello? Yeah, hi. Sorry, I was in the other room. Who's this now?";

export const NUDGES = [
  "Hello? Are you still there?",
  "I can't hear a thing. Is this thing on? Hello?",
  "Hello? Hmm. I think I lost them.",
];

const SILENCE_MS = 9_000; // how long Walt waits in silence before saying something
const MS_PER_CHAR = 65; // rough speaking speed, used to guess when a line has finished playing
const MAX_HISTORY = 30;

// Handles text in [brackets] before it is spoken. The two control tags, [hangup]
// and [voicemail], are noted and removed. Anything else in brackets is a voice
// direction such as [chuckles]: kept only when the voice can act on it, otherwise
// removed so it isn't read aloud. Works on text arriving in pieces.
export class TagFilter {
  action: "hangup" | "voicemail" | null = null;
  private held = "";

  constructor(private keepDirections = false) {}

  push(text: string): string {
    let out = "";
    for (const ch of text) {
      if (this.held) {
        this.held += ch;
        if (ch === "]") {
          const tag = this.held.slice(1, -1).trim().toLowerCase();
          if (tag === "hangup" || tag === "voicemail") this.action = tag;
          else if (this.keepDirections && tag.length <= 30) out += this.held;
          this.held = "";
        }
      } else if (ch === "[") {
        this.held = ch;
      } else {
        out += ch;
      }
    }
    return out;
  }
}

export class WaltConversation {
  history: Turn[] = [];
  ended: EndReason | null = null;

  private startedAt: number | null = null;
  private nudges = 0;
  private fallbacks = 0;
  private generating: AbortController | null = null;
  private partial = "";
  private capTimer: unknown;
  private silenceTimer: unknown;
  private endTimer: unknown;

  constructor(
    private send: (message: Record<string, unknown>) => void,
    private deps: WaltDeps,
    private opts: { maxSeconds: number; voiceDirections?: boolean },
  ) {}

  start(): void {
    this.startedAt = this.deps.now();
    this.capTimer = this.deps.setTimer(() => this.onCap(), this.opts.maxSeconds * 1000);
    this.armSilence(GREETING.length * MS_PER_CHAR + SILENCE_MS);
  }

  // The call ended or the connection dropped.
  stop(): void {
    this.generating?.abort();
    for (const t of [this.capTimer, this.silenceTimer, this.endTimer]) this.deps.clearTimer(t);
  }

  elapsedSeconds(): number {
    return this.startedAt === null ? 0 : Math.max(0, Math.round((this.deps.now() - this.startedAt) / 1000));
  }

  // A message from Twilio.
  async onMessage(raw: string): Promise<void> {
    let msg: { type?: string; voicePrompt?: string; last?: boolean; utteranceUntilInterrupt?: string; description?: string };
    try {
      msg = JSON.parse(raw);
    } catch {
      return;
    }
    if (msg.type === "prompt" && msg.last !== false) return this.onPrompt(msg.voicePrompt ?? "");
    if (msg.type === "interrupt") return this.onInterrupt(msg.utteranceUntilInterrupt ?? "");
    if (msg.type === "error") console.warn("relay error:", msg.description);
  }

  private async onPrompt(text: string): Promise<void> {
    if (this.ended || !text.trim()) return;
    this.cancelGeneration();
    this.nudges = 0;
    this.history.push({ role: "user", content: text.trim() });
    await this.respond();
  }

  // The caller talked over Walt: remember only what he actually got to say.
  private onInterrupt(spoken: string): void {
    this.cancelGeneration();
    const last = this.history[this.history.length - 1];
    if (last?.role === "assistant") last.content = spoken.trim() || "(cut off)";
  }

  private cancelGeneration(): void {
    if (!this.generating) return;
    this.generating.abort();
    this.generating = null;
    if (this.partial.trim()) this.history.push({ role: "assistant", content: this.partial.trim() });
    this.partial = "";
  }

  private async respond(): Promise<void> {
    const control = new AbortController();
    this.generating = control;
    this.partial = "";
    this.deps.clearTimer(this.silenceTimer);

    const filter = new TagFilter(this.opts.voiceDirections);
    // Twilio needs the final piece marked "last", so each piece is sent one step behind.
    let pending = "";
    const speak = (text: string) => {
      if (!text || control.signal.aborted) return;
      if (pending) this.send({ type: "text", token: pending, last: false });
      pending = text;
      this.partial += text;
    };

    try {
      await this.deps.reply(this.history.slice(-MAX_HISTORY), (t) => speak(filter.push(t)), control.signal);
    } catch (err) {
      if (control.signal.aborted) return;
      console.warn("Walt's reply failed; using a scripted line", err);
    }
    if (control.signal.aborted) return;

    if (!this.partial.trim()) speak(STALLS[this.fallbacks++ % STALLS.length]); // never leave dead air
    this.send({ type: "text", token: pending, last: true });

    const spoken = this.partial.trim();
    this.history.push({ role: "assistant", content: spoken });
    this.generating = null;
    this.partial = "";

    const speakingMs = spoken.length * MS_PER_CHAR;
    if (filter.action) this.finish(filter.action, speakingMs + 1500);
    else this.armSilence(speakingMs + SILENCE_MS);
  }

  private armSilence(ms: number): void {
    this.deps.clearTimer(this.silenceTimer);
    this.silenceTimer = this.deps.setTimer(() => this.onSilence(), ms);
  }

  private onSilence(): void {
    if (this.ended || this.generating) return;
    const line = NUDGES[this.nudges];
    this.nudges++;
    this.send({ type: "text", token: line, last: true });
    this.history.push({ role: "assistant", content: line });
    // After the last nudge goes unanswered, stop paying for dead air.
    if (this.nudges >= NUDGES.length) this.finish("silence", line.length * MS_PER_CHAR + 1500);
    else this.armSilence(line.length * MS_PER_CHAR + SILENCE_MS);
  }

  private onCap(): void {
    if (this.ended) return;
    this.cancelGeneration();
    this.send({ type: "text", token: GOODBYE, last: true });
    this.finish("cap", GOODBYE.length * MS_PER_CHAR + 1500);
  }

  // Lets the last line finish playing, then tells Twilio to end the session.
  private finish(reason: EndReason, afterMs: number): void {
    if (this.ended) return;
    this.ended = reason;
    this.deps.clearTimer(this.silenceTimer);
    this.deps.clearTimer(this.capTimer);
    this.endTimer = this.deps.setTimer(
      () => this.send({ type: "end", handoffData: JSON.stringify({ action: reason }) }),
      afterMs,
    );
  }
}
