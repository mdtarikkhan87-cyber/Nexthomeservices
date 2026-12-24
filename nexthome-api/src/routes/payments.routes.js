const express = require("express");
const { body, param, validationResult } = require("express-validator");

const prisma = require("../lib/prisma");
const paystack = require("../lib/paystack");
const { PLANS, DEFAULT_PLAN } = require("../lib/payment-plans");
const { createPendingPayment, reconcilePending, effectiveSubscription } = require("../lib/payments");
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
  paidAt: p.paidAt,
  createdAt: p.createdAt,
});

// POST /payments/initialize   body: { plan?: "placeholder_upgrade" }
// Starts a Paystack transaction for the signed-in user and returns where to send them to pay.
// The price comes from lib/payment-plans.js, never from the request, so a customer cannot
// choose what they pay. The user's email is read from the database, not the request.
router.post("/initialize", [body("plan").optional().isString().isIn(Object.keys(PLANS)).withMessage("Unknown plan.")], async (req, res) => {
  const errors = validationResult(req);
  if (!errors.isEmpty()) return res.status(400).json({ errors: errors.array() });
  if (!paystack.isConfigured()) return notConfigured(res);

  const planKey = req.body.plan ?? DEFAULT_PLAN;
  const user = await prisma.user.findUnique({ where: { id: req.user.sub }, select: { id: true, email: true } });
  if (!user) return res.status(401).json({ message: "Account no longer exists." });

  const payment = await createPendingPayment({ userId: user.id, planKey });
  try {
    const tx = await paystack.initializeTransaction({
      email: user.email,
      amountKobo: payment.amount,
      currency: payment.currency,
      reference: payment.reference,
      callbackUrl: process.env.PAYSTACK_CALLBACK_URL || `${process.env.FRONTEND_URL}/account`,
      metadata: { plan: planKey },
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
    });
  } catch (err) {
    await prisma.payment.updateMany({ where: { id: payment.id, status: "pending" }, data: { status: "failed", failureReason: "initialize_failed" } });
    console.error("[payments] Couldn't start a Paystack transaction:", err?.name === "PaystackError" ? err.message : err?.name || "unexpected error");
    res.status(502).json({ message: "Couldn't start the payment. Please try again." });
  }
});

// GET /payments/subscription — none | active | expired, for the signed-in user.
router.get("/subscription", async (req, res) => {
  const sub = await prisma.subscription.findUnique({ where: { userId: req.user.sub } });
  res.json(effectiveSubscription(sub));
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
  res.json(publicPayment(payment));
});

module.exports = router;
