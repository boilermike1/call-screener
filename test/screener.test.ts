import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import { handle, type Deps } from "../src/app";
import { GOODBYE, OPENERS, STALLS, spamLine } from "../src/spam";
import { expectedSignature, normalizeNumber, relayToken, validSignature } from "../src/twilio";
import { esc } from "../src/twiml";
import type { CallRecord, Env, Verdict } from "../src/types";

const CALL = "CA" + "a".repeat(32);
const REC = "RE" + "b".repeat(32);
const NOW = Date.UTC(2027, 0, 15, 18, 0, 0);

function fakeKv(initial: Record<string, string> = {}) {
  const store = new Map(Object.entries(initial));
  return {
    store,
    get: async (key: string) => store.get(key) ?? null,
    put: async (key: string, value: string) => void store.set(key, value),
  };
}

function setup(opts: { env?: Partial<Env>; kv?: Record<string, string>; verdict?: Verdict | Error; transcript?: string } = {}) {
  const kv = fakeKv(opts.kv);
  const env = {
    CALLS: kv as unknown as KVNamespace,
    AI: { run: async () => ({}) },
    OWNER_NAME: "Alex",
    TWILIO_NUMBER: "+13125550150",
    SPAM_WASTER: "on",
    SPAM_MAX_SECONDS: "600",
    SPAM_MONTHLY_MINUTES: "450",
    TWILIO_ACCOUNT_SID: "AC" + "c".repeat(32),
    TWILIO_AUTH_TOKEN: "secret-token",
    OWNER_CELL: "+13125550100",
    ANTHROPIC_API_KEY: "test",
    SKIP_SIGNATURE_CHECK: "1",
    ...opts.env,
  } as Env;

  const calls = { notify: [] as [string, string][], recordingStarted: [] as string[], classified: [] as string[] };
  const deps: Deps = {
    fetchRecording: async () => new ArrayBuffer(8),
    startCallRecording: async (_env, sid) => void calls.recordingStarted.push(sid),
    transcribe: async () => opts.transcript ?? "Hi this is Dana from Lakeview Dental about your cleaning",
    classify: async (_env, transcript) => {
      calls.classified.push(transcript);
      if (opts.verdict instanceof Error) throw opts.verdict;
      return (
        opts.verdict ?? {
          label: "relevant",
          caller_name: "Dana",
          reason: "dental cleaning",
          summary: "Dana from Lakeview Dental about rescheduling your cleaning.",
        }
      );
    },
    notify: async (_env, title, message) => void calls.notify.push([title, message]),
    now: () => NOW,
  };

  const pending: Promise<unknown>[] = [];
  const ctx = { waitUntil: (p: Promise<unknown>) => void pending.push(p) };

  async function post(path: string, params: Record<string, string> = {}, headers: Record<string, string> = {}) {
    const res = await handle(
      new Request(`https://screener.example${path}`, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded", ...headers },
        body: new URLSearchParams({ CallSid: CALL, From: "+13125550199", CallStatus: "in-progress", ...params }).toString(),
      }),
      env,
      ctx,
      deps,
    );
    const body = await res.text();
    await Promise.all(pending);
    return { status: res.status, body };
  }

  const saved = () => JSON.parse(kv.store.get(`call:${CALL}`) ?? "null") as CallRecord | null;
  return { env, kv, calls, post, saved };
}

const spam: Verdict = { label: "spam", caller_name: "", reason: "car warranty", summary: "A car warranty robocall." };

