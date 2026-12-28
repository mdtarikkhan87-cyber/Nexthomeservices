// What is allowed to leave this server inside a Sentry event. Pure functions, no Sentry import, so
// they can be unit-tested and so a bug in the SDK's own filtering cannot be the only line of defence.
//
// Why this exists: measured against @sentry/node's DEFAULT settings on a failing Express route, an
// event carried the full request body (including the password), the refresh-token cookie parsed
// into `request.cookies` (only the raw Cookie header was filtered), the x-paystack-signature header,
// the visitor's IP address, console output as breadcrumbs, and e-mail addresses / phone numbers
// that sit inside error messages. Sentry's own denylist is generic; this app's sensitive things
// (nh_refresh, x-paystack-signature, Prisma errors that print the data being written) are not
// in it.
//
// Principles:
//   * Allowlist, not denylist, for anything structured (request headers, query parameters).
//   * Never send request bodies or cookies at all, so a new sensitive field added next month is
//     already covered.
//   * Free text (error messages, breadcrumb text) is pattern-redacted: tokens, keys, e-mails,
//     phone numbers, database URLs.
//   * Prisma errors print the values of the query that failed, so they are cut down to "what
//     failed" without "with what data".

// Request headers worth having when debugging. Everything else (authorization, cookie,
// x-paystack-signature, x-forwarded-for / any IP header, sentry-trace, baggage, ...) is dropped.
const SAFE_REQUEST_HEADERS = [
  "host",
  "user-agent",
  "content-type",
  "content-length",
  "accept",
  "accept-language",
  "accept-encoding",
  "origin",
  "x-forwarded-proto",
];

// Query parameters that are plain listing filters / paging. Any other parameter name keeps its name
// but loses its value (a `token=` on an e-mail verification link, for instance).
const SAFE_QUERY_PARAMS = [
  "page", "limit", "state", "lga", "category", "type", "minPrice", "maxPrice", "bedrooms",
  "rentDuration", "placement", "count", "archived",
];

const FILTERED = "[Filtered]";

// Property names whose values are never sent, wherever they appear in extra data, contexts or
// breadcrumb data.
const SENSITIVE_KEY = /pass(word)?|secret|token|authori[sz]ation|cookie|signature|otp|credential|api[-_]?key|nh_refresh|mother|birth|dob|phone|email|document|certificate|proofofaddress|bvn|nin\b|card|cvv|pin\b/i;

