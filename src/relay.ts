import { DurableObject } from "cloudflare:workers";
import { int, liveMonthKey, loadCall, saveCall } from "./app";
import { allLines } from "./lines";
import { relayToken } from "./twilio";
import type { Env } from "./types";
import { WaltConversation, type WaltDeps } from "./walt";
import { makeWaltReply } from "./walt-llm";

const SETUP_DEADLINE_MS = 5_000;

// One of these runs for the length of each live spam call. Twilio connects to it
// over a WebSocket, sends what the caller says as text, and speaks whatever we send back.
export class WaltSession extends DurableObject<Env> {
  async fetch(request: Request): Promise<Response> {
    if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
      return new Response("Expected a WebSocket\n", { status: 426 });
    }
    const pair = new WebSocketPair();
    const client = pair[0];
    const server = pair[1];
    server.accept();

    const env = this.env;
    let walt: WaltConversation | null = null;
    let callSid = "";
    let closed = false;

    const close = (code: number, reason: string) => {
      if (closed) return;
      closed = true;
      try {
        server.close(code, reason);
      } catch {
        // already closed
      }
    };

    // Anyone can open a connection, so nothing happens until Twilio proves which call this is.
    const deadline = setTimeout(() => {
      if (!walt) close(1008, "no setup");
    }, SETUP_DEADLINE_MS);

    const begin = async (setup: { callSid?: string; customParameters?: { token?: string; directions?: string } }) => {
      const sid = setup.callSid ?? "";
      const expected = await relayToken(env.TWILIO_AUTH_TOKEN, sid);
      if (!sid || setup.customParameters?.token !== expected) return close(1008, "bad token");
      clearTimeout(deadline);
      callSid = sid;

      const record = await loadCall(env, sid);
      // He answers with the first name of whoever's phone this is.
      const name = allLines(env).find((l) => l.id === record?.line)?.owner ?? env.OWNER_NAME;
      // Only the newer voices can act on directions like [chuckles]; others would read them aloud.
      const voiceDirections = setup.customParameters?.directions === "1";
      const reply: WaltDeps["reply"] =
        env.FAKE_LLM === "1"
          ? async (_history, onToken) => {
              const line = "Oh, is that right? Hang on, let me find a pen. What was that again?";
              onToken(line);
              return line;
            }
          : makeWaltReply(env, record?.transcript ?? "", name, voiceDirections);

      walt = new WaltConversation(
        (message) => {
          if (!closed) server.send(JSON.stringify(message));
        },
        {
          reply,
          now: () => Date.now(),
          setTimer: (fn, ms) => setTimeout(fn, ms),
          clearTimer: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
        },
        { maxSeconds: int(env.LIVE_MAX_SECONDS, 600), voiceDirections },
      );
      walt.start();
    };

    server.addEventListener("message", (event) => {
      const raw = typeof event.data === "string" ? event.data : "";
      if (!raw) return;
      if (walt) {
        void walt.onMessage(raw);
        return;
      }
      try {
        const message = JSON.parse(raw) as {
          type?: string;
          callSid?: string;
          customParameters?: { token?: string; directions?: string };
        };
        if (message.type === "setup") void begin(message);
      } catch {
        close(1007, "bad message");
      }
    });

    const finished = () => {
      clearTimeout(deadline);
      closed = true;
      if (!walt) return;
      const seconds = walt.elapsedSeconds();
      walt.stop();
      walt = null;
      // Count the minutes against this month's live-voice cap, and note them on the call log.
      this.ctx.waitUntil(
        (async () => {
          const key = liveMonthKey(Date.now());
          const used = int(await env.CALLS.get(key), 0);
          await env.CALLS.put(key, String(used + Math.ceil(seconds / 60)), { expirationTtl: 60 * 60 * 24 * 90 });
          const record = await loadCall(env, callSid);
          if (record) await saveCall(env, { ...record, spamSeconds: seconds });
        })(),
      );
    };
    server.addEventListener("close", finished);
    server.addEventListener("error", finished);

    return new Response(null, { status: 101, webSocket: client });
  }
}
