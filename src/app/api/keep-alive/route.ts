import * as Sentry from "@sentry/nextjs";
import { handleKeepAlive, keepAliveDepsFromEnv } from "@/lib/keepalive";

// PRD §5: called once a day by Vercel Cron (vercel.json) and by the GitHub
// Action in .github/workflows/keep-alive.yml, about 12 hours apart.
export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export function GET(request: Request) {
  return handleKeepAlive(request, {
    secret: process.env.CRON_SECRET,
    deps: keepAliveDepsFromEnv,
    async report(error) {
      // A failed day is never silent: Sentry gets it with the step's name.
      Sentry.captureException(error, { tags: { keepalive: error.step } });
      await Sentry.flush(2000);
    },
  });
}
