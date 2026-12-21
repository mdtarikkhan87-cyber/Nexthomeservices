const jwt = require("jsonwebtoken");
const prisma = require("../lib/prisma");
const { pendingMessage } = require("../lib/account-deletion");

// An account that has asked to be deleted can do exactly four things: see its
// own record (so the app can show the "scheduled for deletion" screen), cancel
// the deletion, refresh its session, and log out. Everything else is refused
// with a machine-readable code, which the frontend turns into that same screen
// instead of an error.
//
// It runs for EVERY request that carries a valid bearer token, before any route
// (see app.js), and reads the state from the database, never from the token:
// the 15-minute access token a user held when they asked to delete would
// otherwise keep working for up to 15 minutes. A request with no token, or an
// invalid one, passes straight through: the route's own authentication deals
// with it, and public pages keep working for visitors.
const ALLOWED = new Set(["GET /auth/me", "POST /auth/cancel-deletion", "POST /auth/logout", "POST /auth/refresh"]);

async function restrictPendingDeletion(req, res, next) {
  const header = req.headers.authorization;
  if (!header || !header.startsWith("Bearer ")) return next();

  let payload;
  try {
    payload = jwt.verify(header.slice("Bearer ".length), process.env.JWT_ACCESS_SECRET);
  } catch {
    return next();
  }

  try {
    const user = await prisma.user.findUnique({
      where: { id: payload.sub },
      select: { deletionRequestedAt: true, deletionScheduledFor: true, anonymizedAt: true },
    });
    if (!user) return next();

    // Already purged: the account no longer exists as far as a token goes.
    if (user.anonymizedAt) return res.status(401).json({ message: "Account no longer exists." });
    if (!user.deletionRequestedAt) return next();

    const path = req.originalUrl.split("?")[0].replace(/\/+$/, "");
    if (ALLOWED.has(`${req.method} ${path}`)) return next();

    return res.status(403).json({
      code: "ACCOUNT_PENDING_DELETION",
      message: pendingMessage(user.deletionScheduledFor),
      deletionScheduledFor: user.deletionScheduledFor,
    });
  } catch (err) {
    next(err);
  }
}

module.exports = { restrictPendingDeletion };