describe("helpers", () => {
  it("escapes XML", () => {
    expect(esc(`Tom & "Jerry" <b>`)).toBe("Tom &amp; &quot;Jerry&quot; &lt;b&gt;");
  });

  it("normalizes phone numbers", () => {
    expect(normalizeNumber("(312) 555-0150")).toBe("+13125550150");
    expect(normalizeNumber("13125550150")).toBe("+13125550150");
    expect(normalizeNumber("+13125550150")).toBe("+13125550150");
    expect(normalizeNumber("anonymous")).toBe("");
    expect(normalizeNumber(undefined)).toBe("");
  });

  it("computes the same signature Twilio does", async () => {
    const url = "https://screener.example/decide?rec=RE123";
    const params = { CallSid: "CA1", From: "+13125550199", To: "+13125550150" };
    const data = url + "CallSidCA1From+13125550199To+13125550150";
    const want = createHmac("sha1", "secret-token").update(data).digest("base64");
    expect(await expectedSignature("secret-token", url, params)).toBe(want);
    expect(await validSignature("secret-token", want, url, params)).toBe(true);
    expect(await validSignature("secret-token", want, url, { ...params, From: "+10000000000" })).toBe(false);
    expect(await validSignature("secret-token", "", url, params)).toBe(false);
  });

  it("cycles the spam script without running out", () => {
    expect(spamLine(0)).toBe(OPENERS[0]);
    expect(spamLine(2)).toBe(STALLS[0]);
    expect(spamLine(2 + STALLS.length)).toBe(STALLS[0]);
  });
});

describe("request checks", () => {
  it("rejects requests without a valid Twilio signature", async () => {
    const t = setup({ env: { SKIP_SIGNATURE_CHECK: undefined } });
    expect((await t.post("/voice")).status).toBe(403);
    expect((await t.post("/voice", {}, { "X-Twilio-Signature": "nope" })).status).toBe(403);
  });

  it("accepts a correctly signed request", async () => {
    const t = setup({ env: { SKIP_SIGNATURE_CHECK: undefined } });
    const params = { CallSid: CALL, From: "+13125550199", CallStatus: "in-progress" };
    const sig = await expectedSignature("secret-token", "https://screener.example/voice", params);
    const res = await t.post("/voice", {}, { "X-Twilio-Signature": sig });
    expect(res.status).toBe(200);
    expect(res.body).toContain("<Record");
  });

  it("404s unknown paths", async () => {
    expect((await setup().post("/nope")).status).toBe(404);
  });
});

describe("incoming call", () => {
  it("screens an unknown caller and discloses the recording", async () => {
    const { body } = await setup().post("/voice");
    expect(body).toContain("Alex&apos;s assistant");
    expect(body).toContain("This call is recorded");
    expect(body).toContain('action="/screened"');
  });

  it("refuses its own bounced-back call so nothing loops", async () => {
    const { body } = await setup().post("/voice", { From: "+13125550150" });
    expect(body).toContain("<Reject");
    expect(body).not.toContain("<Record");
  });

  it("sends a contact straight to voicemail without screening", async () => {
    const t = setup({ kv: { "contact:personal:+13125550199": "1" } });
    const { body } = await t.post("/voice");
    expect(body).toContain('action="/voicemail-done"');
    expect(body).not.toContain("/screened");
    expect(t.saved()?.label).toBe("contact");
  });

  it("moves on to the decision once the caller has answered", async () => {
    const { body } = await setup().post("/screened", { RecordingSid: REC, RecordingDuration: "6" });
    expect(body).toContain(`/decide?rec=${REC}`);
  });

  it("hangs up on a caller who said nothing", async () => {
    const { body } = await setup().post("/screened", { RecordingDuration: "0" });
    expect(body).toContain("<Hangup/>");
    expect(body).not.toContain("/decide");
  });
});

