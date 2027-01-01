import { Buffer } from "node:buffer";
import type { Env } from "./types";

const DEFAULT_MODEL = "@cf/openai/whisper-large-v3-turbo";

// Speech to text on Cloudflare's free AI allowance.
export async function transcribe(env: Env, audio: ArrayBuffer): Promise<string> {
  const model = env.WHISPER_MODEL || DEFAULT_MODEL;
  const out = (await env.AI.run(model, { audio: Buffer.from(audio).toString("base64") })) as { text?: string };
  return (out?.text ?? "").trim();
}
