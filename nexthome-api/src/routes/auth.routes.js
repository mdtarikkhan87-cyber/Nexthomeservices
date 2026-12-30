const crypto = require("crypto");
const express = require("express");
const bcrypt = require("bcrypt");
const jwt = require("jsonwebtoken");
const { body, validationResult } = require("express-validator");

const prisma = require("../lib/prisma");
const { isPreRegistrationDocumentKey } = require("../lib/document-key");
const { removeOldSignupDocuments } = require("../lib/account-purge");
const { settleExpiredSubscriptions } = require("../lib/subscription-settle");
const { COMPANY_DOCUMENTS, parseDateOfBirth, formatDateOnly } = require("../lib/identity");
const { authenticate } = require("../middleware/auth.middleware");
const { sendEmail, buildWelcomeEmailHtml } = require("../lib/email");
const {
  initialRoleState,
  initialSubscriptionState,
  signAccessToken,
  startSession,
} = require("../lib/auth-helpers");
const {
  rotateRefreshToken,
  revokeFamilyByToken,
  revokeAllForUser,
  setRefreshCookie,
  clearRefreshCookie,
  readRefreshCookie,
} = require("../lib/refresh-tokens");
const { ACTOR, publishRoleChange, publishAccountChange } = require("../lib/realtime");
const { GRACE_DAYS, pendingMessage, requestDeletion, cancelDeletion } = require("../lib/account-deletion");

const router = express.Router();

// Every role your frontend's registration screen can submit.
const VALID_ROLES = ["landlord", "tenant_buyer", "service_provider", "advertiser", "service_user"];

// What the signed-in user may be sent about themselves. Secrets never leave
// the server: the password hash, and the mother's maiden name (a recovery
// answer — it is only ever written at registration and never read by the
// client, so there is no reason for it to travel to the browser).
function toPublicUser(user) {
  const { passwordHash: _passwordHash, motherMaidenName: _motherMaidenName, ...safeUser } = user;
  // A DATE column, sent as "YYYY-MM-DD" rather than as a timestamp at midnight UTC.
  return { ...safeUser, dateOfBirth: formatDateOnly(user.dateOfBirth) };
}

// Small helper: if express-validator found problems with the request body,
// respond with them and stop; otherwise let the route handler continue.
function checkValidation(req, res) {
  const errors = validationResult(req);
  if (!errors.isEmpty()) {
    res.status(400).json({ errors: errors.array() });
    return false;
  }
  return true;
}