describe("routing decision", () => {
  it("rings the owner for a relevant call and logs it", async () => {
    const t = setup();
    const { body } = await t.post(`/decide?rec=${REC}`);
    expect(body).toContain("<Dial");
    expect(body).toContain('callerId="+13125550150"');
    expect(body).toContain(">+13125550100</Number>");
    expect(body).toContain(`url="/whisper?c=${CALL}"`);
    expect(t.saved()).toMatchObject({ label: "relevant", callerName: "Dana", outcome: "ringing" });
    expect(t.calls.notify[0][0]).toBe("Incoming call");
  });

  it("hands clear spam to the time-waster and records the call", async () => {
    const t = setup({ verdict: spam });
    const { body } = await t.post(`/decide?rec=${REC}`);
    expect(body).toContain(`/spam?i=0&amp;t0=${NOW}`);
    expect(body).not.toContain("<Dial");
    expect(t.calls.recordingStarted).toEqual([CALL]);
    expect(t.saved()?.outcome).toBe("spam");
  });

  it("just hangs up on spam when the time-waster is off", async () => {
    const t = setup({ verdict: spam, env: { SPAM_WASTER: "off" } });
    const { body } = await t.post(`/decide?rec=${REC}`);
    expect(body).toContain("<Hangup/>");
    expect(body).not.toContain("/spam");
    expect(t.saved()?.outcome).toBe("hung-up");
  });

  it("stops wasting time once the monthly cap is used up", async () => {
    const t = setup({ verdict: spam, kv: { "spam:2027-01": "450" } });
    const { body } = await t.post(`/decide?rec=${REC}`);
    expect(body).toContain("<Hangup/>");
    expect(body).not.toContain("/spam");
  });

  it("sends charities and surveys to voicemail without ringing", async () => {
    const t = setup({ verdict: { label: "solicitation", caller_name: "", reason: "survey", summary: "A survey." } });
    const { body } = await t.post(`/decide?rec=${REC}`);
    expect(body).toContain('action="/voicemail-done"');
    expect(body).not.toContain("<Dial");
  });

  it("rings the owner when screening breaks, rather than dropping the caller", async () => {
    const t = setup({ verdict: new Error("API down") });
    const { body } = await t.post(`/decide?rec=${REC}`);
    expect(body).toContain("<Dial");
    expect(t.saved()).toMatchObject({ label: "unscreened", summary: "A caller I could not screen." });
  });

  it("offers voicemail, without ringing, when nothing intelligible was said", async () => {
    const t = setup({ transcript: "" });
    const { body } = await t.post(`/decide?rec=${REC}`);
    expect(body).toContain('action="/voicemail-done"');
    expect(body).not.toContain("<Dial");
    expect(t.calls.classified).toEqual([]);
  });
});

describe("handoff", () => {
  it("reads the summary to the owner and asks for a choice", async () => {
    const t = setup();
    await t.post(`/decide?rec=${REC}`);
    const { body } = await t.post(`/whisper?c=${CALL}`);
    expect(body).toContain("Dana from Lakeview Dental");
    expect(body).toContain("Press 1");
    expect(body).toContain('action="/whisper-key"');
  });

  it("connects on 1 and hangs up on anything else", async () => {
    const t = setup();
    expect((await t.post("/whisper-key", { Digits: "1" })).body).not.toContain("<Hangup/>");
    expect((await t.post("/whisper-key", { Digits: "2" })).body).toContain("<Hangup/>");
  });

  it("ends the call after a connected conversation", async () => {
    const t = setup();
    await t.post(`/decide?rec=${REC}`);
    const { body } = await t.post("/dial-done", { DialBridged: "true", DialCallStatus: "completed" });
    expect(body).toContain("<Hangup/>");
    expect(body).not.toContain("<Record");
    expect(t.saved()?.outcome).toBe("answered");
  });

  it("falls back to voicemail when the owner declines or doesn't answer", async () => {
    for (const status of ["no-answer", "busy", "completed"]) {
      const { body } = await setup().post("/dial-done", { DialBridged: "false", DialCallStatus: status });
      expect(body).toContain('action="/voicemail-done"');
    }
  });
});

describe("voicemail", () => {
  it("transcribes the message and pushes it to the owner", async () => {
    const t = setup({ transcript: "Please call me back about Thursday." });
    await t.post(`/decide?rec=${REC}`);
    t.calls.notify.length = 0;
    const { body } = await t.post("/voicemail-done", { RecordingSid: REC, RecordingDuration: "9" });
    expect(body).toContain("Goodbye");
    expect(t.calls.notify).toEqual([["Voicemail from Dana (+13125550199)", "Please call me back about Thursday."]]);
    expect(t.saved()).toMatchObject({ outcome: "voicemail", voicemail: "Please call me back about Thursday." });
  });

  it("sends nothing when no message was left", async () => {
    const t = setup();
    await t.post("/voicemail-done", { RecordingDuration: "0" });
    expect(t.calls.notify).toEqual([]);
  });
});

