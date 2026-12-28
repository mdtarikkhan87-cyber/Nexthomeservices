// Sentry for the edge runtime. Nothing in this app runs on the edge today (no proxy/middleware, no
// edge routes); this exists so anything added there later is covered the same way.
import * as Sentry from "@sentry/nextjs";
import { SENTRY_DSN, SENTRY_ENVIRONMENT, sentryCommonOptions } from "@/lib/sentry-scrub";

if (SENTRY_DSN) {
  try {
    Sentry.init({ dsn: SENTRY_DSN, environment: SENTRY_ENVIRONMENT, ...sentryCommonOptions() });
  } catch {
    /* monitoring must never stop the site */
  }
}