// -----------------------------------------------------------------------
// POST /auth/register
// Body: { name, email, phone?, password, roles: string[] }
//
// Verification Check (Terms 5.12.4) adds:
//   accountType   "individual" (default) or "company"
//   individual:   dateOfBirth "YYYY-MM-DD", required, at least 18 (Terms 2.3). The
//                 admin compares it with the photo ID; nothing reads the ID by machine.
//   company:      companyName, required. It must match the CAC certificate, which the
//                 admin checks. "name" is then the representative's own name, and
//                 documentUrl is the representative's government ID.
//                 cacCertificateUrl and proofOfAddressUrl are the company's papers.
// -----------------------------------------------------------------------
router.post(
  "/register",
  [
    body("name").isString().isLength({ min: 2 }),
    body("email").isEmail(),
    body("phone").optional().isString(),
    body("password").isString().isLength({ min: 8 }),
    body("motherMaidenName").optional().isString(),
    body("roles").isArray({ min: 1 }),
    body("roles.*").isIn(VALID_ROLES),
    // Both optional and both produced by the pre-registration trust-layer
    // step (pre-register.routes.js) — this endpoint is now the ONE moment a
    // real account gets created, whether or not that step ran. Neither
    // field blocks registration if missing or invalid; they only decide
    // whether phoneVerifiedAt/documentUrl get set immediately below.
    body("phoneVerificationToken").optional().isString(),
    body("documentUrl").optional().isString(),
    body("accountType").optional().isIn(["individual", "company"]),
    body("dateOfBirth").optional({ values: "null" }).isString(),
    body("companyName").optional({ values: "null" }).isString(),
    body("cacCertificateUrl").optional({ values: "null" }).isString(),
    body("proofOfAddressUrl").optional({ values: "null" }).isString(),
  ],
  async (req, res) => {
    if (!checkValidation(req, res)) return;

    const { name, email, phone, password, motherMaidenName, roles, phoneVerificationToken, documentUrl } = req.body;
    const accountType = req.body.accountType || "individual";

    // Basic Trust Layer: every role now goes through phone + document
    // review (extended from the original landlord/service-provider-only
    // scope — see auth-helpers.js initialRoleState), so mother's maiden
    // name and a phone number are required for any registration.
    if (!motherMaidenName) {
      return res.status(400).json({
        message: "Mother's maiden name is required.",
      });
    }
    if (!phone) {
      return res.status(400).json({
        message: "A phone number is required for identity verification.",
      });
    }

    // Verification Check: who is registering. An individual gives a date of birth; a
    // company gives its name (the CAC papers follow, below).
    let dateOfBirth = null;
    let companyName = null;
    if (accountType === "individual") {
      const dob = parseDateOfBirth(req.body.dateOfBirth);
      if (!dob.ok) return res.status(400).json({ message: dob.message });
      dateOfBirth = dob.date;
      if (req.body.companyName || req.body.cacCertificateUrl || req.body.proofOfAddressUrl) {
        return res.status(400).json({ message: "Company details are only for a company registration." });
      }
    } else {
      companyName = typeof req.body.companyName === "string" ? req.body.companyName.trim() : "";
      if (companyName.length < 2 || companyName.length > 150) {
        return res.status(400).json({ message: "Enter the company name exactly as it appears on the CAC certificate." });
      }
    }

    const existingEmail = await prisma.user.findUnique({ where: { email } });
    if (existingEmail) {
      return res.status(409).json({ message: "An account with this email already exists." });
    }

    if (phone) {
      const existingPhone = await prisma.user.findUnique({ where: { phone } });
      if (existingPhone) {
        return res.status(409).json({ message: "An account with this phone number already exists." });
      }
    }

    // A phoneVerificationToken only ever proves ONE thing: this exact phone
    // number completed OTP verification during pre-registration (see
    // pre-register.routes.js). Cross-checking payload.phone against the
    // phone actually being registered stops someone from verifying phone A
    // and reusing that proof to mark a DIFFERENT phone B "verified" here
    // without ever texting B. An invalid/expired/mismatched token never
    // blocks registration outright — it just leaves phoneVerifiedAt unset,
    // same as if the trust-layer step had never run.
    let phoneVerifiedAt = null;
    if (phoneVerificationToken) {
      try {
        const payload = jwt.verify(phoneVerificationToken, process.env.JWT_ACCESS_SECRET);
        if (payload.purpose === "phone_verification" && payload.phone === phone) {
          phoneVerifiedAt = new Date();
        }
      } catch {
        // Invalid or expired — phone just stays unverified.
      }
    }

    // A document key sent with registration must be one this phone number's
    // pre-registration upload produced (documents/pending-<hash of the verified
    // phone>/...). If the phone could not be verified (e.g. the verification
    // token expired) the document is simply not attached and can be submitted
    // again from the account page; a verified phone with someone else's key is
    // refused outright.
    let acceptedDocumentUrl = documentUrl;
    if (documentUrl) {
      if (!phoneVerifiedAt) {
        acceptedDocumentUrl = undefined;
      } else if (!isPreRegistrationDocumentKey(documentUrl, phone)) {
        return res.status(400).json({ message: "That document wasn't uploaded for this phone number. Please upload it again." });
      }
    }

    // A company's two papers follow the same rule as the ID above: they must come from
    // this phone number's own signup folder, and only a verified phone attaches them.
    // Three different files, so one upload can't stand in for all three.
    const companyDocuments = [];
    if (accountType === "company") {
      const urls = [documentUrl, ...COMPANY_DOCUMENTS.map((d) => req.body[d.field])].filter(Boolean);
      if (new Set(urls).size !== urls.length) {
        return res.status(400).json({ message: "The ID, the CAC certificate and the proof of address must be three different files." });
      }
      for (const doc of COMPANY_DOCUMENTS) {
        const url = req.body[doc.field];
        if (!url || !phoneVerifiedAt) continue;
        if (!isPreRegistrationDocumentKey(url, phone)) {
          return res.status(400).json({ message: `The ${doc.label} wasn't uploaded for this phone number. Please upload it again.` });
        }
        companyDocuments.push({ kind: doc.kind, documentUrl: url });
      }
    }

    const passwordHash = await bcrypt.hash(password, 10);
    const uniqueRoles = Array.from(new Set(roles));

    const user = await prisma.user.create({
      data: {
        name,
        email,
        phone,
        passwordHash,
        motherMaidenName,
        phoneVerifiedAt,
        accountType,
        dateOfBirth,
        companyName,
        documents: companyDocuments.length > 0 ? { create: companyDocuments } : undefined,
        roles: {
          create: uniqueRoles.map((role) => {
            // VALID_ROLES doubles as "roles needing trust-layer review" —
            // every one of them does today (trust.routes.js's own
            // ROLES_NEEDING_TRUST_LAYER is the identical four), so a
            // documentUrl submitted for ANY selected role moves it straight
            // to pending_admin_document_review at creation instead of the
            // separate authenticated POST /trust/roles/:role/document call
            // this used to require after the account already existed.
            const needsReview = acceptedDocumentUrl && VALID_ROLES.includes(role);
            return {
              role,
              state: needsReview ? "pending_admin_document_review" : initialRoleState(role),
              subscriptionState: initialSubscriptionState(role),
              documentUrl: needsReview ? acceptedDocumentUrl : undefined,
              documentSubmittedAt: needsReview ? new Date() : undefined,
            };
          }),
        },
      },
      include: { roles: true },
    });

    // Fire the email verification link immediately on registration — don't
    // block the response on it (verification isn't required to use the
    // account, per PRD; it's tracked separately via emailVerifiedAt).
    const rawToken = crypto.randomBytes(32).toString("hex");
    prisma.emailVerificationToken
      .create({
        data: {
          userId: user.id,
          tokenHash: crypto.createHash("sha256").update(rawToken).digest("hex"),
          expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000),
        },
      })
      .then(() => {
        const verifyUrl = `${process.env.FRONTEND_URL}/verify-email?token=${rawToken}`;
        // One email doing both jobs — the warm welcome moment AND the
        // verification link — rather than two emails landing seconds apart.
        return sendEmail({
          to: user.email,
          subject: "Welcome to NextHome! 🎉",
          html: buildWelcomeEmailHtml({ name: user.name, roles: uniqueRoles, verifyUrl }),
        });
      })
      .catch((err) => console.error("Failed to send verification email:", err));

    const session = await startSession(res, { userId: user.id, email: user.email, roles: uniqueRoles, isAdmin: user.isAdmin });
    res.status(201).json(session);
  },
);

