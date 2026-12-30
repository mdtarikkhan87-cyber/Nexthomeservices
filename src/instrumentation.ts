import * as Sentry from "@sentry/nextjs";

// Next.js calls register() once when a server instance starts. Sentry is optional: with no
// NEXT_PUBLIC_SENTRY_DSN_FRONTEND the site runs exactly as before (the configs below just warn).
export async function register() {
  if (process.env.NEXT_RUNTIME === "nodejs") await import("./sentry.server.config");
  if (process.env.NEXT_RUNTIME === "edge") await import("./sentry.edge.config");
}

// Errors thrown while rendering on the server (server components, route handlers) are reported
// from here; the event goes through the same scrubbing as everything else (lib/sentry-scrub.ts).
export const onRequestError = Sentry.captureRequestError;