describe("spam-waster", () => {
  it("plays the next line, then waits for the caller to stop talking", async () => {
    const { body } = await setup().post(`/spam?i=3&t0=${NOW - 60_000}`);
    expect(body).toContain(esc(spamLine(3)));
    expect(body).toContain(`action="/spam?i=4&amp;t0=${NOW - 60_000}"`);
    expect(body).toContain("<Redirect");
  });

  it("says goodbye at the time cap and counts the minutes", async () => {
    const t = setup({ kv: { "spam:2027-01": "30" } });
    const { body } = await t.post(`/spam?i=40&t0=${NOW - 601_000}`);
    expect(body).toContain(esc(GOODBYE));
    expect(body).toContain("<Hangup/>");
    expect(t.kv.store.get("spam:2027-01")).toBe("41");
  });

  it("counts the minutes when the spammer gives up first", async () => {
    const t = setup();
    await t.post(`/spam?i=5&t0=${NOW - 125_000}`, { CallStatus: "completed" });
    expect(t.kv.store.get("spam:2027-01")).toBe("3");
  });
});

describe("live Walt routing", () => {
  it("connects spam to the live voice with a per-call pass", async () => {
    const t = setup({ verdict: spam, env: { SPAM_LIVE: "on" } });
    const { body } = await t.post(`/decide?rec=${REC}`);
    expect(body).toContain("<Connect");
    expect(body).toContain('url="wss://screener.example/relay"');
    expect(body).toContain(`value="${await relayToken("secret-token", CALL)}"`);
    expect(body).not.toContain("/spam?");
    expect(t.calls.recordingStarted).toEqual([CALL]);
  });

  it("falls back to scripted Walt once the live monthly cap is used", async () => {
    const t = setup({ verdict: spam, env: { SPAM_LIVE: "on" }, kv: { "live:2027-01": "60" } });
    const { body } = await t.post(`/decide?rec=${REC}`);
    expect(body).not.toContain("<Connect");
    expect(body).toContain("/spam?i=0");
  });

  it("hangs up when Walt ends the call", async () => {
    const { body } = await setup().post("/relay-done", { HandoffData: JSON.stringify({ action: "cap" }), SessionStatus: "ended" });
    expect(body).toContain("<Hangup/>");
  });

  it("sends a misjudged real caller to voicemail", async () => {
    const { body } = await setup().post("/relay-done", { HandoffData: JSON.stringify({ action: "voicemail" }) });
    expect(body).toContain('action="/voicemail-done"');
  });

  it("falls back to scripted Walt when the live voice fails to start", async () => {
    const { body } = await setup().post("/relay-done", { SessionStatus: "failed", ErrorCode: "64102" });
    expect(body).toContain(`/spam?i=0&amp;t0=${NOW}`);
  });
});

describe("a second (work) line", () => {
  const WORK = "+13125550777";
  const work = {
    env: {
      EXTRA_LINES: JSON.stringify([{ id: "work", number: WORK, cellSecret: "OWNER_CELL_WORK" }]),
      OWNER_CELL_WORK: "+13125550888",
    } as Partial<Env>,
  };

  it("rings the work cell from the work number", async () => {
    const t = setup(work);
    const { body } = await t.post(`/decide?rec=${REC}`, { To: WORK });
    expect(body).toContain(`callerId="${WORK}"`);
    expect(body).toContain(">+13125550888</Number>");
    expect(t.saved()?.line).toBe("work");
    expect(t.calls.notify[0][0]).toBe("[work] Incoming call");
  });

  it("still routes the personal line to the personal cell", async () => {
    const { body } = await setup(work).post(`/decide?rec=${REC}`, { To: "+13125550150" });
    expect(body).toContain(">+13125550100</Number>");
  });

  it("never wastes time or hangs up on suspected spam: it offers voicemail", async () => {
    const t = setup({ ...work, verdict: spam, env: { ...work.env, SPAM_LIVE: "on" } });
    const { body } = await t.post(`/decide?rec=${REC}`, { To: WORK });
    expect(body).toContain('action="/voicemail-done"');
    expect(body).not.toContain("<Connect");
    expect(body).not.toContain("/spam?");
    expect(body).not.toContain("<Dial");
  });

  it("keeps each line's contacts separate", async () => {
    const t = setup({ ...work, kv: { "contact:personal:+13125550199": "1" } });
    expect((await t.post("/voice", { To: WORK })).body).toContain("/screened");
    expect((await t.post("/voice", { To: "+13125550150" })).body).not.toContain("/screened");
  });

  it("refuses a bounced-back call from either line's number", async () => {
    const { body } = await setup(work).post("/voice", { From: WORK, To: "+13125550150" });
    expect(body).toContain("<Reject");
  });
});