// -----------------------------------------------------------------------
// POST /auth/login
// Body: { email, password }
// -----------------------------------------------------------------------
router.post(
  "/login",
  [body("email").isEmail(), body("password").isString().isLength({ min: 1 })],
  async (req, res) => {
    if (!checkValidation(req, res)) return;

    const { email, password } = req.body;

    // A paid period that has run out ends access (no free tier) before the roles are read.
    await settleExpiredSubscriptions();
    const user = await prisma.user.findUnique({
      where: { email },
      include: { roles: true },
    });

    // Same error for "no such user" and "wrong password" — never reveal
    // which one it was, or you've handed an attacker a way to check which
    // emails are registered.
    if (!user) {
      return res.status(401).json({ message: "Invalid email or password." });
    }

    const passwordMatches = await bcrypt.compare(password, user.passwordHash);
    if (!passwordMatches) {
      return res.status(401).json({ message: "Invalid email or password." });
    }

    const roleNames = user.roles.map((r) => r.role);
    const session = await startSession(res, { userId: user.id, email: user.email, roles: roleNames, isAdmin: user.isAdmin });
    res.json(session);
  },
);

// -----------------------------------------------------------------------
// POST /auth/refresh
// No body — the refresh token arrives in the httpOnly `nh_refresh` cookie.
// Rotates: the presented token is revoked and a new one set in its place.
// Replaying an already-rotated token revokes the whole session family.
// -----------------------------------------------------------------------
router.post("/refresh", async (req, res) => {
  const presented = readRefreshCookie(req);
  if (!presented) {
    return res.status(401).json({ message: "No refresh token." });
  }

  const rotated = await rotateRefreshToken(presented);
  if (!rotated) {
    clearRefreshCookie(res);
    return res.status(401).json({ message: "Invalid or expired refresh token." });
  }

  // Re-fetch roles rather than trusting stale claims, in case a role was
  // added/changed since the last token was issued.
  await settleExpiredSubscriptions({ userId: rotated.userId });
  const user = await prisma.user.findUnique({
    where: { id: rotated.userId },
    include: { roles: true },
  });
  if (!user) {
    clearRefreshCookie(res);
    return res.status(401).json({ message: "Account no longer exists." });
  }

  setRefreshCookie(res, rotated.raw);
  const roleNames = user.roles.map((r) => r.role);
  res.json({ accessToken: signAccessToken({ userId: user.id, email: user.email, roles: roleNames, isAdmin: user.isAdmin }) });
});

