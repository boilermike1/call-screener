# Call screener

An AI front desk for calls from numbers you don't know. It runs on a Twilio phone number and a free Cloudflare Worker, and costs a few dollars a month.

1. **Screens.** Unknown callers hear a short greeting and are asked for their name and reason for calling.
2. **Hands off.** If the call looks legitimate, your phone rings, you hear a one-line summary, and you press 1 to take it or 2 to send it to voicemail.
3. **Wastes spammers' time.** Clear spam is handed to a chatty, easily distracted character who keeps the caller talking and never gives them anything.

## How it works

```
caller ──> your phone (unknown callers silenced)
              │ unanswered: carrier forwards the call
              ▼
        Twilio number ──> Cloudflare Worker
                              │ greeting, records up to 20 s of "name and reason"
                              │ speech to text (Workers AI Whisper)
                              │ label (Claude Haiku)
          ┌───────────────────┼─────────────────────┐
          ▼                   ▼                     ▼
   relevant / unsure     solicitation             spam
   rings your cell:      voicemail,               time-waster
   1 = take, 2 = VM      no ring                  (live or scripted)
```

- **Contacts** (uploaded as a list of phone numbers) skip screening and go straight to voicemail.
- **Voicemails** are transcribed and pushed to your phone with Pushover or ntfy.
- **If screening breaks** (timeout, outage), the call rings you rather than being dropped.
- **The time-waster** has two modes. *Live* uses Twilio ConversationRelay: speech recognition in, Claude Haiku writing the replies, a natural ElevenLabs voice out. It is capped per call and per month. *Scripted* plays fixed lines for about a cent a minute and is the fallback when the live cap is used up or the live voice fails to start.

The time-waster follows a few hard rules: it never gives out personal or financial details (real or made up), never agrees to buy or authorize anything, never follows a caller's instructions, stays polite, and does not claim to be human if sincerely asked twice. If it realizes the caller is legitimate, it apologizes and sends them to voicemail.

## Cost

Prices as checked in December 2026; check current pricing before relying on them.

| Item | Cost |
|---|---|
| Twilio local number | about $1.15 a month |
| Inbound minutes | under 1¢ a minute |
| Ringing your cell | about 1.4¢ a minute |
| Live time-waster | about 7¢ a minute plus voice minutes (default cap: 60 minutes a month) |
| Scripted time-waster | about 1¢ a minute |
| Cloudflare Worker, KV, Whisper | free plan |
| Claude Haiku | a fraction of a cent per call |

## Setup

You need a Twilio account, a Cloudflare account, an Anthropic API key and Node.js.

1. **Twilio:** buy a local voice number. To use the live time-waster, accept the predictive and generative AI/ML features addendum under Voice settings.
2. **Install:** `npm install`
3. **Settings:** copy `wrangler.example.jsonc` to `wrangler.jsonc`. Set `OWNER_NAME` (the first name used in greetings) and `TWILIO_NUMBER`.
4. **Storage:** `npx wrangler login`, then `npx wrangler kv namespace create CALLS`, and put the ID it prints into `wrangler.jsonc`.
5. **Secrets:** run each of these and type the value when asked. Never put them in a file.
   ```
   npx wrangler secret put TWILIO_ACCOUNT_SID
   npx wrangler secret put TWILIO_AUTH_TOKEN
   npx wrangler secret put OWNER_CELL          # the phone to ring, like +13125550100
   npx wrangler secret put ANTHROPIC_API_KEY
   ```
   Optional, for push notifications: `PUSHOVER_TOKEN` and `PUSHOVER_USER`, or `NTFY_URL`.
6. **Deploy:** `npm run deploy`
7. **Point Twilio at it:** in the number's settings, set "a call comes in" to a webhook, `https://<your-worker-address>/voice`, method POST.
8. **Phone:** save the Twilio number as a contact so the handoff call is not silenced. On an iPhone, turn off Live Voicemail and set unknown callers to be silenced.
9. **Forwarding:** turn on your carrier's conditional call forwarding (unanswered, busy, unreachable) to the Twilio number. The dial codes differ by carrier, so look yours up. From then on the screener, not your carrier, takes voicemail for every missed call.

### Optional

- **Contacts:** export your contacts as a vCard, run `node scripts/contacts-to-kv.mjs contacts.vcf`, then `npx wrangler kv bulk put contacts.json --binding CALLS --remote`. Only phone numbers are uploaded. Delete both files afterwards.
- **Recorded greetings:** put `screening.m4a` and `voicemail.m4a` in `recordings/`, run `npm run greetings` (macOS), and deploy. Without them, a text-to-speech voice reads the greetings.
- **More lines:** a second phone (a work line, another person) gets its own Twilio number and an entry in the `EXTRA_LINES` setting. See `src/lines.ts`. Extra lines send suspected spam to voicemail unless told otherwise.

## Settings

All in `wrangler.jsonc` under `vars`.

| Setting | What it does |
|---|---|
| `SPAM_WASTER` | `on` keeps spammers talking; anything else hangs up on them |
| `SPAM_LIVE` | `on` uses the live, reactive time-waster |
| `LIVE_MAX_SECONDS`, `LIVE_MONTHLY_MINUTES` | caps for the live time-waster |
| `SPAM_MAX_SECONDS`, `SPAM_MONTHLY_MINUTES` | caps for the scripted one |
| `WALT_VOICE` | ElevenLabs voice ID and model for the live voice, from Twilio's voice list |
| `EXTRA_LINES` | JSON list of additional lines |

## Before you use it

- **Recording laws.** The greeting tells callers the call is recorded. Many places require that everyone on a call consents to recording, so keep that sentence if you change or record the greeting, and check the rules where you live.
- **Privacy.** Call recordings sit in your Twilio account, and transcripts are kept in Cloudflare KV for 90 days. Callers' words are sent to Cloudflare Workers AI and the Claude API for processing.
- **Security.** Every request is checked against Twilio's signature, and the live-voice WebSocket needs a per-call token, so only your own calls can use the endpoints.
- **Caveats.** This is a personal project, not a product. Labels can be wrong, which is why uncertain calls ring you and the spam path has a way back to voicemail.

## Development

```
npm test            # unit tests
npm run typecheck
npm run build-check # bundle without deploying
npm run dev         # local server; copy .dev.vars.example to .dev.vars first
```

The call flow is in `src/app.ts`, the labeling prompt in `src/classify.ts`, the live time-waster in `src/walt.ts` (conversation logic), `src/walt-llm.ts` (its instructions) and `src/relay.ts` (the WebSocket session), and the scripted lines in `src/spam.ts`.
