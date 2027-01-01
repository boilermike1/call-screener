import { classify } from "./classify";
import { allLines, lineFor, type Line } from "./lines";
import { notify } from "./notify";
import { GOODBYE, spamLine } from "./spam";
import { GREETING } from "./walt";
import { transcribe } from "./transcribe";
import { fetchRecording, normalizeNumber, relayToken, startCallRecording, validSignature } from "./twilio";
import { play, connectRelay, dial, gather, hangup, record, redirect, reject, say, twiml } from "./twiml";
import type { CallRecord, Ctx, Env, Verdict } from "./types";

// The outside services, bundled so tests can swap in fakes.
export interface Deps {
  fetchRecording: typeof fetchRecording;
  startCallRecording: typeof startCallRecording;
  transcribe: typeof transcribe;
  classify: typeof classify;
  notify: typeof notify;
  now: () => number;
}

export const defaultDeps: Deps = {
  fetchRecording,
  startCallRecording,
  transcribe,
  classify,
  notify,
  now: () => Date.now(),
};

const RECORD_TTL_SECONDS = 60 * 60 * 24 * 90; // call log entries expire after 90 days
const SCREENING_BUDGET_MS = 11_000; // Twilio gives up on us after 15 seconds
const RING_SECONDS = 20;

type Params = Record<string, string>;

export const int = (value: string | null | undefined, fallback: number) => {
  const n = Number.parseInt(value ?? "", 10);
  return Number.isFinite(n) ? n : fallback;
};

export const callKey = (sid: string) => `call:${sid}`;
export const spamMonthKey = (now: number) => `spam:${new Date(now).toISOString().slice(0, 7)}`;
export const liveMonthKey = (now: number) => `live:${new Date(now).toISOString().slice(0, 7)}`;
const shown = (from: string) => from || "a hidden number";

export async function loadCall(env: Env, sid: string): Promise<CallRecord | null> {
  const raw = await env.CALLS.get(callKey(sid));
  return raw ? (JSON.parse(raw) as CallRecord) : null;
}

export async function saveCall(env: Env, rec: CallRecord): Promise<void> {
  await env.CALLS.put(callKey(rec.sid), JSON.stringify(rec), { expirationTtl: RECORD_TTL_SECONDS });
}

function newRecord(p: Params, now: number, line: Line): CallRecord {
  return {
    sid: p.CallSid ?? "",
    line: line.id,
    from: p.From ?? "",
    forwardedFrom: p.ForwardedFrom ?? "",
    at: new Date(now).toISOString(),
    label: "unscreened",
    callerName: "",
    reason: "",
    summary: "",
    transcript: "",
    outcome: "screening",
  };
}

async function isContact(env: Env, line: Line, from: string | undefined): Promise<boolean> {
  const number = normalizeNumber(from);
  if (!number) return false;
  return (await env.CALLS.get(`contact:${line.id}:${number}`)) !== null;
}

// With more than one line, say which phone a notification is about.
const titled = (env: Env, line: Line, title: string) => (allLines(env).length > 1 ? `[${line.id}] ${title}` : title);

function withTimeout<T>(work: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("timed out")), ms);
    work.then(
      (v) => {
        clearTimeout(timer);
        resolve(v);
      },
      (e) => {
        clearTimeout(timer);
        reject(e);
      },
    );
  });
}

// A greeting recorded in the owner's own voice, if there is one for this line:
// public/audio/screening.wav and voicemail.wav (other lines: <line>-screening.wav).
// Returns null when there is no clip, and the robot voice reads the words instead.
type Clips = (name: "screening" | "voicemail") => Promise<string | null>;

async function clipUrl(env: Env, line: Line, name: string, origin: string): Promise<string | null> {
  if (!env.ASSETS) return null;
  const url = `${origin}/audio/${line.id === "personal" ? "" : `${line.id}-`}${name}.wav`;
  try {
    const res = await env.ASSETS.fetch(new Request(url, { method: "HEAD" }));
    return res.ok ? url : null;
  } catch {
    return null;
  }
}

export function voicemailVerbs(env: Env, greeting: string, clip?: string | null): string[] {
  return [
    clip ? play(clip) : say(greeting, env.VOICE),
    record({ action: "/voicemail-done", maxLength: 120, timeout: 5, playBeep: true }),
    say("I didn't get a message. Goodbye.", env.VOICE),
    hangup(),
  ];
}

// ---- Step 1: a call arrives ------------------------------------------------

