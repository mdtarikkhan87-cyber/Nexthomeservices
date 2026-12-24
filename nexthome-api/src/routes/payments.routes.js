const express = require("express");
const { body, param, validationResult } = require("express-validator");

const prisma = require("../lib/prisma");
const paystack = require("../lib/paystack");
const { PLANS, DEFAULT_PLAN } = require("../lib/payment-plans");
const {
  createPendingPayment,
  reconcilePending,
  cancelSubscription,
  scheduleDowngrade,
  getSubscriptionOverview,
} = require("../lib/payments");
const { settleExpiredSubscriptions } = require("../lib/subscription-settle");
const { authenticate } = require("../middleware/auth.middleware");

const router = express.Router();

// Every route here is for the signed-in user and only ever shows or starts THEIR payments.
router.use(authenticate);

const notConfigured = (res) => res.status(503).json({ message: "Payments aren't available right now." });

// What a client may see of a payment. Never the Paystack transaction id or failure internals.
const publicPayment = (p) => ({
  reference: p.reference,
  status: p.status,
  amount: p.amount,
  currency: p.currency,
  plan: p.purpose,
  intent: p.intent,
  paidAt: p.paidAt,
  createdAt: p.createdAt,
});

// Plans are bought by accounts that hold the Landlord role: the subscription (and the listing
// allowance it raises) exists for that role today.
async function requireLandlord(req, res, next) {
  const role = await prisma.userRole.findUnique({ where: { userId_role: { userId: req.user.sub, role: "landlord" } }, select: { id: true } });
  if (!role) return res.status(403).json({ message: "Plans are for landlord accounts. Add the Landlord role to your account first." });
  next();
}

// POST /payments/initialize   body: { plan?: "monthly" | "annual" }
// Starts a Paystack transaction for the signed-in user and returns where to send them to pay.
// What it costs is worked out on the server from the account's current subscription (a fresh
// period, or an upgrade credited for the unused part of the current one; lib/billing.js), never
// from the request. The user's email is read from the database, not the request.
router.post(
  "/initialize",
  [body("plan").optional().isString().isIn(Object.keys(PLANS)).withMessage("Unknown plan.")],
  requireLandlord,
  async (req, res) => {
    const errors = validationResult(req);
    if (!errors.isEmpty()) return res.status(400).json({ errors: errors.array() });
    if (!paystack.isConfigured()) return notConfigured(res);
    await settleExpiredSubscriptions({ userId: req.user.sub });

    const planKey = req.body.plan ?? DEFAULT_PLAN;
    const user = await prisma.user.findUnique({ where: { id: req.user.sub }, select: { id: true, email: true } });
    if (!user) return res.status(401).json({ message: "Account no longer exists." });

    const started = await createPendingPayment({ userId: user.id, planKey });
    if (!started.ok) return res.status(409).json({ code: started.code, message: started.message });
    const { payment } = started;
    try {
      const tx = await paystack.initializeTransaction({
        email: user.email,
        amountKobo: payment.amount,
        currency: payment.currency,
        reference: payment.reference,
        callbackUrl: process.env.PAYSTACK_CALLBACK_URL || `${process.env.FRONTEND_URL}/dashboard/subscription`,
        metadata: { plan: planKey, intent: payment.intent },
      });
      res.status(201).json({
        reference: payment.reference,
        authorizationUrl: tx.authorization_url,
        accessCode: tx.access_code,
        // Safe for the browser (needed only to open Paystack's inline popup instead of redirecting).
        publicKey: paystack.publicKey(),
        amount: payment.amount,
        currency: payment.currency,
        plan: planKey,
        intent: payment.intent,
        creditKobo: payment.creditKobo,
      });
    } catch (err) {
      await prisma.payment.updateMany({ where: { id: payment.id, status: "pending" }, data: { status: "failed", failureReason: "initialize_failed" } });
      console.error("[payments] Couldn't start a Paystack transaction:", err?.name === "PaystackError" ? err.message : err?.name || "unexpected error");
      res.status(502).json({ message: "Couldn't start the payment. Please try again." });
    }
  },
);

// GET /payments/subscription — the whole picture for the Subscription page: plan, period, access,
// listing allowance, what cancelling would refund right now, what each plan would cost THIS
// account right now, and the account's refunds.
router.get("/subscription", async (req, res) => {
  res.json(await getSubscriptionOverview(req.user.sub));
});

// POST /payments/subscription/cancel — Terms 5.5: the in-platform cancellation request. Refused for
// annual plans (5.9) and for a plan that has already ended (5.5.1, 5.11).
router.post("/subscription/cancel", async (req, res) => {
  await settleExpiredSubscriptions({ userId: req.user.sub });
  const result = await cancelSubscription(req.user.sub);
  if (!result.ok) return res.status(409).json({ code: result.code, message: result.message });
  res.json({
    outcome: result.outcome,
    message:
      result.outcome === "cancelled"
        ? result.refund
          ? "Your subscription is cancelled. Your refund has been requested; it is usually processed within 7 working days."
          : "Your subscription is cancelled. Nothing is due back to you after the days used and the cancellation fee."
        : "The 3-day cancellation window has closed, so no refund is due. Your plan stays active until it ends and will not renew.",
    accessUntil: result.accessUntil ?? null,
    refund: result.refund,
  });
});

// POST /payments/subscription/downgrade   body: { plan: "free" | <a lower plan> } — Terms 5.6: no
// refund; the lower plan starts when the paid period ends. Refused for annual plans (5.9).
router.post("/subscription/downgrade", [body("plan").isString().isIn(["free", ...Object.keys(PLANS)])], async (req, res) => {
  const errors = validationResult(req);
  if (!errors.isEmpty()) return res.status(400).json({ errors: errors.array() });
  await settleExpiredSubscriptions({ userId: req.user.sub });
  const result = await scheduleDowngrade(req.user.sub, req.body.plan);
  if (!result.ok) return res.status(409).json({ code: result.code, message: result.message });
  res.json({ scheduledPlan: result.targetKey, effectiveAt: result.effectiveAt, refundKobo: 0, message: "No refund is due for the rest of this period. The lower plan starts when it ends." });
});

// GET /payments/:reference — the user's own payment. If it is still pending, this asks Paystack
// directly (a trusted server-to-server call) and applies the answer, so the page the customer
// lands on after paying shows the truth even if the webhook is late or can't reach this server.
// Someone else's reference looks exactly like one that doesn't exist.
router.get("/:reference", [param("reference").isString().isLength({ min: 1, max: 100 })], async (req, res) => {
  const errors = validationResult(req);
  if (!errors.isEmpty()) return res.status(400).json({ errors: errors.array() });
  let payment = await prisma.payment.findFirst({ where: { reference: req.params.reference, userId: req.user.sub } });
  if (!payment) return res.status(404).json({ message: "Payment not found." });
  payment = await reconcilePending(payment);
  await settleExpiredSubscriptions({ userId: req.user.sub });
  res.json(publicPayment(payment));
});

module.exports = router;
