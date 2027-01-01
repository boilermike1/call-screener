import { describe, expect, it } from "vitest";
import { GOODBYE, STALLS } from "../src/spam";
import { NUDGES, TagFilter, WaltConversation, type Turn, type WaltDeps } from "../src/walt";
import { waltSystemPrompt } from "../src/walt-llm";

type Sent = { type: string; token?: string; last?: boolean; handoffData?: string };

// A fake clock with timers that fire when the test advances time.
function harness(replies: (string[] | Error)[], maxSeconds = 600) {
  let now = 0;
  let nextId = 1;
  const timers = new Map<number, { at: number; fn: () => void }>();
  const sent: Sent[] = [];
  const seen: Turn[][] = [];

  const deps: WaltDeps = {
    reply: async (history, onToken, signal) => {
      seen.push(history.map((t) => ({ ...t })));
      const next = replies.shift() ?? ["Go on."];
      if (next instanceof Error) throw next;
      for (const piece of next) {
        await Promise.resolve();
        if (signal.aborted) throw new Error("aborted");
        onToken(piece);
      }
      return next.join("");
    },
    now: () => now,
    setTimer: (fn, ms) => {
      const id = nextId++;
      timers.set(id, { at: now + ms, fn });
      return id;
    },
    clearTimer: (handle) => void timers.delete(handle as number),
  };

  const walt = new WaltConversation((m) => void sent.push(m as Sent), deps, { maxSeconds });
  const advance = (ms: number) => {
    const target = now + ms;
    for (;;) {
      const due = [...timers.entries()].filter(([, t]) => t.at <= target).sort((a, b) => a[1].at - b[1].at)[0];
      if (!due) break;
      timers.delete(due[0]);
      now = due[1].at;
      due[1].fn();
    }
    now = target;
  };
  const say = (text: string) => walt.onMessage(JSON.stringify({ type: "prompt", voicePrompt: text, last: true }));
  const spoken = () => sent.filter((m) => m.type === "text").map((m) => m.token).join("");
  return { walt, sent, seen, advance, say, spoken };
}

describe("tag filter", () => {
  it("strips control tags, even when split across pieces", () => {
    const f = new TagFilter();
    expect(f.push("Bye now. [han") + f.push("gup]")).toBe("Bye now. ");
    expect(f.action).toBe("hangup");
  });

  it("drops stage directions without treating them as control tags", () => {
    const f = new TagFilter();
    expect(f.push("Well [chuckles] that's something.")).toBe("Well  that's something.");
    expect(f.action).toBeNull();
  });
});

describe("voice directions", () => {
  it("keeps directions for voices that can act on them, but never the control tags", () => {
    const f = new TagFilter(true);
    expect(f.push("Well [chuckles] that's something. [hangup]")).toBe("Well [chuckles] that's something. ");
    expect(f.action).toBe("hangup");
  });
});

describe("Walt's instructions", () => {
  it("answers as the phone owner's first name and keeps the safety rules", () => {
    const p = waltSystemPrompt("car warranty", "Alex", true);
    expect(p).toContain("you're Alex, first name only");
    expect(p).not.toContain("Walt");
    expect(p).toContain("Never claim to be a human being");
    expect(p).toContain("[chuckles]");
    expect(waltSystemPrompt("", "Alex", false)).not.toContain("[chuckles]");
  });
});

describe("live Walt", () => {
  it("answers the caller and marks the last piece", async () => {
    const h = harness([["Oh, a warranty, ", "you say? ", "For which car?"]]);
    h.walt.start();
    await h.say("Hi, I'm calling about your car's extended warranty.");
    expect(h.spoken()).toBe("Oh, a warranty, you say? For which car?");
    expect(h.sent.at(-1)).toMatchObject({ type: "text", last: true });
    expect(h.sent.slice(0, -1).every((m) => m.last === false)).toBe(true);
    expect(h.walt.history).toEqual([
      { role: "user", content: "Hi, I'm calling about your car's extended warranty." },
      { role: "assistant", content: "Oh, a warranty, you say? For which car?" },
    ]);
  });

  it("uses a scripted line when Claude fails, so there is no dead air", async () => {
    const h = harness([new Error("API down")]);
    h.walt.start();
    await h.say("Hello sir.");
    expect(h.spoken()).toBe(STALLS[0]);
    expect(h.sent.at(-1)?.last).toBe(true);
  });

  it("remembers only what was heard when the caller interrupts", async () => {
    const h = harness([["Let me tell you about my neighbor Dale and his boat."]]);
    h.walt.start();
    await h.say("Sir, I need your card number.");
    await h.walt.onMessage(JSON.stringify({ type: "interrupt", utteranceUntilInterrupt: "Let me tell you about", durationUntilInterruptMs: 900 }));
    expect(h.walt.history.at(-1)).toEqual({ role: "assistant", content: "Let me tell you about" });
  });

  it("ends the call after the reply when Walt says [hangup]", async () => {
    const h = harness([["Okay, you take care now. [hangup]"]]);
    h.walt.start();
    await h.say("I have to go, goodbye.");
    expect(h.spoken()).toBe("Okay, you take care now. ");
    expect(h.walt.ended).toBe("hangup");
    expect(h.sent.some((m) => m.type === "end")).toBe(false);
    h.advance(10_000);
    expect(h.sent.at(-1)).toEqual({ type: "end", handoffData: JSON.stringify({ action: "hangup" }) });
  });

  it("hands a real caller to voicemail", async () => {
    const h = harness([["Oh! Sorry about that. Let me put you through to voicemail. [voicemail]"]]);
    h.walt.start();
    await h.say("This is Dr. Patel's office confirming Thursday's appointment.");
    h.advance(10_000);
    expect(h.sent.at(-1)).toEqual({ type: "end", handoffData: JSON.stringify({ action: "voicemail" }) });
  });

  it("nudges a silent caller, then gives up", () => {
    const h = harness([]);
    h.walt.start();
    h.advance(60_000);
    const texts = h.sent.filter((m) => m.type === "text").map((m) => m.token);
    expect(texts).toEqual(NUDGES);
    expect(h.sent.at(-1)?.type).toBe("end");
    expect(h.walt.ended).toBe("silence");
  });

  it("says goodbye and ends at the time cap", async () => {
    const h = harness([["Go on."], ["Mm hm."]], 30);
    h.walt.start();
    await h.say("Hello.");
    h.advance(31_000);
    expect(h.spoken()).toContain(GOODBYE);
    h.advance(10_000);
    expect(h.sent.at(-1)).toEqual({ type: "end", handoffData: JSON.stringify({ action: "cap" }) });
    await h.say("Wait, are you there?");
    expect(h.seen.length).toBe(1); // no more replies after the end
  });

  it("reports how long the call lasted", () => {
    const h = harness([]);
    h.walt.start();
    h.advance(12_400);
    expect(h.walt.elapsedSeconds()).toBe(12);
  });
});