async function onVoice(p: Params, env: Env, deps: Deps, line: Line, clips: Clips): Promise<Response> {
  // Our own "want to take this?" call bounced back here because you declined it.
  // Refuse it so the caller drops to voicemail instead of looping.
  const caller = normalizeNumber(p.From);
  if (caller && allLines(env).some((l) => l.number === caller)) return twiml(reject());

  if (await isContact(env, line, p.From)) {
    const rec = newRecord(p, deps.now(), line);
    rec.label = "contact";
    rec.outcome = "voicemail";
    await saveCall(env, rec);
    return twiml(
      ...voicemailVerbs(
        env,
        `You've reached ${line.owner}. Please leave a message after the tone.`,
        await clips("voicemail"),
      ),
    );
  }

  const greeting = await clips("screening");
  return twiml(
    greeting
      ? play(greeting)
      : say(
          `Hi, this is ${line.owner}'s assistant. This call is recorded. After the tone, please say your name and why you're calling, then stay on the line.`,
          env.VOICE,
        ),
    record({ action: "/screened", maxLength: 20, timeout: 3, playBeep: true }),
    say("I didn't hear anything. Goodbye.", env.VOICE),
    hangup(),
  );
}

// ---- Step 2: the caller answered the screening question ---------------------

function onScreened(p: Params, env: Env): Response {
  if (p.CallStatus === "completed") return twiml();
  if (!p.RecordingSid || int(p.RecordingDuration, 0) < 1) {
    return twiml(say("I didn't hear anything. Goodbye.", env.VOICE), hangup());
  }
  return twiml(say("Thanks. One moment please.", env.VOICE), redirect(`/decide?rec=${p.RecordingSid}`));
}

// ---- Step 3: transcribe, classify and route ---------------------------------

async function onDecide(
  p: Params,
  q: URLSearchParams,
  env: Env,
  ctx: Ctx,
  deps: Deps,
  host: string,
  line: Line,
  clips: Clips,
): Promise<Response> {
  const now = deps.now();
  const rec = newRecord(p, now, line);
  let verdict: Verdict | null = null;

  try {
    const result = await withTimeout(
      (async () => {
        const audio = await deps.fetchRecording(env, q.get("rec") ?? "");
        const transcript = await deps.transcribe(env, audio);
        const v = transcript ? await deps.classify(env, transcript, rec.from, line.owner) : null;
        return { transcript, v };
      })(),
      SCREENING_BUDGET_MS,
    );
    rec.transcript = result.transcript;
    verdict = result.v;
    if (!result.transcript) {
      // Nothing intelligible: let them leave a message, but don't ring your phone.
      rec.label = "unsure";
      rec.summary = "The caller said nothing I could make out.";
      rec.outcome = "voicemail";
      await saveCall(env, rec);
      return twiml(
        ...voicemailVerbs(env, `Sorry, I couldn't make that out. Please leave a message for ${line.owner} after the tone.`),
      );
    }
  } catch (err) {
    // Screening broke (timeout, outage). Fail safe: ring you rather than drop a real caller.
    console.error("screening failed", err);
    rec.summary = "A caller I could not screen.";
  }

  if (verdict) {
    rec.label = verdict.label;
    rec.callerName = verdict.caller_name;
    rec.reason = verdict.reason;
    rec.summary = verdict.summary;
  }

  if (rec.label === "spam") {
    const scriptedOk = int(await env.CALLS.get(spamMonthKey(now)), 0) < int(env.SPAM_MONTHLY_MINUTES, 450);
    const liveOk =
      env.SPAM_LIVE === "on" && int(await env.CALLS.get(liveMonthKey(now)), 0) < int(env.LIVE_MONTHLY_MINUTES, 60);
    if (line.spam === "waste" && (liveOk || scriptedOk)) {
      rec.outcome = "spam";
      await saveCall(env, rec);
      ctx.waitUntil(deps.startCallRecording(env, rec.sid));
      ctx.waitUntil(deps.notify(env, titled(env, line, "Spam caller is being kept busy"), `${shown(rec.from)}: ${rec.summary}`));
      if (liveOk) {
        // Live Walt: a real back-and-forth conversation, billed per minute, so it has its own monthly cap.
        return twiml(await liveWalt(env, host, rec.sid, env.WALT_VOICE));
      }
      return twiml(redirect(`/spam?i=0&t0=${now}`)); // scripted Walt: fixed lines, nearly free
    }
    if (line.spam !== "voicemail") {
      rec.outcome = "hung-up";
      await saveCall(env, rec);
      return twiml(say("Thanks, goodbye.", env.VOICE), hangup());
    }
    // On a line set to "voicemail" (a work phone), suspected spam is never hung up on
    // or toyed with: it can leave a message, in case the label was wrong.
  }

  if (rec.label === "solicitation" || rec.label === "spam") {
    rec.outcome = "voicemail";
    await saveCall(env, rec);
    return twiml(
      ...voicemailVerbs(
        env,
        `Thanks. ${line.owner} isn't available. You can leave a message after the tone.`,
        await clips("voicemail"),
      ),
    );
  }

  // relevant, unsure, or screening failed: offer you the call.
  rec.outcome = "ringing";
  await saveCall(env, rec);
  ctx.waitUntil(deps.notify(env, titled(env, line, "Incoming call"), `${shown(rec.from)}: ${rec.summary}`));
  return twiml(
    say("Please hold while I try to connect you.", env.VOICE),
    dial({
      callerId: line.number,
      action: "/dial-done",
      timeout: RING_SECONDS,
      number: line.cell,
      whisperUrl: `/whisper?c=${rec.sid}`,
    }),
  );
}

