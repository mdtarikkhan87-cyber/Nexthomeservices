// Sentry error monitoring. Loaded FIRST by server.js, before Express or anything else, because the
// SDK has to patch http / express as they are required.
//
// Optional by design: with no SENTRY_DSN_API the API logs one warning and runs exactly as before.
// (Unlike Twilio / S3 / Paystack, monitoring being absent must never keep the site from booting,
// which is also why a malformed DSN or an SDK failure here is caught rather than thrown.)
//
// What is and is not sent is decided by lib/sentry-scrub.js (and tested in tests/sentrytest.mjs).
// In short: no request bodies, no cookies, no auth / signature headers, no IP, no console output.
require("dotenv").config();

const dsn = (process.env.SENTRY_DSN_API || "").trim();

if (!dsn) {
  console.warn("[sentry] SENTRY_DSN_API is not set: error monitoring is OFF. The API runs normally without it.");
} else {
  try {
    const Sentry = require("@sentry/node");
    const { scrubEvent, scrubBreadcrumb, SAFE_REQUEST_HEADERS, SAFE_QUERY_PARAMS } = require("./lib/sentry-scrub");

    Sentry.init({
      dsn,
      environment: process.env.SENTRY_ENVIRONMENT || process.env.NODE_ENV || "development",
      // Railway sets the commit it deployed; it ties an error to the code that produced it.
      release: process.env.SENTRY_RELEASE || process.env.RAILWAY_GIT_COMMIT_SHA || undefined,
      // SENTRY_DEBUG=1 prints what the SDK does (including Sentry's answer to each send). Troubleshooting only.
      debug: process.env.SENTRY_DEBUG === "1",

      // Errors only. No performance tracing (tracesSampleRate stays unset) and no logs product.

      // Say what may be collected rather than rely on the SDK's generic filtering. Every item here
      // is also enforced a second time in scrubEvent below.
      dataCollection: {
        userInfo: false, // no user object, no IP address
        cookies: false, // the refresh token (nh_refresh) is a cookie
        httpHeaders: { request: { allow: SAFE_REQUEST_HEADERS }, response: false },
        httpBodies: [], // never a request or response body: passwords, OTP codes, ID documents, Paystack payloads
        urlQueryParams: { allow: SAFE_QUERY_PARAMS },
        databaseQueryData: false,
        queues: false,
        stackFrameVariables: false, // never the values of local variables
      },

      integrations: [
        // The SDK's default for an unhandled rejection is to log it and KEEP RUNNING. Node's own
        // default (what this API did before Sentry) is to crash so Railway restarts a clean process.
        // "strict" reports the error and then exits the same way, so monitoring changes nothing.
        Sentry.onUnhandledRejectionIntegration({ mode: "strict" }),
      ],

      // No tracing, so no "sentry-trace" / "baggage" headers on outgoing calls either: they would hand
      // Paystack, Twilio and Brevo our Sentry public key and environment name for nothing.
      tracePropagationTargets: [],

      beforeSend: scrubEvent,
      beforeBreadcrumb: scrubBreadcrumb,
    });
  } catch (err) {
    console.warn("[sentry] Could not start error monitoring; the API runs without it:", err && err.message ? err.message : err);
  }
}
