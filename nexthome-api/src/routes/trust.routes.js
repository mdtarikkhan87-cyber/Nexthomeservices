const crypto = require("crypto");
const express = require("express");
const { body, query, validationResult } = require("express-validator");

const prisma = require("../lib/prisma");
const { isOwnDocumentKey } = require("../lib/document-key");
const { COMPANY_DOCUMENTS, parseDateOfBirth } = require("../lib/identity");
const { authenticate } = require("../middleware/auth.middleware");
const { startVerification, checkVerification, respondWithVerifyError } = require("../lib/twilio");
const { sendEmail } = require("../lib/email");
const { ACTOR, publishRoleChange, publishAccountChange, publishAdminQueueChange } = require("../lib/realtime");

const router = express.Router();

const EMAIL_TOKEN_TTL_HOURS = 24;
const ROLES_NEEDING_TRUST_LAYER = ["landlord", "tenant_buyer", "service_provider", "advertiser", "service_user"];

function checkValidation(req, res) {
  const errors = validationResult(req);
  if (!errors.isEmpty()) {
    res.status(400).json({ errors: errors.array() });
    return false;
  }
  return true;
}

function hashValue(value) {
  return crypto.createHash("sha256").update(value).digest("hex");
}

// -----------------------------------------------------------------------
// POST /trust/phone/send-otp
// Texts a verification code (Twilio Verify) to the signed-in user's own phone
// number — always the one on their account, never one supplied by the client.
// Limits: the per-IP limiter in app.js, plus Twilio's own per-number limits
// (surfaced as 429s by lib/twilio.js).
// -----------------------------------------------------------------------
router.post("/phone/send-otp", authenticate, async (req, res) => {
  const user = await prisma.user.findUnique({ where: { id: req.user.sub } });
  if (!user) return res.status(401).json({ message: "Account not found." });
  if (!user.phone) {
    return res.status(400).json({ message: "No phone number on file for this account." });
  }
  if (user.phoneVerifiedAt) {
    return res.status(400).json({ message: "Phone is already verified." });
  }

  try {
    await startVerification(user.phone);
  } catch (err) {
    return respondWithVerifyError(res, err);
  }
  res.json({ sent: true });
});

// -----------------------------------------------------------------------
// POST /trust/phone/verify-otp
// Body: { code }
// Checks the code with Twilio against the account's own phone number and, only
// if Twilio approves it, marks that phone verified. Twilio keys a verification
// by number, so a code texted to a previous number can never verify a new one.
// -----------------------------------------------------------------------
router.post(
  "/phone/verify-otp",
  authenticate,
  [body("code").isString()],
  async (req, res) => {
    if (!checkValidation(req, res)) return;
    if (!/^\d{6}$/.test(String(req.body.code))) {
      return res.status(400).json({ message: "Enter the 6-digit code we texted you." });
    }

    const user = await prisma.user.findUnique({ where: { id: req.user.sub } });
    if (!user) return res.status(401).json({ message: "Account not found." });
    if (!user.phone) {
      return res.status(400).json({ message: "No phone number on file for this account." });
    }
    if (user.phoneVerifiedAt) return res.json({ verified: true });

    let approved;
    try {
      approved = await checkVerification(user.phone, req.body.code);
    } catch (err) {
      return respondWithVerifyError(res, err);
    }
    if (!approved) return res.status(400).json({ message: "Incorrect code." });

    await prisma.user.update({ where: { id: user.id }, data: { phoneVerifiedAt: new Date() } });
    publishAccountChange(user.id, { phoneVerified: true });
    res.json({ verified: true });
  },
);

// -----------------------------------------------------------------------
// POST /trust/email/send-verification
// -----------------------------------------------------------------------
router.post("/email/send-verification", authenticate, async (req, res) => {
  const user = await prisma.user.findUnique({ where: { id: req.user.sub } });
  if (!user) return res.status(401).json({ message: "Account not found." });
  if (user.emailVerifiedAt) {
    return res.status(400).json({ message: "Email is already verified." });
  }

  const rawToken = crypto.randomBytes(32).toString("hex");
  await prisma.emailVerificationToken.create({
    data: {
      userId: user.id,
      tokenHash: hashValue(rawToken),
      expiresAt: new Date(Date.now() + EMAIL_TOKEN_TTL_HOURS * 60 * 60 * 1000),
    },
  });

  const verifyUrl = `${process.env.FRONTEND_URL}/verify-email?token=${rawToken}`;
  await sendEmail({
    to: user.email,
    subject: "Verify your NextHome email address",
    html: `<p>Hi ${user.name},</p><p>Click below to verify your email:</p><p><a href="${verifyUrl}">${verifyUrl}</a></p><p>This link expires in ${EMAIL_TOKEN_TTL_HOURS} hours.</p>`,
  });

  res.json({ sent: true });
});

// -----------------------------------------------------------------------
// GET /trust/email/verify?token=...
// Public — the link itself, clicked from an email, IS the credential.
// -----------------------------------------------------------------------
router.get("/email/verify", [query("token").isString().notEmpty()], async (req, res) => {
  if (!checkValidation(req, res)) return;

  const tokenHash = hashValue(req.query.token);
  const record = await prisma.emailVerificationToken.findFirst({
    where: { tokenHash, consumedAt: null, expiresAt: { gt: new Date() } },
  });

  if (!record) {
    return res.status(400).json({ message: "This verification link is invalid or has expired." });
  }

  await prisma.$transaction([
    prisma.emailVerificationToken.update({ where: { id: record.id }, data: { consumedAt: new Date() } }),
    prisma.user.update({ where: { id: record.userId }, data: { emailVerifiedAt: new Date() } }),
  ]);

  // The link is usually opened in a different tab or on a different device
  // from the one the account page is open on — this is what flips its
  // "Email not verified" badge without a refresh.
  publishAccountChange(record.userId, { emailVerified: true });
  res.json({ verified: true });
});