// ---- Step 4: your phone rings; you hear who it is and choose -----------------

async function onWhisper(q: URLSearchParams, env: Env): Promise<Response> {
  const rec = await loadCall(env, q.get("c") ?? "");
  const summary = rec?.summary || "A screened call.";
  return twiml(
    gather(
      { action: "/whisper-key", timeout: 8 },
      say(`${summary} Press 1 to take the call, or 2 to send it to voicemail.`, env.VOICE),
    ),
    hangup(),
  );
}

function onWhisperKey(p: Params, env: Env): Response {
  // An empty reply lets Twilio connect the two sides; hanging up sends the caller to voicemail.
  return p.Digits === "1" ? twiml(say("Connecting.", env.VOICE)) : twiml(hangup());
}

async function onDialDone(p: Params, env: Env, ctx: Ctx, line: Line, clips: Clips): Promise<Response> {
  if (p.DialBridged === "true") {
    ctx.waitUntil(
      (async () => {
        const rec = await loadCall(env, p.CallSid ?? "");
        if (rec) await saveCall(env, { ...rec, outcome: "answered" });
      })(),
    );
    return twiml(hangup());
  }
  if (p.CallStatus === "completed") return twiml();
  return twiml(
    ...voicemailVerbs(
      env,
      `${line.owner} can't take your call right now. Please leave a message after the tone.`,
      await clips("voicemail"),
    ),
  );
}

// ---- Voicemail ---------------------------------------------------------------

function onVoicemailDone(p: Params, env: Env, ctx: Ctx, deps: Deps, line: Line): Response {
  if (p.RecordingSid && int(p.RecordingDuration, 0) >= 1) {
    ctx.waitUntil(
      (async () => {
        const rec = (await loadCall(env, p.CallSid ?? "")) ?? newRecord(p, deps.now(), line);
        let text = "";
        try {
          text = await deps.transcribe(env, await deps.fetchRecording(env, p.RecordingSid));
        } catch (err) {
          console.error("voicemail transcription failed", err);
        }
        rec.outcome = "voicemail";
        rec.voicemail = text;
        await saveCall(env, rec);
        const who = rec.callerName ? `${rec.callerName} (${shown(rec.from)})` : shown(rec.from);
        await deps.notify(
          env,
          titled(env, line, `Voicemail from ${who}`),
          text || "A message was left, but I couldn't transcribe it. The recording is in Twilio.",
        );
      })(),
    );
  }
  if (p.CallStatus === "completed") return twiml();
  return twiml(say("Thanks. Goodbye.", env.VOICE), hangup());
}

// ---- Live Walt finished (or failed to start) -----------------------------------------

// The newer ElevenLabs voices (v3, v4) can act on directions such as [chuckles].
const takesDirections = (voice: string | undefined) => /-v[34](_|-|$)/.test(voice ?? "");

async function liveWalt(env: Env, host: string, callSid: string, voice: string | undefined): Promise<string> {
  return connectRelay({
    action: voice ? "/relay-done?v=custom" : "/relay-done",
    url: `wss://${host}/relay`,
    welcomeGreeting: GREETING,
    voice,
    params: {
      token: await relayToken(env.TWILIO_AUTH_TOKEN, callSid),
      ...(takesDirections(voice) ? { directions: "1" } : {}),
    },
  });
}

