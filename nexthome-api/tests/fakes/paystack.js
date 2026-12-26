// In-memory FAKE Paystack for the automated tests (CI and local). No network, no real credentials.
//
// The API talks to it when PAYSTACK_API_URL points here (and the key is a test key; see lib/paystack.js).
// It models only what the app and the tests use, and the behaviours they rely on:
//   POST /transaction/initialize     a new transaction, status "abandoned" until paid
//   GET  /transaction/verify/:ref    what happened to it (404 for a reference it never saw)
//   POST /charge                     pay with a test card; like the real one, it opens its OWN new transaction
//   POST /refund                     refused for an unknown/unpaid transaction or past the amount paid; otherwise
//                                    "pending" (a test-mode refund never settles by itself)
//   GET  /refund/:id, GET /refund?transaction=<numeric id or reference>
// Control routes (tests only):  POST /__reset   GET /__state
const http = require("http");

const PORT = Number(process.env.FAKE_PAYSTACK_PORT || 4020);
const DAY = 864e5;

let seq, refundSeq, transactions, refunds;
const reset = () => { seq = 4000000100; refundSeq = 8000100; transactions = new Map(); refunds = []; };
reset();

const send = (res, status, body) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(body)); };
const ok = (res, message, data, status = 200) => send(res, status, { status: true, message, data });
const refuse = (res, status, message) => send(res, status, { status: false, message });

const findTx = (key) => {
  const k = String(key);
  for (const t of transactions.values()) if (t.reference === k || String(t.id) === k) return t;
  return null;
};
const refundedSoFar = (tx) => refunds.filter((r) => r.transaction.id === tx.id && r.status !== "failed").reduce((n, r) => n + r.amount, 0);
const txView = (t) => ({
  id: t.id, reference: t.reference, status: t.status, amount: t.amount, currency: t.currency, channel: t.status === "success" ? "card" : null,
  paid_at: t.paidAt, created_at: t.createdAt, customer: { email: t.email }, metadata: t.metadata ?? null,
});
const refundView = (r) => ({ ...r, transaction: { id: r.transaction.id, reference: r.transaction.reference, amount: r.transaction.amount } });

const readJson = (req) => new Promise((resolve) => {
  let raw = "";
  req.on("data", (c) => (raw += c));
  req.on("end", () => { try { resolve(raw ? JSON.parse(raw) : {}); } catch { resolve(null); } });
});

http.createServer(async (req, res) => {
  const url = new URL(req.url, "http://fake");
  const path = url.pathname;

  if (path === "/__reset" && req.method === "POST") { reset(); return send(res, 200, { reset: true }); }
  if (path === "/__state") return send(res, 200, { transactions: [...transactions.values()], refunds });

  // Same gate as the real API: a secret key is required.
  if (!/^Bearer sk_test_\S+$/.test(req.headers.authorization || "")) return refuse(res, 401, "Invalid key");

  const body = req.method === "POST" ? await readJson(req) : {};
  if (body === null) return refuse(res, 400, "Invalid JSON");

  if (req.method === "POST" && path === "/transaction/initialize") {
    const { email, amount, currency, reference, metadata } = body;
    if (!email || !/^[^@\s]+@[^@\s]+$/.test(email)) return refuse(res, 400, "Invalid Email Address Passed");
    if (!Number.isInteger(amount) || amount < 100) return refuse(res, 400, "Invalid Amount Passed");
    if (!reference) return refuse(res, 400, "Reference is required");
    if (findTx(reference)) return refuse(res, 400, "Duplicate Transaction Reference");
    const t = { id: ++seq, reference, email, amount, currency: currency || "NGN", metadata, status: "abandoned", paidAt: null, createdAt: new Date().toISOString(), accessCode: `ac_${reference.replace(/\W/g, "").slice(0, 16)}${seq}` };
    transactions.set(t.id, t);
    return ok(res, "Authorization URL created", { authorization_url: `https://checkout.paystack.com/${t.accessCode}`, access_code: t.accessCode, reference }, 200);
  }

  if (req.method === "GET" && path.startsWith("/transaction/verify/")) {
    const t = findTx(decodeURIComponent(path.slice("/transaction/verify/".length)));
    return t ? ok(res, "Verification successful", txView(t)) : refuse(res, 404, "Transaction reference not found");
  }

  if (req.method === "POST" && path === "/charge") {
    const { email, amount, access_code: accessCode, card } = body;
    const init = [...transactions.values()].find((t) => t.accessCode === accessCode);
    if (!init || !email || !Number.isInteger(amount)) return refuse(res, 400, "Invalid charge request");
    // Like the real charge API, a charge opens its own transaction rather than completing the initialized one.
    const good = card && String(card.number) === "4084084084084081";
    const t = { id: ++seq, reference: `ch_${seq}${Math.random().toString(36).slice(2, 10)}`, email, amount, currency: init.currency, metadata: init.metadata, status: good ? "success" : "failed", paidAt: good ? new Date().toISOString() : null, createdAt: new Date().toISOString(), accessCode: null };
    transactions.set(t.id, t);
    return ok(res, good ? "Charge attempted" : "Declined", { status: t.status, reference: t.reference, amount: t.amount, currency: t.currency, id: t.id });
  }

  if (req.method === "POST" && path === "/refund") {
    const { transaction, amount } = body;
    const tx = transaction ? findTx(transaction) : null;
    if (!tx) return refuse(res, 400, "Transaction not found");
    if (tx.status !== "success") return refuse(res, 400, "Transaction has not been successful");
    const want = amount ?? tx.amount;
    if (!Number.isInteger(want) || want <= 0) return refuse(res, 400, "Invalid amount");
    if (refundedSoFar(tx) + want > tx.amount) return refuse(res, 400, "Amount cannot be more than the transaction amount remaining");
    const r = { id: ++refundSeq, status: "pending", amount: want, currency: tx.currency, transaction_reference: tx.reference, transaction: { id: tx.id, reference: tx.reference, amount: tx.amount }, expected_at: new Date(Date.now() + 10 * DAY).toISOString(), created_at: new Date().toISOString(), customer_note: body.customer_note ?? null, merchant_note: body.merchant_note ?? null };
    refunds.push(r);
    return ok(res, "Refund has been queued for processing", refundView(r));
  }

  if (req.method === "GET" && path === "/refund") {
    const key = url.searchParams.get("transaction");
    const list = key ? refunds.filter((r) => String(r.transaction.id) === key || r.transaction.reference === key) : refunds;
    return ok(res, "Refunds retrieved", list.map(refundView));
  }

  if (req.method === "GET" && path.startsWith("/refund/")) {
    const r = refunds.find((x) => String(x.id) === decodeURIComponent(path.slice("/refund/".length)));
    return r ? ok(res, "Refund retrieved", refundView(r)) : refuse(res, 404, "Refund not found");
  }

  return refuse(res, 404, "Not found");
}).listen(PORT, "127.0.0.1", () => console.log(`fake paystack on :${PORT}`));