describe("live Walt voice", () => {
  const VOICE = "pwMBn0SsmN1220Aorv15-v4-0.4_0.8";

  it("uses the chosen voice and allows voice directions on the newer models", async () => {
    const t = setup({ verdict: spam, env: { SPAM_LIVE: "on", WALT_VOICE: VOICE } });
    const { body } = await t.post(`/decide?rec=${REC}`);
    expect(body).toContain(`voice="${VOICE}"`);
    expect(body).toContain('ttsProvider="ElevenLabs"');
    expect(body).toContain('action="/relay-done?v=custom"');
    expect(body).toContain('<Parameter name="directions" value="1"/>');
  });

  it("leaves voice directions off with Twilio's standard voice", async () => {
    const t = setup({ verdict: spam, env: { SPAM_LIVE: "on" } });
    const { body } = await t.post(`/decide?rec=${REC}`);
    expect(body).not.toContain("directions");
    expect(body).not.toContain("ttsProvider");
  });

  it("retries once with the standard voice if the chosen one fails to start", async () => {
    const t = setup({ env: { SPAM_LIVE: "on", WALT_VOICE: VOICE } });
    const first = await t.post("/relay-done?v=custom", { SessionStatus: "failed", ErrorCode: "64101", SessionDuration: "0" });
    expect(first.body).toContain("<ConversationRelay");
    expect(first.body).not.toContain("voice=");
    expect(first.body).not.toContain("directions");
    expect(first.body).toContain('action="/relay-done"');
    const second = await t.post("/relay-done", { SessionStatus: "failed", ErrorCode: "64101" });
    expect(second.body).toContain("/spam?i=0");
  });

  it("does not restart a conversation that failed partway through", async () => {
    const t = setup({ env: { SPAM_LIVE: "on", WALT_VOICE: VOICE } });
    const { body } = await t.post("/relay-done?v=custom", { SessionStatus: "failed", ErrorCode: "64105", SessionDuration: "140" });
    expect(body).toContain("/spam?i=0");
  });
});

describe("recorded greetings", () => {
  const withClips = (...names: string[]) => ({
    ASSETS: {
      fetch: async (req: Request) =>
        new Response(null, { status: names.some((n) => req.url.endsWith(`/audio/${n}.wav`)) ? 200 : 404 }),
    },
  });

  it("plays the recorded screening greeting when there is one", async () => {
    const { body } = await setup({ env: withClips("screening") }).post("/voice");
    expect(body).toContain("<Play>https://screener.example/audio/screening.wav</Play>");
    expect(body).not.toContain("assistant");
    expect(body).toContain('action="/screened"');
  });

  it("plays the recorded voicemail greeting for contacts and declined calls", async () => {
    const env = withClips("voicemail");
    const contact = await setup({ env, kv: { "contact:personal:+13125550199": "1" } }).post("/voice");
    expect(contact.body).toContain("<Play>https://screener.example/audio/voicemail.wav</Play>");
    const declined = await setup({ env }).post("/dial-done", { DialCallStatus: "no-answer" });
    expect(declined.body).toContain("<Play>https://screener.example/audio/voicemail.wav</Play>");
    expect(declined.body).toContain('action="/voicemail-done"');
  });

  it("speaks the greeting when no clip has been recorded", async () => {
    const { body } = await setup({ env: withClips() }).post("/voice");
    expect(body).not.toContain("<Play>");
    expect(body).toContain("This call is recorded");
  });

  it("does not use the personal clips on another line", async () => {
    const t = setup({
      env: {
        ...withClips("screening"),
        EXTRA_LINES: JSON.stringify([{ id: "work", number: "+13125550777", cellSecret: "OWNER_CELL_WORK" }]),
      } as Partial<Env>,
    });
    const { body } = await t.post("/voice", { To: "+13125550777" });
    expect(body).not.toContain("<Play>");
  });
});
