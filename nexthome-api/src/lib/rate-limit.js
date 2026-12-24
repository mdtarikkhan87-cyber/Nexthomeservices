const jwt = require("jsonwebtoken");
const { rateLimit, ipKeyGenerator } = require("express-rate-limit");

// Blocked requests get the same JSON error shape as the rest of the API so
// the frontend's request() helper surfaces `message` unchanged.
function limiter({ windowMs, limit, message, ...rest }) {
  return rateLimit({
    windowMs,
    limit,
    standardHeaders: "draft-7",
    legacyHeaders: false,
    message: { message },
    ...rest,
  });
}

const MINUTE = 60 * 1000;

// Whole-API backstop per IP.
const globalLimiter = limiter({
  windowMs: 15 * MINUTE,
  limit: 600,
  message: "Too many requests. Please slow down and try again shortly.",
});

// Brute-force protection for /auth/login. Counts only failed attempts, so a
// user who mistypes twice isn't locked out by their own later successes.
const loginLimiter = limiter({
  windowMs: 15 * MINUTE,
  limit: 10,
  skipSuccessfulRequests: true,
  message: "Too many login attempts. Please try again in 15 minutes.",
});

// POST /auth/delete-account re-checks the password, so it is a password-guessing
// oracle for anyone holding a stolen or leaked access token without the real
// password. Same budget as login: 10 FAILED attempts per 15 minutes.
//
// Keyed by the ACCOUNT when the request carries a valid token, not by IP: the
// whole risk is a thief who has the token, and one who rotates IP addresses would
// otherwise get a fresh budget each time. A request without a valid token falls
// back to its IP (it is refused at authentication before any password check
// anyway).
const deleteAccountLimiter = limiter({
  windowMs: 15 * MINUTE,
  limit: 10,
  skipSuccessfulRequests: true,
  message: "Too many attempts. Please try again in 15 minutes.",
  keyGenerator: (req) => {
    const header = req.headers.authorization;
    if (header && header.startsWith("Bearer ")) {
      try {
        const { sub } = jwt.verify(header.slice("Bearer ".length), process.env.JWT_ACCESS_SECRET);
        if (sub) return `user:${sub}`;
      } catch {
        /* invalid token: fall through to the IP key */
      }
    }
    return ipKeyGenerator(req.ip);
  },
});

// Anything that spends SMS credit or sends email. Keyed by IP, so rotating
// phone numbers no longer gets an attacker unlimited sends past the
// per-phone cooldown. Counts every request, success or not.
const otpSendLimiter = limiter({
  windowMs: 60 * MINUTE,
  limit: 5,
  message: "Too many verification requests. Please try again later.",
});

// Guessing 6-digit codes.
const otpVerifyLimiter = limiter({
  windowMs: 15 * MINUTE,
  limit: 20,
  message: "Too many attempts. Please try again later.",
});

// Account creation, password-reset and other email-sending endpoints.
const authWriteLimiter = limiter({
  windowMs: 60 * MINUTE,
  limit: 20,
  message: "Too many requests. Please try again later.",
});

// Starting a payment calls Paystack and writes a row each time; checking one may call it too.
const paymentsLimiter = limiter({
  windowMs: 15 * MINUTE,
  limit: 60,
  message: "Too many payment requests. Please try again shortly.",
});

module.exports = { globalLimiter, loginLimiter, deleteAccountLimiter, otpSendLimiter, otpVerifyLimiter, authWriteLimiter, paymentsLimiter };
