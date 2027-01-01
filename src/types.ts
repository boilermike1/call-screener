export interface Env {
  CALLS: KVNamespace;
  AI: { run(model: string, input: unknown): Promise<unknown> };
  WALT: DurableObjectNamespace; // one live-Walt session per spam call
  ASSETS?: { fetch(request: Request): Promise<Response> }; // recorded greeting clips in public/audio

  // Plain settings (wrangler.jsonc "vars")
  OWNER_NAME: string;
  TWILIO_NUMBER: string;
  SPAM_WASTER?: string; // "on" to keep spammers talking; anything else hangs up on them
  SPAM_MAX_SECONDS?: string; // cap per spam call
  SPAM_MONTHLY_MINUTES?: string; // cap per calendar month
  SPAM_LIVE?: string; // "on" for the live, reactive Walt; otherwise the scripted one
  LIVE_MAX_SECONDS?: string; // cap per live call
  LIVE_MONTHLY_MINUTES?: string; // cap per calendar month (about 8.5 cents a minute)
  WALT_VOICE?: string; // optional ElevenLabs voice ID for live Walt; unset uses Twilio's default voice
  VOICE?: string; // optional Twilio voice name; unset uses Twilio's default
  WHISPER_MODEL?: string;
  EXTRA_LINES?: string; // JSON list of additional lines (see src/lines.ts)

  // Secrets (wrangler secret put)
  TWILIO_ACCOUNT_SID: string;
  TWILIO_AUTH_TOKEN: string;
  OWNER_CELL: string;
  ANTHROPIC_API_KEY: string;
  PUSHOVER_TOKEN?: string;
  PUSHOVER_USER?: string;
  NTFY_URL?: string;

  // Local testing only (.dev.vars). Never set this on the deployed app.
  SKIP_SIGNATURE_CHECK?: string;
  FAKE_LLM?: string; // "1" makes live Walt answer with a canned line instead of calling Claude
}

export type Label = "relevant" | "unsure" | "solicitation" | "spam";

export interface Verdict {
  label: Label;
  caller_name: string;
  reason: string;
  summary: string;
}

export interface CallRecord {
  sid: string;
  line?: string;
  from: string;
  forwardedFrom: string;
  at: string;
  label: Label | "contact" | "unscreened";
  callerName: string;
  reason: string;
  summary: string;
  transcript: string;
  outcome: "screening" | "ringing" | "answered" | "voicemail" | "spam" | "hung-up";
  voicemail?: string;
  spamSeconds?: number;
}

export interface Ctx {
  waitUntil(promise: Promise<unknown>): void;
}