// -----------------------------------------------------------------------
// POST /auth/logout
// Revokes the refresh token's whole family server-side and clears the
// cookie. Always 204 — logging out must never fail from the user's side,
// even with a missing/expired/unknown cookie.
// -----------------------------------------------------------------------
router.post("/logout", async (req, res) => {
  const presented = readRefreshCookie(req);
  if (presented) {
    try {
      await revokeFamilyByToken(presented);
    } catch (err) {
      console.error("Failed to revoke refresh token on logout:", err);
    }
  }
  clearRefreshCookie(res);
  res.sendStatus(204);
});

// -----------------------------------------------------------------------
// GET /auth/me — requires "Authorization: Bearer <accessToken>" header
// -----------------------------------------------------------------------
router.get("/me", authenticate, async (req, res) => {
  await settleExpiredSubscriptions({ userId: req.user.sub });
  const user = await prisma.user.findUnique({
    where: { id: req.user.sub },
    include: { roles: true },
  });
  if (!user) {
    return res.status(401).json({ message: "Account no longer exists." });
  }
  res.json(toPublicUser(user));
});

// -----------------------------------------------------------------------
// PATCH /auth/me — update the signed-in user's own name and/or phone.
// Body: { name?, phone? }
//
// Email is deliberately NOT editable here: it is the login identity and the
// target of email verification, so changing it needs its own re-verification
// flow rather than a silent field edit — a request that includes it is
// rejected with a clear message instead of being ignored.
//
// The name is locked once any role is verified (409): it is what an admin checked against the ID.
//
// Changing the phone clears phoneVerifiedAt (the new number is unproven). A
// code texted to the OLD number can't verify the new one: Twilio Verify keys
// every verification by phone number, and /trust/phone/verify-otp always checks
// against the number currently on the account.
// -----------------------------------------------------------------------
router.patch(
  "/me",
  authenticate,
  [
    body("name").optional().isString().trim().isLength({ min: 2, max: 100 }),
    body("phone").optional().isString().matches(/^\+[1-9]\d{6,14}$/).withMessage("Enter the phone number in international format, e.g. +2348012345678."),
  ],
  async (req, res) => {
    if (!checkValidation(req, res)) return;

    if (req.body.email !== undefined) {
      return res.status(400).json({
        message: "Your email address can't be changed here — it's your login and is tied to verification.",
      });
    }

    const { name, phone } = req.body;
    if (name === undefined && phone === undefined) {
      return res.status(400).json({ message: "Nothing to update." });
    }

    const existing = await prisma.user.findUnique({ where: { id: req.user.sub } });
    if (!existing) {
      return res.status(401).json({ message: "Account no longer exists." });
    }

    const data = {};
    if (name !== undefined && name !== existing.name) {
      // Verification Check: once a role is verified, the name on the account is the name an
      // admin compared with the ID, so it is locked, the same rule (and the same moment) as the
      // date of birth (routes/trust.routes.js). Sending the same name is not a change.
      const verified = await prisma.userRole.count({ where: { userId: existing.id, state: "role_verified" } });
      if (verified > 0) {
        return res.status(409).json({
          message: "Your name has already been checked against your ID, so it can't be changed here. Contact support.",
        });
      }
      data.name = name;
    }

    const phoneChanged = phone !== undefined && phone !== existing.phone;
    if (phoneChanged) {
      const taken = await prisma.user.findUnique({ where: { phone } });
      if (taken && taken.id !== existing.id) {
        return res.status(409).json({ message: "An account with this phone number already exists." });
      }
      data.phone = phone;
      data.phoneVerifiedAt = null;
    }

    // The old number leaves the account here, so the signup (pre-registration) OTP rows that
    // tie it to this person go with it, in the same transaction. Nothing records the old
    // number once it is replaced, so the account purge could never find these later. While
    // the account held the number nobody else could request a code for it (send-otp refuses
    // a registered phone), so every row for it is this person's own signup.
    const user = await prisma.$transaction(async (tx) => {
      if (phoneChanged) {
        const oldNumbers = [...new Set([existing.phone, existing.phone?.trim()].filter(Boolean))];
        if (oldNumbers.length > 0) await tx.preRegistrationOtp.deleteMany({ where: { phone: { in: oldNumbers } } });
      }
      return tx.user.update({ where: { id: existing.id }, data, include: { roles: true } });
    });

    // After the change is committed: the old number's signup upload folder in storage. Best effort
    // (it never throws and the phone change stands if it fails); files a role still points at are kept.
    if (phoneChanged && existing.phone) await removeOldSignupDocuments(existing.phone);

    // Keep the user's other tabs (and the header's name/email) in step.
    publishAccountChange(user.id, {
      name: user.name,
      phone: user.phone,
      phoneVerified: Boolean(user.phoneVerifiedAt),
    });

    res.json(toPublicUser(user));
  },
);

