// Helper for sentrytest.mjs (not a suite). Loads the API's real monitoring setup, then crashes on purpose
// with an unhandled promise rejection or an uncaught exception, so the test can see what is reported
// and how the process ends. The message holds an e-mail address to prove it is redacted.
require("../src/instrument");

const mode = process.env.PROBE_MODE;
if (mode === "fetch") {
  // Make one outgoing call (like the API does to Paystack) so the test can see its headers.
  fetch(process.env.PROBE_URL).then(() => process.exit(0), () => process.exit(3));
  return;
}
setTimeout(() => {
  if (mode === "rejection") Promise.reject(new Error("crash probe: unhandled rejection for crash.person@example.com"));
  else throw new Error("crash probe: uncaught exception for crash.person@example.com");
}, 200);
// Keep the process alive long enough for the crash to be what ends it.
setTimeout(() => process.exit(0), 10000);
