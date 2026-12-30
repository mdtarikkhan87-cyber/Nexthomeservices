// What is allowed to leave the web app inside a Sentry event (browser AND Next.js server).
// Used as beforeSend / beforeBreadcrumb in instrumentation-client.ts and sentry.server/edge.config.ts.
// Mirrors nexthome-api/src/lib/sentry-scrub.js (the API is a separate deploy, so the code is not shared).
//
// What the browser SDK would otherwise send for this app:
//   * the page URL with its query string: /reset-password?token=..., /verify-email?token=...,
//     the Paystack return page's ?reference=...&trxref=...
//   * navigation and fetch breadcrumbs carrying those same URLs
//   * console output as breadcrumbs (the error boundaries log the whole error)
//   * the Referer header
// Form field VALUES are never captured by the error SDK (that would take Session Replay, which is
// deliberately not enabled); clicks are recorded as an element selector only.
//
// Principles: allowlists for structured data, no bodies or cookies ever, pattern-redaction for free text.

/* eslint-disable @typescript-eslint/no-explicit-any -- Sentry events are loosely-typed JSON. */
type Json = any;

const SAFE_REQUEST_HEADERS = ["user-agent", "accept", "accept-language", "content-type", "host"];

// Query parameters that are plain search filters / UI state on this site. Anything else keeps its
// name but loses its value (token, reference, trxref, next, conversation, ...).
export const SAFE_QUERY_PARAMS = [
  "page", "limit", "state", "lga", "category", "type", "mode", "sort", "price", "minPrice", "maxPrice",
  "bedrooms", "baths", "ptype", "furnishing", "amenities", "verified", "listed", "duration", "rentDuration",
  "placement", "filters", "role", "deletion",
];

const FILTERED = "[Filtered]";
const SENSITIVE_KEY = /pass(word)?|secret|token|authori[sz]ation|cookie|signature|otp|credential|api[-_]?key|nh_refresh|mother|birth|dob|phone|email|document|certificate|proofofaddress|bvn|nin\b|card|cvv|pin\b|reference|trxref/i;

