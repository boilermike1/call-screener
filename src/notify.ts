import type { Env } from "./types";

// Sends a push notification to your phone. Uses Pushover and/or ntfy, whichever
// is configured; with neither, it only writes to the app's log.
export async function notify(env: Env, title: string, message: string): Promise<void> {
  const body = message.slice(0, 1000) || "(no details)";
  const jobs: Promise<unknown>[] = [];

  if (env.PUSHOVER_TOKEN && env.PUSHOVER_USER) {
    jobs.push(
      fetch("https://api.pushover.net/1/messages.json", {
        method: "POST",
        body: new URLSearchParams({
          token: env.PUSHOVER_TOKEN,
          user: env.PUSHOVER_USER,
          title: title.slice(0, 250),
          message: body,
        }),
      }).then((r) => {
        if (!r.ok) console.warn("pushover failed", r.status);
      }),
    );
  }

  if (env.NTFY_URL) {
    jobs.push(
      fetch(env.NTFY_URL, {
        method: "POST",
        headers: { Title: title.replace(/[^\x20-\x7e]/g, "").slice(0, 250) },
        body,
      }).then((r) => {
        if (!r.ok) console.warn("ntfy failed", r.status);
      }),
    );
  }

  if (jobs.length === 0) console.log("notify (no push service set up):", title);
  await Promise.allSettled(jobs);
}