async function onRelayDone(
  p: Params,
  q: URLSearchParams,
  env: Env,
  deps: Deps,
  line: Line,
  host: string,
): Promise<Response> {
  if (p.CallStatus === "completed") return twiml();
  let action = "";
  try {
    action = String((JSON.parse(p.HandoffData || "{}") as { action?: string }).action ?? "");
  } catch {
    action = "";
  }
  if (action === "voicemail") {
    // Walt realized this is a real caller, not spam.
    return twiml(...voicemailVerbs(env, `Sorry about the mix-up. Please leave a message for ${line.owner} after the tone.`));
  }
  if (!action && (p.SessionStatus === "failed" || p.ErrorCode)) {
    console.warn("live Walt failed", p.ErrorCode, p.ErrorMessage);
    // If the chosen voice was the problem, try once more with Twilio's standard voice.
    if (q.get("v") === "custom" && int(p.SessionDuration, 0) < 5 && p.CallSid) {
      return twiml(await liveWalt(env, host, p.CallSid, undefined));
    }
    // Otherwise fall back to the scripted version.
    return twiml(redirect(`/spam?i=0&t0=${deps.now()}`));
  }
  return twiml(hangup());
}

// ---- Scripted Walt (fallback) ----------------------------------------------------

async function onSpam(p: Params, q: URLSearchParams, env: Env, ctx: Ctx, deps: Deps): Promise<Response> {
  const now = deps.now();
  const turn = int(q.get("i"), 0);
  const startedAt = int(q.get("t0"), now);
  const elapsed = Math.max(0, Math.round((now - startedAt) / 1000));
  const ended = p.CallStatus === "completed";

  if (ended || elapsed >= int(env.SPAM_MAX_SECONDS, 600)) {
    ctx.waitUntil(
      (async () => {
        const key = spamMonthKey(now);
        const used = int(await env.CALLS.get(key), 0);
        await env.CALLS.put(key, String(used + Math.ceil(elapsed / 60)), { expirationTtl: RECORD_TTL_SECONDS });
        const rec = await loadCall(env, p.CallSid ?? "");
        if (rec) await saveCall(env, { ...rec, spamSeconds: elapsed });
      })(),
    );
    return ended ? twiml() : twiml(say(GOODBYE, env.VOICE), hangup());
  }

  const next = `/spam?i=${turn + 1}&t0=${startedAt}`;
  return twiml(
    say(spamLine(turn), env.VOICE),
    // Listening costs almost nothing: this just waits until the caller stops talking.
    record({ action: next, maxLength: 25, timeout: 2, playBeep: false }),
    redirect(next), // reached when the caller says nothing at all
  );
}

// ---- Router --------------------------------------------------------------------

export async function handle(req: Request, env: Env, ctx: Ctx, deps: Deps = defaultDeps): Promise<Response> {
  const url = new URL(req.url);
  if (req.method === "GET" && url.pathname === "/") return new Response("call-screener is running\n");
  if (req.method !== "POST") return new Response("Not found\n", { status: 404 });

  const p: Params = {};
  for (const [key, value] of new URLSearchParams(await req.text())) p[key] = value;

  if (env.SKIP_SIGNATURE_CHECK !== "1") {
    const ok = await validSignature(env.TWILIO_AUTH_TOKEN, req.headers.get("X-Twilio-Signature") ?? "", req.url, p);
    if (!ok) return new Response("Forbidden\n", { status: 403 });
  }

  const q = url.searchParams;
  const line = lineFor(env, p);
  const clips: Clips = (name) => clipUrl(env, line, name, url.origin);
  switch (url.pathname) {
    case "/voice":
      return onVoice(p, env, deps, line, clips);
    case "/screened":
      return onScreened(p, env);
    case "/decide":
      return onDecide(p, q, env, ctx, deps, url.host, line, clips);
    case "/whisper":
      return onWhisper(q, env);
    case "/whisper-key":
      return onWhisperKey(p, env);
    case "/dial-done":
      return onDialDone(p, env, ctx, line, clips);
    case "/voicemail-done":
      return onVoicemailDone(p, env, ctx, deps, line);
    case "/relay-done":
      return onRelayDone(p, q, env, deps, line, url.host);
    case "/spam":
      return onSpam(p, q, env, ctx, deps);
    default:
      return new Response("Not found\n", { status: 404 });
  }
}
