// Report an error that a route handled itself.
//
// Most failures never need this: an error that escapes a handler reaches the Express error handler,
// and Sentry's handler (registered in app.js) reports it. But several routes catch an error on
// purpose so they can answer with their own message (the webhook, payments, admin screens), and
// those errors would otherwise be seen only in Railway's log. Call this from such a catch.
//
// Safe everywhere: with Sentry not initialised (no SENTRY_DSN_API, tests, scripts) it does nothing,
// and it can never throw into the request that called it. What is sent is scrubbed by
// lib/sentry-scrub.js like any other event.
const Sentry = require("@sentry/node");

function captureError(err, area) {
  try {
    Sentry.captureException(err, area ? { tags: { area } } : undefined);
  } catch {
    /* monitoring must never break the request */
  }
}

module.exports = { captureError };
