// In-memory fake S3 for testing the account purge through the REAL AWS SDK.
// Path-style, one bucket. Supports PUT / HEAD / DELETE object and ListObjectsV2
// (deliberately 2 keys per page, so pagination is exercised), plus control routes:
//   POST /__seed?key=K          store an object          GET  /__keys     every key now stored
//   POST /__fail?key=K          make DELETE of K return 403 AccessDenied
//   POST /__failprefix?p=P      make LIST of that prefix return 403 AccessDenied
//   POST /__reset               clear everything         GET  /__log      every request seen
const http = require("http");
const PORT = Number(process.env.FAKE_S3_PORT || 4010);
const BUCKET = process.env.FAKE_S3_BUCKET || "nexthome-test";
const PAGE = 2;

const objects = new Map();
const failDelete = new Set();
const failList = new Set();
const log = [];

const xml = (res, status, body) => { res.writeHead(status, { "content-type": "application/xml" }); res.end(`<?xml version="1.0" encoding="UTF-8"?>${body}`); };
const denied = (res) => xml(res, 403, "<Error><Code>AccessDenied</Code><Message>Access Denied</Message><RequestId>1</RequestId></Error>");
const esc = (s) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;");

http.createServer((req, res) => {
  // Browser tests PUT straight to this server from another origin.
  res.setHeader("access-control-allow-origin", "*");
  res.setHeader("access-control-allow-headers", "*");
  res.setHeader("access-control-allow-methods", "PUT, GET, HEAD, DELETE, OPTIONS");
  if (req.method === "OPTIONS") { res.writeHead(204); return res.end(); }
  const url = new URL(req.url, "http://x");
  const parts = url.pathname.split("/").filter(Boolean).map(decodeURIComponent);
  const send = (status, obj) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(obj)); };

  if (url.pathname.startsWith("/__")) {
    if (url.pathname === "/__keys") return send(200, [...objects.keys()].sort());
    if (url.pathname === "/__log") return send(200, log);
    if (url.pathname === "/__reset") { objects.clear(); failDelete.clear(); failList.clear(); log.length = 0; return send(200, { ok: true }); }
    if (url.pathname === "/__seed") { objects.set(url.searchParams.get("key"), "x"); return send(200, { ok: true }); }
    if (url.pathname === "/__fail") { failDelete.add(url.searchParams.get("key")); return send(200, { ok: true }); }
    if (url.pathname === "/__unfail") { failDelete.clear(); failList.clear(); return send(200, { ok: true }); }
    if (url.pathname === "/__failprefix") { failList.add(url.searchParams.get("p")); return send(200, { ok: true }); }
    return send(404, {});
  }

  // Everything below is S3: /<bucket>[/<key>]
  if (parts[0] !== BUCKET) return xml(res, 404, "<Error><Code>NoSuchBucket</Code></Error>");
  const key = parts.slice(1).join("/");
  log.push(`${req.method} ${key || "(list " + (url.searchParams.get("prefix") || "") + ")"}`);

  if (req.method === "GET" && !key) {
    const prefix = url.searchParams.get("prefix") || "";
    if ([...failList].some((p) => prefix.startsWith(p))) return denied(res);
    const all = [...objects.keys()].filter((k) => k.startsWith(prefix)).sort();
    const start = Number(url.searchParams.get("continuation-token") || 0);
    const slice = all.slice(start, start + PAGE);
    const truncated = start + PAGE < all.length;
    return xml(res, 200,
      `<ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><Name>${BUCKET}</Name><Prefix>${esc(prefix)}</Prefix>` +
      `<KeyCount>${slice.length}</KeyCount><MaxKeys>${PAGE}</MaxKeys><IsTruncated>${truncated}</IsTruncated>` +
      (truncated ? `<NextContinuationToken>${start + PAGE}</NextContinuationToken>` : "") +
      slice.map((k) => `<Contents><Key>${esc(k)}</Key><Size>1</Size></Contents>`).join("") + `</ListBucketResult>`);
  }
  if (req.method === "DELETE") {
    if (failDelete.has(key)) return denied(res);
    objects.delete(key); res.writeHead(204); return res.end();
  }
  if (req.method === "PUT") { req.resume(); req.on("end", () => { objects.set(key, "x"); res.writeHead(200); res.end(); }); return; }
  if (req.method === "HEAD") { res.writeHead(objects.has(key) ? 200 : 404); return res.end(); }
  res.writeHead(405); res.end();
}).listen(PORT, "127.0.0.1", () => console.log(`fake S3 on :${PORT} bucket=${BUCKET}`));