// Free-text patterns. Order matters: longer / more specific first.
const TEXT_PATTERNS = [
  [/\b(?:postgres(?:ql)?|mysql|redis|mongodb(?:\+srv)?):\/\/[^\s'"`<>]+/gi, "[database-url]"],
  // Prisma's connection errors name the database host: "Can't reach database server at `host:5432`".
  [/(database server (?:is )?(?:running )?at )`[^`]*`/gi, "$1`[database-host]`"],
  [/eyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]*/g, "[jwt]"],
  [/\bBearer\s+[A-Za-z0-9._~+/-]+=*/gi, "Bearer [token]"],
  [/\b[sp]k_(?:test|live)_[A-Za-z0-9]+/g, "[paystack-key]"],
  [/\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g, "[email]"],
  [/\b[a-fA-F0-9]{32,}\b/g, "[token]"],
];

// Phone-number-like runs of digits (10 or more digits, with spaces / dashes / brackets between them).
// A date such as 2026-12-26 has fewer digits and is left alone.
const PHONE_LIKE = /\+?\d[\d ()-]{7,}\d/g;
function redactPhones(text) {
  return text.replace(PHONE_LIKE, (m) => (m.replace(/\D/g, "").length >= 10 ? "[number]" : m));
}

function redactText(text) {
  if (typeof text !== "string") return text;
  let out = text;
  for (const [re, replacement] of TEXT_PATTERNS) out = out.replace(re, replacement);
  return redactPhones(out);
}

// Walks any JSON-like value: sensitive keys lose their value, every other string is pattern-redacted.
function scrubValue(value, depth = 0) {
  if (typeof value === "string") return redactText(value);
  if (value === null || typeof value !== "object" || depth > 6) return value;
  if (Array.isArray(value)) return value.map((v) => scrubValue(v, depth + 1));
  const out = {};
  for (const [k, v] of Object.entries(value)) out[k] = SENSITIVE_KEY.test(k) ? FILTERED : scrubValue(v, depth + 1);
  return out;
}

function splitUrl(url) {
  const i = url.indexOf("?");
  return i < 0 ? [url, ""] : [url.slice(0, i), url.slice(i + 1)];
}

// "a=1&token=abc" -> "a=1&token=[Filtered]" (values kept only for allowlisted names).
function scrubQueryString(qs) {
  if (!qs) return qs;
  const hash = qs.indexOf("#");
  const clean = hash < 0 ? qs : qs.slice(0, hash);
  return clean
    .split("&")
    .filter(Boolean)
    .map((pair) => {
      const eq = pair.indexOf("=");
      const name = eq < 0 ? pair : pair.slice(0, eq);
      let decoded = name;
      try { decoded = decodeURIComponent(name); } catch { /* keep as is */ }
      return SAFE_QUERY_PARAMS.includes(decoded) && eq >= 0 ? `${name}=${redactText(pair.slice(eq + 1))}` : `${name}=${FILTERED}`;
    })
    .join("&");
}

function scrubUrl(url) {
  if (typeof url !== "string") return url;
  const [base, qs] = splitUrl(url);
  const cleanBase = base.split("#")[0];
  return qs ? `${cleanBase}?${scrubQueryString(qs)}` : cleanBase;
}

function scrubRequest(request) {
  if (!request || typeof request !== "object") return request;
  const out = { ...request };
  // Never: request bodies and cookies (the refresh token lives in a cookie), whatever the SDK collected.
  delete out.data;
  delete out.cookies;
  if (out.headers && typeof out.headers === "object") {
    const kept = {};
    for (const [name, value] of Object.entries(out.headers)) {
      if (SAFE_REQUEST_HEADERS.includes(name.toLowerCase())) kept[name.toLowerCase()] = redactText(String(value));
    }
    out.headers = kept;
  }
  if (typeof out.url === "string") out.url = scrubUrl(out.url);
  if (typeof out.query_string === "string") out.query_string = scrubQueryString(out.query_string);
  else if (out.query_string && typeof out.query_string === "object") {
    out.query_string = Object.fromEntries(
      Object.entries(out.query_string).map(([k, v]) => [k, SAFE_QUERY_PARAMS.includes(k) ? scrubValue(v) : FILTERED]),
    );
  }
  return out;
}

// A Prisma error message looks like:
//   Invalid `prisma.user.create()` invocation in /app/src/routes/auth.routes.js:120:34
//     117 const user = await prisma.user.create({
//   → 120   data: { email: "someone@example.com", phone: "+234...", passwordHash: "..." }
//   Unique constraint failed on the fields: (`email`)
// Keep the first line (what was being done) and the last (why it failed): field NAMES, never values.
function trimPrismaMessage(message) {
  const lines = String(message).split("\n").map((l) => l.trim()).filter(Boolean);
  if (lines.length <= 2) return lines.join(" ");
  return `${lines[0]} … ${lines[lines.length - 1]}`;
}

function scrubException(values) {
  if (!Array.isArray(values)) return values;
  return values.map((ex) => {
    if (!ex || typeof ex !== "object") return ex;
    const isPrisma = typeof ex.type === "string" && ex.type.startsWith("PrismaClient");
    const value = typeof ex.value === "string" ? redactText(isPrisma ? trimPrismaMessage(ex.value) : ex.value) : ex.value;
    // Stack frames are code locations; local variable values must never ride along.
    let stacktrace = ex.stacktrace;
    if (stacktrace && Array.isArray(stacktrace.frames)) {
      stacktrace = { ...stacktrace, frames: stacktrace.frames.map((f) => { const rest = { ...f }; delete rest.vars; return rest; }) };
    }
    return { ...ex, value, stacktrace };
  });
}

const SAFE_CONTEXTS = ["trace", "runtime", "os", "device", "app", "culture", "cloud_resource", "response"];

// beforeSend: the last stop before an event leaves the process.
function scrubEvent(event) {
  if (!event || typeof event !== "object") return event;
  const out = { ...event };

  // Who: never. No user object, no IP address (an IP is personal data in many places).
  delete out.user;

  if (out.request) out.request = scrubRequest(out.request);
  if (out.exception) out.exception = { ...out.exception, values: scrubException(out.exception.values) };
  if (typeof out.message === "string") out.message = redactText(out.message);
  if (out.logentry) out.logentry = scrubValue(out.logentry);
  if (out.extra) out.extra = scrubValue(out.extra);
  if (out.tags) out.tags = scrubValue(out.tags);
  if (Array.isArray(out.breadcrumbs)) out.breadcrumbs = out.breadcrumbs.map((b) => scrubBreadcrumb(b)).filter(Boolean);
  if (out.contexts) {
    const contexts = {};
    // Only the contexts we know are free of personal data survive; anything else a future SDK adds is dropped.
    for (const [k, v] of Object.entries(out.contexts)) if (SAFE_CONTEXTS.includes(k)) contexts[k] = scrubValue(v);
    out.contexts = contexts;
  }
  return out;
}

// beforeBreadcrumb. Console output is dropped entirely: this app's logs are written for a human at a
// terminal and are the likeliest place for a stray e-mail or phone number. HTTP breadcrumbs (calls
// to Paystack, Twilio, Brevo, S3) keep method / status / URL minus its query string.
function scrubBreadcrumb(breadcrumb) {
  if (!breadcrumb || typeof breadcrumb !== "object") return null;
  if (breadcrumb.category === "console") return null;
  const out = { ...breadcrumb };
  // URLs in breadcrumbs lose their query string and fragment entirely (outgoing calls carry nothing we need there).
  const stripQuery = (u) => u.replace(/[?#]\S*/g, "");
  if (typeof out.message === "string") out.message = redactText(stripQuery(out.message));
  if (out.data && typeof out.data === "object") {
    const data = scrubValue(out.data);
    if (typeof data.url === "string") data.url = redactText(stripQuery(data.url));
    delete data.request_body_size;
    out.data = data;
  }
  return out;
}

module.exports = {
  SAFE_REQUEST_HEADERS,
  SAFE_QUERY_PARAMS,
  redactText,
  scrubValue,
  scrubQueryString,
  scrubUrl,
  scrubRequest,
  trimPrismaMessage,
  scrubEvent,
  scrubBreadcrumb,
};
