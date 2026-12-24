import type { NextConfig } from "next";
import path from "path";
import { IMAGE_REMOTE_PATTERNS } from "./src/lib/image-hosts";

// ---------------------------------------------------------------------------
// Security headers (every response).
//
// The Content-Security-Policy below was written from what this app actually loads, not from a
// generic template:
//   * scripts:  our own bundles, plus Next's small inline bootstrap/hydration scripts. Allowing
//               those without a per-request nonce needs 'unsafe-inline' (a nonce would make every
//               page render per request and lose static caching). No third-party scripts at all.
//   * styles:   our own CSS, plus inline style attributes React/Tailwind components set.
//   * fonts:    self-hosted (next/font/local), nothing from Google.
//   * images:   next/image (same origin), plain <img> for signed S3 URLs and any https listing
//               photo (PhotoCarousel), blob: for the wizard's photo previews, data: for inline SVG.
//   * connect:  the API (fetch + socket.io, https and wss), the S3 bucket (the browser PUTs photos
//               straight to it with a presigned URL), and blob: (the uploader reads its own previews).
//   * frames:   only the S3 bucket (the admin PDF document preview). Nothing may frame US.
//   * Paystack: nothing. Checkout is a full-page redirect to checkout.paystack.com, and
//               navigation isn't restricted by CSP. If the inline popup (js.paystack.co) is ever
//               adopted, it needs script-src, frame-src and connect-src entries for Paystack.
// ---------------------------------------------------------------------------
const S3_HOST = "https://nexthomeservicesuploads.s3.eu-west-1.amazonaws.com";
const API_URL = process.env.NEXT_PUBLIC_API_URL ?? "";
const isProd = process.env.NODE_ENV === "production";

function apiOrigins(): string[] {
  try {
    const u = new URL(API_URL);
    return [u.origin, `${u.protocol === "https:" ? "wss:" : "ws:"}//${u.host}`];
  } catch {
    return [];
  }
}
// A build pointed at a local, plain-http API (my own testing) also needs the local fake storage.
// Never true for the production build, whose API is https.
const localBuild = !API_URL.startsWith("https://");
const LOCAL = ["http://localhost:*", "http://127.0.0.1:*", "ws://localhost:*", "ws://127.0.0.1:*"];

function contentSecurityPolicy(): string {
  const directives: Record<string, string[]> = {
    "default-src": ["'self'"],
    "script-src": ["'self'", "'unsafe-inline'", ...(isProd ? [] : ["'unsafe-eval'"])],
    "style-src": ["'self'", "'unsafe-inline'"],
    "font-src": ["'self'", "data:"],
    "img-src": ["'self'", "data:", "blob:", "https:", ...(localBuild ? LOCAL.filter((s) => s.startsWith("http")) : [])],
    // blob: because uploadListingPhoto fetch()es the wizard's own blob: preview URL to read the file.
    "connect-src": ["'self'", "blob:", ...apiOrigins(), S3_HOST, ...(localBuild ? LOCAL : [])],
    "frame-src": [S3_HOST, ...(localBuild ? LOCAL.filter((s) => s.startsWith("http")) : [])],
    "frame-ancestors": ["'none'"],
    "object-src": ["'none'"],
    "base-uri": ["'self'"],
    "form-action": ["'self'"],
    "manifest-src": ["'self'"],
    "worker-src": ["'self'", "blob:"],
  };
  const parts = Object.entries(directives).map(([k, v]) => `${k} ${v.join(" ")}`);
  if (!localBuild) parts.push("upgrade-insecure-requests");
  return parts.join("; ");
}

const securityHeaders = [
  { key: "X-Content-Type-Options", value: "nosniff" },
  // Two framing protections on purpose: the CSP's frame-ancestors 'none' is the modern one;
  // X-Frame-Options: DENY covers older browsers. They agree, so they never conflict.
  { key: "X-Frame-Options", value: "DENY" },
  // A payment reference rides on the return URL from Paystack; keep it out of outbound Referer headers.
  { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
  // The dev server needs eval/HMR sockets that this policy is not written for: production only.
  ...(isProd ? [{ key: "Content-Security-Policy", value: contentSecurityPolicy() }] : []),
];

const nextConfig: NextConfig = {
  turbopack: {
    root: path.join(__dirname),
  },

  async headers() {
    return [{ source: "/:path*", headers: securityHeaders }];
  },

  images: {
    // Local dev only — lets the image optimizer fetch from the local API's
    // /dev-fake-file storage (it refuses localhost/private IPs by default).
    ...(process.env.NODE_ENV !== "production" ? { dangerouslyAllowLocalIP: true } : {}),
    // Defined in src/lib/image-hosts.ts so PhotoCarousel can check the same
    // list before choosing next/image.
    remotePatterns: IMAGE_REMOTE_PATTERNS,
  },
};

export default nextConfig;
