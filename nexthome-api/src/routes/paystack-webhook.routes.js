const express = require("express");

const paystack = require("../lib/paystack");
const { captureError } = require("../lib/monitoring");
const { applyTransaction, applyRefundEvent } = require("../lib/payments");

const router = express.Router();

// POST /webhooks/paystack — Paystack tells us what happened to a payment.
//
// Mounted in app.js BEFORE express.json(): the signature is computed over the EXACT bytes
// Paystack sent, so the body must reach this handler unparsed (a Buffer). Re-serialising a
// parsed object would not reproduce them.
//
// Order of business:
//   1. Verify x-paystack-signature. Anything that doesn't verify is refused (401) and NOTHING
//      in it is read, trusted, or logged. Anyone on the internet can POST here; the signature
//      is what makes the payload believable.
//   2. Only then parse it. charge.success marks the payment confirmed (idempotently, see
//      lib/payments.js); every other event is acknowledged and ignored.
//   3. Answer 200 for anything understood (including duplicates and unknown references), so
//      Paystack stops retrying; answer 500 only when WE failed, so it retries later.
router.post("/", express.raw({ type: "*/*", limit: "100kb" }), async (req, res) => {
  if (!paystack.isConfigured()) {
    console.error("[webhook] A Paystack webhook arrived but no secret key is configured; refused.");
    return res.status(503).json({ message: "Not configured." });
  }
  if (!paystack.verifySignature(req.body, req.get("x-paystack-signature"))) {
    return res.status(401).json({ message: "Invalid signature." });
  }

  let event;
  try {
    event = JSON.parse(req.body.toString("utf8"));
  } catch {
    return res.status(400).json({ message: "Invalid body." });
  }

  const REFUND_EVENTS = ["refund.pending", "refund.processing", "refund.processed", "refund.failed"];
  const isRefund = REFUND_EVENTS.includes(event?.event);
  if (event?.event !== "charge.success" && !isRefund) return res.json({ received: true, handled: false });

  try {
    // A refund event says what happened to OUR refund request: pending, processed or failed.
    const result = isRefund
      ? await applyRefundEvent({ ...event.data, status: event.data?.status ?? event.event.slice("refund.".length) })
      : await applyTransaction(event.data);
    return res.json({ received: true, handled: true, outcome: result.outcome });
  } catch (err) {
    console.error(`[webhook] Failed to process ${event.event}:`, err?.name || "unexpected error");
    // The webhook payload (a customer's e-mail, card details) is never attached: only the error itself.
    captureError(err, "paystack-webhook");
    return res.status(500).json({ message: "Couldn't process the event." });
  }
});

module.exports = router;