// -----------------------------------------------------------------------
// POST /auth/roles — the "Add a Role" flow from /account.
// Requires "Authorization: Bearer <accessToken>" header.
// Body: { role: string }
// -----------------------------------------------------------------------
router.post(
  "/roles",
  authenticate,
  [body("role").isIn(VALID_ROLES)],
  async (req, res) => {
    if (!checkValidation(req, res)) return;

    const { role } = req.body;
    const userId = req.user.sub;

    const result = await prisma.userRole.upsert({
      where: { userId_role: { userId, role } },
      create: {
        userId,
        role,
        state: initialRoleState(role),
        subscriptionState: initialSubscriptionState(role),
      },
      // If they already held this role, adding it again is a no-op rather
      // than resetting their verification progress.
      update: {},
    });

    publishRoleChange(userId, result, ACTOR.SELF);

    res.json(result);
  },
);

// -----------------------------------------------------------------------
// POST /auth/forgot-password
// Body: { email }
// Always responds the same way regardless of whether the email is
// registered — unlike /auth/register's 409, a password-reset endpoint is
// exactly the kind of place account enumeration matters, so this never
// reveals which emails exist.
// -----------------------------------------------------------------------
router.post(
  "/forgot-password",
  [body("email").isEmail()],
  async (req, res) => {
    if (!checkValidation(req, res)) return;

    const { email } = req.body;
    const user = await prisma.user.findUnique({ where: { email } });

    if (user) {
      const rawToken = crypto.randomBytes(32).toString("hex");
      await prisma.passwordResetToken.create({
        data: {
          userId: user.id,
          tokenHash: crypto.createHash("sha256").update(rawToken).digest("hex"),
          expiresAt: new Date(Date.now() + 60 * 60 * 1000), // 1 hour
        },
      });

      const resetUrl = `${process.env.FRONTEND_URL}/reset-password?token=${rawToken}`;
      sendEmail({
        to: user.email,
        subject: "Reset your NextHome password",
        html: `<p>Hi ${user.name},</p><p>Click below to set a new password. This link expires in 1 hour.</p><p><a href="${resetUrl}">${resetUrl}</a></p><p>If you didn't request this, you can ignore this email.</p>`,
      }).catch((err) => console.error("Failed to send password reset email:", err));
    }

    res.json({ message: "If an account exists for that email, a reset link has been sent." });
  },
);

