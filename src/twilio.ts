import { Buffer } from "node:buffer";
import type { Env } from "./types";

const API = "https://api.twilio.com/2010-04-01";

function basicAuth(env: Env): string {
  return "Basic " + Buffer.from(`${env.TWILIO_ACCOUNT_SID}:${env.TWILIO_AUTH_TOKEN}`).toString("base64");
}

// Twilio signs every request: HMAC-SHA1 over the full URL followed by each POST
// field name and value, sorted by name. Checking it keeps strangers from hitting
// these endpoints and running up the bill.
export async function expectedSignature(authToken: string, url: string, params: Record<string, string>): Promise<string> {
  const data = Object.keys(params)
    .sort()
    .reduce((acc, key) => acc + key + params[key], url);
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(authToken),
    { name: "HMAC", hash: "SHA-1" },
    false,
    ["sign"],
  );
  const mac = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(data));
  return Buffer.from(mac).toString("base64");
}

export async function validSignature(
  authToken: string,
  signature: string,
  url: string,
  params: Record<string, string>,
): Promise<boolean> {
  if (!authToken || !signature) return false;
  const expected = await expectedSignature(authToken, url, params);
  if (expected.length !== signature.length) return false;
  let diff = 0;
  for (let i = 0; i < expected.length; i++) diff |= expected.charCodeAt(i) ^ signature.charCodeAt(i);
  return diff === 0;
}

// A per-call pass for the live-voice connection. Twilio hands it back when it
// connects, which proves the connection belongs to a call we started.
export async function relayToken(authToken: string, callSid: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(authToken),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const mac = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`relay:${callSid}`));
  return Buffer.from(mac).toString("hex");
}

// A recording can take a moment to become available after the caller stops talking.
export async function fetchRecording(env: Env, recordingSid: string): Promise<ArrayBuffer> {
  if (!/^RE[0-9a-f]{32}$/i.test(recordingSid)) throw new Error("bad recording id");
  const url = `${API}/Accounts/${env.TWILIO_ACCOUNT_SID}/Recordings/${recordingSid}.mp3`;
  let lastStatus = 0;
  for (let attempt = 0; attempt < 5; attempt++) {
    const res = await fetch(url, { headers: { Authorization: basicAuth(env) } });
    if (res.ok) return res.arrayBuffer();
    lastStatus = res.status;
    if (res.status !== 404) break;
    await new Promise((r) => setTimeout(r, 400));
  }
  throw new Error(`recording fetch failed: ${lastStatus}`);
}

// Records the whole call in one file (used for spam calls, so the funny ones are kept).
export async function startCallRecording(env: Env, callSid: string): Promise<void> {
  if (!/^CA[0-9a-f]{32}$/i.test(callSid)) return;
  const res = await fetch(`${API}/Accounts/${env.TWILIO_ACCOUNT_SID}/Calls/${callSid}/Recordings.json`, {
    method: "POST",
    headers: { Authorization: basicAuth(env), "Content-Type": "application/x-www-form-urlencoded" },
    body: "RecordingChannels=mono",
  });
  if (!res.ok) console.warn("could not start call recording", res.status);
}

// "+1 (312) 555-0150", "3125550150" and "+13125550150" all become "+13125550150".
export function normalizeNumber(raw: string | undefined): string {
  const digits = (raw ?? "").replace(/\D/g, "");
  if (digits.length === 10) return "+1" + digits;
  if (digits.length === 11 && digits.startsWith("1")) return "+" + digits;
  return digits ? "+" + digits : "";
}
