const crypto = require("crypto");

// The ONLY place that touches Paystack's secret key. It is read from the environment at the
// moment it is needed, server-side, and is never exported, returned, logged, or put in an error
// message. Errors from here carry a status and Paystack's own message, nothing else.
//
// Docs: https://paystack.com/docs/api/transaction/  and  https://paystack.com/docs/payments/webhooks/
const DEFAULT_API = "https://api.paystack.co";
const TIMEOUT_MS = 15000;

const secretKey = () => (process.env.PAYSTACK_SECRET_KEY || "").trim();
// The automated tests (CI and local) point this at a fake Paystack on localhost, so they never need real
// credentials or the network. It is honoured ONLY together with a TEST key: a live key is always sent to
// Paystack itself, whatever PAYSTACK_API_URL says, so this can never redirect real money or a live secret.
const apiBase = () => {
  const override = (process.env.PAYSTACK_API_URL || "").trim();
  return override && secretKey().startsWith("sk_test_") ? override.replace(/\/+$/, "") : DEFAULT_API;
};
const isConfigured = () => secretKey().length > 0;
// The public key is meant for the browser (opening Paystack's checkout); it cannot take money out.
const publicKey = () => (process.env.PAYSTACK_PUBLIC_KEY || "").trim() || null;

class PaystackError extends Error {
  constructor(message, { status } = {}) {
    super(message);
    this.name = "PaystackError";
    this.status = status;
  }
}

async function request(method, path, body) {
  if (!isConfigured()) throw new PaystackError("Payments are not configured.");
  let res;
  try {
    res = await fetch(apiBase() + path, {
      method,
      headers: { authorization: `Bearer ${secretKey()}`, "content-type": "application/json" },
      ...(body && { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch (err) {
    // Network failure or timeout. The message names the failure, never the request.
    throw new PaystackError(`Couldn't reach Paystack (${err?.name === "TimeoutError" ? "timed out" : "network error"}).`);
  }
  const json = await res.json().catch(() => null);
  if (!res.ok || !json || json.status !== true) {
    throw new PaystackError(`Paystack refused the request (${res.status}): ${String(json?.message ?? "no message").slice(0, 200)}`, { status: res.status });
  }
  return json.data;
}

/** Starts a transaction; returns { authorization_url, access_code, reference }. */
const initializeTransaction = ({ email, amountKobo, currency, reference, callbackUrl, metadata }) =>
  request("POST", "/transaction/initialize", { email, amount: amountKobo, currency, reference, callback_url: callbackUrl, metadata });

/** Asks Paystack what happened to a transaction. A trusted server-to-server answer. */
const verifyTransaction = (reference) => request("GET", `/transaction/verify/${encodeURIComponent(reference)}`);

// ---- Refunds (https://paystack.com/docs/api/refund/) -------------------------------------------
// A refund is asked for by the ORIGINAL transaction's reference (or id) and an amount in kobo; it can
// be partial. Paystack queues it ("pending") and settles it later; in test mode it stays "pending".
// It refuses a refund that would take the total refunded past what the transaction paid.

/** Asks Paystack to refund part or all of a successful transaction. Returns the refund object. */
const createRefund = ({ transactionReference, amountKobo, currency, customerNote, merchantNote }) =>
  request("POST", "/refund", { transaction: transactionReference, amount: amountKobo, currency, customer_note: customerNote, merchant_note: merchantNote });

/** One refund by Paystack's refund id. */
const fetchRefund = (refundId) => request("GET", `/refund/${encodeURIComponent(refundId)}`);

/** Every refund Paystack holds for a transaction (by its NUMERIC transaction id): the "did the last try get through?" check. */
const listRefundsForTransaction = (transactionId) => request("GET", `/refund?transaction=${encodeURIComponent(transactionId)}`);

/**
 * Is this request really from Paystack? Per their docs the x-paystack-signature header is the
 * HMAC-SHA512 (hex) of the EXACT raw request body, keyed with the secret key. `rawBody` must be
 * the bytes as received (a Buffer), not a re-serialised object. Returns false for anything
 * missing, malformed, or different, and when no secret is configured (so a server with no key
 * can never be talked into trusting a payload). The comparison is constant-time.
 */
function verifySignature(rawBody, signatureHeader) {
  if (!isConfigured() || !Buffer.isBuffer(rawBody) || typeof signatureHeader !== "string") return false;
  const expected = crypto.createHmac("sha512", secretKey()).update(rawBody).digest();
  const given = Buffer.from(signatureHeader.trim().toLowerCase(), "hex");
  // Not valid hex (Buffer.from drops bad characters) or the wrong length: never equal.
  if (given.length !== expected.length || signatureHeader.trim().length !== expected.length * 2) return false;
  return crypto.timingSafeEqual(given, expected);
}

module.exports = {
  isConfigured,
  publicKey,
  initializeTransaction,
  verifyTransaction,
  createRefund,
  fetchRefund,
  listRefundsForTransaction,
  verifySignature,
  PaystackError,
};