const TEXT_PATTERNS: [RegExp, string][] = [
  [/\b(?:postgres(?:ql)?|mysql|redis|mongodb(?:\+srv)?):\/\/[^\s'"`<>]+/gi, "[database-url]"],
  [/eyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]*/g, "[jwt]"],
  [/\bBearer\s+[A-Za-z0-9._~+/-]+=*/gi, "Bearer [token]"],
  [/\b[sp]k_(?:test|live)_[A-Za-z0-9]+/g, "[paystack-key]"],
  [/\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g, "[email]"],
  [/\b[a-fA-F0-9]{32,}\b/g, "[token]"],
  // Query-string style secrets inside free text (e.g. a URL in an error message).
  [/([?&](?:token|reference|trxref|code|otp|next)=)[^&\s#'"]+/gi, `$1${FILTERED}`],
];
const PHONE_LIKE = /\+?\d[\d ()-]{7,}\d/g;

export function redactText(text: unknown): unknown {
  if (typeof text !== "string") return text;
  let out = text;
  for (const [re, replacement] of TEXT_PATTERNS) out = out.replace(re, replacement);
  return out.replace(PHONE_LIKE, (m) => (m.replace(/\D/g, "").length >= 10 ? "[number]" : m));
}

export function scrubValue(value: Json, depth = 0): Json {
  if (typeof value === "string") return redactText(value);
  if (value === null || typeof value !== "object" || depth > 6) return value;
  if (Array.isArray(value)) return value.map((v) => scrubValue(v, depth + 1));
  const out: Record<string, Json> = {};
  for (const [k, v] of Object.entries(value)) out[k] = SENSITIVE_KEY.test(k) ? FILTERED : scrubValue(v, depth + 1);
  return out;
}

export function scrubQueryString(qs: string): string {
  if (!qs) return qs;
  return qs
    .split("#")[0]
    .split("&")
    .filter(Boolean)
    .map((pair) => {
      const eq = pair.indexOf("=");
      const name = eq < 0 ? pair : pair.slice(0, eq);
      let decoded = name;
      try {
        decoded = decodeURIComponent(name);
      } catch {
        /* keep as is */
      }
      return SAFE_QUERY_PARAMS.includes(decoded) && eq >= 0 ? `${name}=${redactText(pair.slice(eq + 1))}` : `${name}=${FILTERED}`;
    })
    .join("&");
}

// Works on absolute URLs and on paths ("/reset-password?token=x").
export function scrubUrl(url: unknown): unknown {
  if (typeof url !== "string") return url;
  const noHash = url.split("#")[0];
  const i = noHash.indexOf("?");
  if (i < 0) return redactText(noHash);
  return `${redactText(noHash.slice(0, i))}?${scrubQueryString(noHash.slice(i + 1))}`;
}

function scrubRequest(request: Json): Json {
  if (!request || typeof request !== "object") return request;
  const out = { ...request };
  delete out.data;
  delete out.cookies;
  if (out.headers && typeof out.headers === "object") {
    const kept: Record<string, string> = {};
    for (const [name, value] of Object.entries(out.headers)) {
      if (SAFE_REQUEST_HEADERS.includes(name.toLowerCase())) kept[name] = String(redactText(String(value)));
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

const SAFE_CONTEXTS = ["trace", "runtime", "os", "device", "browser", "app", "culture", "cloud_resource", "response", "react", "nextjs"];

export function scrubBreadcrumb<T>(breadcrumb: T): T | null {
  const b = breadcrumb as Json;
  if (!b || typeof b !== "object") return null;
  // Console output is dropped: the error boundaries log whole error objects there.
  if (b.category === "console") return null;
  const out = { ...b };
  if (typeof out.message === "string") out.message = scrubUrl(out.message);
  if (out.data && typeof out.data === "object") {
    const data = scrubValue(out.data);
    // Navigation (from / to) and fetch / xhr (url) breadcrumbs carry page and API URLs.
    for (const key of ["url", "from", "to"]) if (typeof data[key] === "string") data[key] = scrubUrl(out.data[key]);
    delete data.request_body_size;
    delete data.response_body_size;
    out.data = data;
  }
  return out as T;
}

export function scrubEvent<T>(event: T): T {
  const e = event as Json;
  if (!e || typeof e !== "object") return event;
  const out = { ...e };
  delete out.user; // no user object, no IP address
  if (out.request) out.request = scrubRequest(out.request);
  if (out.exception && Array.isArray(out.exception.values)) {
    out.exception = {
      ...out.exception,
      values: out.exception.values.map((ex: Json) => {
        if (!ex || typeof ex !== "object") return ex;
        let stacktrace = ex.stacktrace;
        if (stacktrace && Array.isArray(stacktrace.frames)) {
          stacktrace = {
            ...stacktrace,
            frames: stacktrace.frames.map((f: Json) => {
              const rest = { ...(f ?? {}) };
              delete rest.vars;
              // A frame's file can be a page URL ("https://site/reset-password?token=...").
              return { ...rest, ...(typeof rest.filename === "string" ? { filename: scrubUrl(rest.filename) } : {}), ...(typeof rest.abs_path === "string" ? { abs_path: scrubUrl(rest.abs_path) } : {}) };
            }),
          };
        }
        return { ...ex, value: redactText(ex.value), stacktrace };
      }),
    };
  }
  if (typeof out.message === "string") out.message = redactText(out.message);
  if (typeof out.transaction === "string") out.transaction = scrubUrl(out.transaction);
  if (out.logentry) out.logentry = scrubValue(out.logentry);
  if (out.extra) out.extra = scrubValue(out.extra);
  if (out.tags) out.tags = scrubValue(out.tags);
  if (Array.isArray(out.breadcrumbs)) out.breadcrumbs = out.breadcrumbs.map((b: Json) => scrubBreadcrumb(b)).filter(Boolean);
  if (out.contexts) {
    const contexts: Record<string, Json> = {};
    for (const [k, v] of Object.entries(out.contexts)) if (SAFE_CONTEXTS.includes(k)) contexts[k] = scrubValue(v);
    out.contexts = contexts;
  }
  return out as T;
}

// The init options every runtime shares (browser, Node server, edge).
export function sentryCommonOptions() {
  return {
    // Errors only: no performance tracing (tracesSampleRate unset), no logs, no Session Replay.
    dataCollection: {
      userInfo: false,
      cookies: false,
      httpHeaders: { request: { allow: SAFE_REQUEST_HEADERS }, response: false },
      httpBodies: [] as never[],
      urlQueryParams: { allow: SAFE_QUERY_PARAMS },
      databaseQueryData: false,
      queues: false,
      stackFrameVariables: false,
    },
    // No tracing, so no "sentry-trace" / "baggage" headers on requests to the API either.
    tracePropagationTargets: [] as string[],
    beforeSend: scrubEvent,
    beforeBreadcrumb: scrubBreadcrumb,
  };
}

// One DSN for the browser and the server. NEXT_PUBLIC_ because the browser bundle needs it; it is
// inlined at BUILD time, so changing it on Vercel takes a redeploy (no code change).
export const SENTRY_DSN = (process.env.NEXT_PUBLIC_SENTRY_DSN_FRONTEND ?? "").trim();
export const SENTRY_ENVIRONMENT = process.env.NEXT_PUBLIC_SENTRY_ENVIRONMENT || process.env.NEXT_PUBLIC_VERCEL_ENV || process.env.NODE_ENV;
