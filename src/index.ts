import { handle, voicemailVerbs } from "./app";
import { twiml } from "./twiml";
import type { Ctx, Env } from "./types";

export { WaltSession } from "./relay";

export default {
  async fetch(req: Request, env: Env, ctx: Ctx): Promise<Response> {
    const url = new URL(req.url);
    // Twilio's live-voice connection for a spam call: give it its own session.
    if (url.pathname === "/relay") return env.WALT.get(env.WALT.newUniqueId()).fetch(req);

    try {
      return await handle(req, env, ctx);
    } catch (err) {
      // Never leave a caller with Twilio's "application error" message: fall back to plain voicemail.
      console.error("unhandled error", err);
      return twiml(...voicemailVerbs(env, "Sorry, something went wrong on my end. Please leave a message after the tone."));
    }
  },
};
