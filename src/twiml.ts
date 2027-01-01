// Small helpers for building TwiML, the XML Twilio reads to decide what a call does next.

export function esc(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function attrs(a: Record<string, string | number | boolean | undefined>): string {
  return Object.entries(a)
    .filter(([, v]) => v !== undefined)
    .map(([k, v]) => ` ${k}="${esc(String(v))}"`)
    .join("");
}

export const say = (text: string, voice?: string) => `<Say${attrs({ voice })}>${esc(text)}</Say>`;

export const record = (a: { action: string; maxLength: number; timeout: number; playBeep: boolean }) =>
  `<Record${attrs({ ...a, method: "POST" })}/>`;

export const redirect = (url: string) => `<Redirect method="POST">${esc(url)}</Redirect>`;

export const hangup = () => "<Hangup/>";

export const reject = () => `<Reject reason="busy"/>`;

export const play = (url: string) => `<Play>${esc(url)}</Play>`;

export const gather = (a: { action: string; timeout: number }, inner: string) =>
  `<Gather${attrs({ ...a, numDigits: 1, method: "POST" })}>${inner}</Gather>`;

export const dial = (a: { callerId: string; action: string; timeout: number; number: string; whisperUrl: string }) =>
  `<Dial${attrs({ callerId: a.callerId, action: a.action, timeout: a.timeout, method: "POST" })}>` +
  `<Number${attrs({ url: a.whisperUrl, method: "POST" })}>${esc(a.number)}</Number></Dial>`;

// Hands the call to Twilio's live conversation service, which talks to our app over a WebSocket.
export const connectRelay = (a: {
  action: string;
  url: string;
  welcomeGreeting: string;
  voice?: string;
  params: Record<string, string>;
}) =>
  `<Connect${attrs({ action: a.action })}>` +
  `<ConversationRelay${attrs({
    url: a.url,
    welcomeGreeting: a.welcomeGreeting,
    ttsProvider: a.voice ? "ElevenLabs" : undefined,
    voice: a.voice,
  })}>` +
  Object.entries(a.params)
    .map(([name, value]) => `<Parameter${attrs({ name, value })}/>`)
    .join("") +
  `</ConversationRelay></Connect>`;

export function twiml(...verbs: string[]): Response {
  const body = `<?xml version="1.0" encoding="UTF-8"?><Response>${verbs.join("")}</Response>`;
  return new Response(body, { headers: { "Content-Type": "text/xml; charset=utf-8" } });
}
