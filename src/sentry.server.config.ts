// Sentry for the Next.js server (Node.js runtime). Loaded by instrumentation.ts.
import * as Sentry from "@sentry/nextjs";
import { SENTRY_DSN, SENTRY_ENVIRONMENT, sentryCommonOptions } from "@/lib/sentry-scrub";

if (SENTRY_DSN) {
  try {
    Sentry.init({ dsn: SENTRY_DSN, environment: SENTRY_ENVIRONMENT, ...sentryCommonOptions() });
  } catch (err) {
    console.warn("[sentry] Could not start error monitoring on the server; the site runs without it:", err);
  }
} else {
  console.warn("[sentry] NEXT_PUBLIC_SENTRY_DSN_FRONTEND is not set: server-side error monitoring is OFF.");
}
