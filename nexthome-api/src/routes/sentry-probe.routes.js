// POST /__sentry-probe — makes the API fail on purpose with a real Prisma error, so we can prove
// that a production error reaches Sentry (scrubbed) without breaking anything.
//
// OFF unless SENTRY_PROBE_KEY is set (32+ characters). While it is off, the route does not exist
// (the request falls through to the normal 404). While it is on, a request must send the same
// value in the X-Sentry-Probe-Key header, otherwise it also gets the normal 404.
//
// What it does: a read-only SELECT from a table that does not exist. Prisma throws, the error goes
// through the normal Sentry error handler and our catch-all, and the caller gets the usual
// 500 "Something went wrong.". Nothing is written; the process keeps running.
//
// Turn it off again by removing SENTRY_PROBE_KEY (Railway redeploys the service).
const crypto = require("crypto");
const express = require("express");
const prisma = require("../lib/prisma");

const router = express.Router();

const keyMatches = (given) => {
  const expected = (process.env.SENTRY_PROBE_KEY || "").trim();
  if (expected.length < 32 || typeof given !== "string") return false;
  const a = crypto.createHash("sha256").update(given).digest();
  const b = crypto.createHash("sha256").update(expected).digest();
  return crypto.timingSafeEqual(a, b);
};

router.post("/", async (req, res, next) => {
  if (!keyMatches(req.get("x-sentry-probe-key"))) return next(); // normal 404
  await prisma.$queryRawUnsafe("SELECT 1 FROM nexthome_sentry_probe_missing_table");
  res.json({ message: "unexpected: the probe query succeeded" });
});

module.exports = router;
