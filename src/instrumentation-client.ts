// Sentry in the browser. Next.js runs this file before the app's own code on every page.
//
// Errors only. Session Replay is deliberately NOT enabled: it records the page, and this site has
// identity-verification (date of birth, mother's maiden name, ID documents) and payment screens.
// Error events carry no form values; what they do carry is scrubbed by lib/sentry-scrub.ts.
import * as Sentry from "@sentry/nextjs";
import { SENTRY_DSN, SENTRY_ENVIRONMENT, sentryCommonOptions } from "@/lib/sentry-scrub";

if (SENTRY_DSN) {
  try {
    Sentry.init({ dsn: SENTRY_DSN, environment: SENTRY_ENVIRONMENT, ...sentryCommonOptions() });
  } catch {
    /* monitoring must never break a page */
  }
}