// -----------------------------------------------------------------------
// POST /auth/reset-password
// Body: { token, password }
// -----------------------------------------------------------------------
router.post(
  "/reset-password",
  [body("token").isString().notEmpty(), body("password").isString().isLength({ min: 8 })],
  async (req, res) => {
    if (!checkValidation(req, res)) return;

    const { token, password } = req.body;
    const tokenHash = crypto.createHash("sha256").update(token).digest("hex");

    const record = await prisma.passwordResetToken.findFirst({
      where: { tokenHash, consumedAt: null, expiresAt: { gt: new Date() } },
    });
    if (!record) {
      return res.status(400).json({ message: "This reset link is invalid or has expired." });
    }

    const passwordHash = await bcrypt.hash(password, 10);
    await prisma.$transaction([
      prisma.user.update({ where: { id: record.userId }, data: { passwordHash } }),
      prisma.passwordResetToken.update({ where: { id: record.id }, data: { consumedAt: new Date() } }),
    ]);
    // A password reset is the "I think someone else has my account" path —
    // kill every session that existed before it.
    await revokeAllForUser(record.userId);

    res.json({ message: "Password reset. You can now log in with your new password." });
  },
);

// -----------------------------------------------------------------------
// POST /auth/delete-account — ask to delete the signed-in account.
// Body: { password }
//
// A soft delete: nothing is removed now. The account's listings, services and
// ads are unpublished immediately, every session is signed out, and the account
// is scheduled for a purge GRACE_DAYS from now (lib/account-deletion.js). The
// owner can log in during that time to cancel.
//
// The password is re-checked here even though the caller is signed in: an access
// token alone (a borrowed phone, a leaked token) must not be enough to start
// this. The route has its own brute-force limit (see app.js / lib/rate-limit.js).
// A wrong password is a 403, NOT a 401: the frontend treats a 401 as "token
// expired" and would silently refresh and retry it, guessing twice.
// -----------------------------------------------------------------------
router.post(
  "/delete-account",
  authenticate,
  [body("password").isString().isLength({ min: 1, max: 200 })],
  async (req, res) => {
    if (!checkValidation(req, res)) return;

    const user = await prisma.user.findUnique({ where: { id: req.user.sub } });
    if (!user || user.anonymizedAt) {
      return res.status(401).json({ message: "Account no longer exists." });
    }
    // Admin accounts are provisioned by hand and hold review/audit history; they
    // are never removed through this flow.
    if (user.isAdmin) {
      return res.status(403).json({ message: "Admin accounts can't be deleted here." });
    }
    if (user.deletionRequestedAt) {
      return res.status(409).json({ message: pendingMessage(user.deletionScheduledFor), deletionScheduledFor: user.deletionScheduledFor });
    }

    const passwordMatches = await bcrypt.compare(req.body.password, user.passwordHash);
    if (!passwordMatches) {
      return res.status(403).json({ code: "INVALID_PASSWORD", message: "That password is incorrect." });
    }

    const { deletionScheduledFor } = await requestDeletion(user.id);
    res.json({ deletionScheduledFor, graceDays: GRACE_DAYS });
  },
);

// -----------------------------------------------------------------------
// POST /auth/cancel-deletion — undo a deletion request during the grace period.
// Allowed for an account that is pending deletion (see
// middleware/restrict-pending-deletion.js). It restores the account but NOT its
// content: the listings, services and ads stay unpublished until the owner
// publishes each one again.
// -----------------------------------------------------------------------
router.post("/cancel-deletion", authenticate, async (req, res) => {
  const outcome = await cancelDeletion(req.user.sub);
  if (outcome === "not-pending") {
    return res.status(409).json({ message: "This account isn't scheduled for deletion." });
  }
  if (outcome === "grace-over") {
    return res.status(409).json({ message: "The cancellation period has ended, so this account can no longer be restored." });
  }
  const user = await prisma.user.findUnique({ where: { id: req.user.sub }, include: { roles: true } });
  res.json(toPublicUser(user));
});

module.exports = router;