// -----------------------------------------------------------------------
// POST /trust/roles/:role/document
// Body: { documentUrl }  (the frontend already uploaded to S3 via
// /uploads/presign and is now telling us where it landed)
// Moves that role from "role_added" into "pending_admin_document_review" —
// an admin approving it later (Admin panel, next phase) moves it to
// "role_verified".
//
// Verification Check (Terms 5.12.4) adds, depending on the account:
//   individual   dateOfBirth "YYYY-MM-DD": required when the account has none (accounts
//                from before this check), optional otherwise. It can be corrected while
//                nothing on the account is verified; once a role is verified and a date
//                is on file it is locked, because that is what the admin compared with
//                the ID.
//   company      cacCertificateUrl and proofOfAddressUrl, both required every time (the
//                ID is documentUrl). They replace the ones on file.
// -----------------------------------------------------------------------
router.post(
  "/roles/:role/document",
  authenticate,
  [
    body("documentUrl").isString().notEmpty(),
    body("dateOfBirth").optional({ values: "null" }).isString(),
    body("cacCertificateUrl").optional({ values: "null" }).isString(),
    body("proofOfAddressUrl").optional({ values: "null" }).isString(),
  ],
  async (req, res) => {
    if (!checkValidation(req, res)) return;

    const { role } = req.params;
    if (!ROLES_NEEDING_TRUST_LAYER.includes(role)) {
      return res.status(400).json({ message: "This role doesn't require document review." });
    }

    // The reported key must be one this account uploaded itself
    // (documents/<own id>/...). Otherwise someone could point their role at
    // another user's document, or any other object, and have an admin review it
    // as theirs.
    if (!isOwnDocumentKey(req.body.documentUrl, req.user.sub)) {
      return res.status(400).json({ message: "That document wasn't uploaded by your account. Please upload it again." });
    }

    const userRole = await prisma.userRole.findUnique({
      where: { userId_role: { userId: req.user.sub, role } },
    });
    if (!userRole) {
      return res.status(404).json({ message: "You don't hold this role." });
    }

    const account = await prisma.user.findUnique({
      where: { id: req.user.sub },
      select: { accountType: true, dateOfBirth: true, documents: true, roles: { select: { state: true } } },
    });
    if (!account) return res.status(401).json({ message: "Account not found." });

    // Who is verifying: an individual's date of birth, or a company's two papers.
    let dateOfBirthUpdate;
    const companyDocuments = [];
    if (account.accountType === "individual") {
      if (req.body.dateOfBirth) {
        const dob = parseDateOfBirth(req.body.dateOfBirth);
        if (!dob.ok) return res.status(400).json({ message: dob.message });
        const changed = !account.dateOfBirth || account.dateOfBirth.getTime() !== dob.date.getTime();
        // Only a date that is ALREADY on file is locked by verification; an account verified
        // before this check has none, and may give one.
        if (changed && account.dateOfBirth && account.roles.some((r) => r.state === "role_verified")) {
          return res.status(409).json({ message: "Your date of birth has already been checked against your ID, so it can't be changed here. Contact support." });
        }
        if (changed) dateOfBirthUpdate = dob.date;
      } else if (!account.dateOfBirth) {
        return res.status(400).json({ message: "Enter your date of birth: our team compares it with your ID." });
      }
    } else {
      const urls = [req.body.documentUrl];
      for (const doc of COMPANY_DOCUMENTS) {
        const url = req.body[doc.field];
        if (!url) return res.status(400).json({ message: `The ${doc.label} is required for a company registration.` });
        if (!isOwnDocumentKey(url, req.user.sub)) {
          return res.status(400).json({ message: `The ${doc.label} wasn't uploaded by your account. Please upload it again.` });
        }
        urls.push(url);
        companyDocuments.push({ kind: doc.kind, documentUrl: url });
      }
      if (new Set(urls).size !== urls.length) {
        return res.status(400).json({ message: "The ID, the CAC certificate and the proof of address must be three different files." });
      }
    }

    // A verified role that REPLACES its document goes back into review, like a
    // new submission: what an admin approved is no longer what is on file, so
    // the verified status can't be kept with an unreviewed document. Sending
    // the very same document again is not a change and leaves it verified.
    // The same goes for the company's papers.
    const companyPapersChanged = companyDocuments.some((d) => account.documents.find((e) => e.kind === d.kind)?.documentUrl !== d.documentUrl);
    const replacedWhileVerified = userRole.state === "role_verified" && (userRole.documentUrl !== req.body.documentUrl || companyPapersChanged);
    const userId = req.user.sub;
    const [updated] = await prisma.$transaction([
      prisma.userRole.update({
        where: { id: userRole.id },
        data: {
          documentUrl: req.body.documentUrl,
          documentSubmittedAt: new Date(),
          state: userRole.state === "role_verified" && !replacedWhileVerified ? "role_verified" : "pending_admin_document_review",
        },
      }),
      ...companyDocuments.map((d) =>
        prisma.userDocument.upsert({
          where: { userId_kind: { userId, kind: d.kind } },
          create: { userId, ...d },
          update: { documentUrl: d.documentUrl, submittedAt: new Date() },
        }),
      ),
      ...(dateOfBirthUpdate ? [prisma.user.update({ where: { id: userId }, data: { dateOfBirth: dateOfBirthUpdate } })] : []),
    ]);

    // Committed: the user's other tabs show "documents under review", and an
    // admin with the review queue open sees the new submission appear.
    publishRoleChange(req.user.sub, updated, ACTOR.SELF);
    publishAdminQueueChange("user-role");

    res.json(updated);
  },
);

module.exports = router;