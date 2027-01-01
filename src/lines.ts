import { normalizeNumber } from "./twilio";
import type { Env } from "./types";

// A "line" is one phone being screened: its own Twilio number, the cell that
// rings, and how it treats spam. The first line comes from the basic settings;
// more (a work phone, another person) are listed in the EXTRA_LINES setting.
export interface Line {
  id: string; // short name, also used to keep each line's contacts separate
  number: string; // the Twilio number callers are forwarded to
  owner: string; // name used in the greeting
  cell: string; // the phone that rings for a relevant call
  spam: "waste" | "voicemail" | "hangup";
}

interface ExtraLine {
  id: string;
  number: string;
  owner?: string;
  cellSecret: string; // name of the secret holding that line's cell number
  spam?: Line["spam"];
}

export function allLines(env: Env): Line[] {
  const primary: Line = {
    id: "personal",
    number: normalizeNumber(env.TWILIO_NUMBER),
    owner: env.OWNER_NAME,
    cell: env.OWNER_CELL,
    spam: env.SPAM_WASTER === "on" ? "waste" : "hangup",
  };
  let extras: ExtraLine[] = [];
  try {
    extras = env.EXTRA_LINES ? (JSON.parse(env.EXTRA_LINES) as ExtraLine[]) : [];
  } catch {
    console.error("EXTRA_LINES is not valid JSON; ignoring it");
  }
  const secrets = env as unknown as Record<string, string | undefined>;
  return [
    primary,
    ...extras.map((x) => ({
      id: x.id,
      number: normalizeNumber(x.number),
      owner: x.owner ?? env.OWNER_NAME,
      cell: secrets[x.cellSecret] ?? "",
      // Lines other than the first never get the time-waster unless asked for by name.
      spam: x.spam ?? "voicemail",
    })),
  ];
}

// Works out which line a request belongs to. On the caller's side of a call the
// Twilio number is "To"; on the side that rings your cell it is "From".
export function lineFor(env: Env, p: Record<string, string>): Line {
  const lines = allLines(env);
  const to = normalizeNumber(p.To);
  const from = normalizeNumber(p.From);
  return lines.find((l) => l.number === to) ?? lines.find((l) => l.number === from) ?? lines[0];
}
