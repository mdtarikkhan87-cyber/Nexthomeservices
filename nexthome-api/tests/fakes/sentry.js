// FAKE Sentry ingest for the automated tests (CI and local). No network, no real project.
//
// Sentry SDKs POST "envelopes" (newline-delimited JSON: an envelope header, then pairs of item
// header + item payload) to <dsn host>/api/<project id>/envelope/. Pointing a DSN at this server
// lets a test read EXACTLY what would have left the process, which is the only honest way to check
// that nothing sensitive is in it.
//
// As a library (API tests):
//   const { startFakeSentry } = require("./fakes/sentry");
//   const sentry = await startFakeSentry();          // random free port
//   sentry.dsn                                       // e.g. http://publickey@127.0.0.1:51234/1
//   sentry.events()                                  // every error event received so far (parsed)
//   sentry.raw()                                     // every envelope as the raw text that was sent
//   sentry.clear(); await sentry.close();
// As a process (browser tests; the runner starts it on FAKE_SENTRY_PORT, default 4030):
//   node tests/fakes/sentry.js          GET /__events -> { events, raw, itemTypes }   POST /__reset
// The web build used by the browser tests is built with a DSN pointing here.
const http = require("http");
const zlib = require("zlib");

function parseEnvelope(text) {
  const lines = text.split("\n").filter((l) => l.length > 0);
  const items = [];
  // lines[0] is the envelope header; after it come (item header, item payload) pairs.
  for (let i = 1; i + 1 < lines.length; i += 2) {
    try {
      items.push({ header: JSON.parse(lines[i]), payload: JSON.parse(lines[i + 1]) });
    } catch {
      items.push({ header: { type: "unparseable" }, payload: lines[i + 1] });
    }
  }
  return items;
}

function startFakeSentry(port = 0) {
  const received = [];
  const server = http.createServer((req, res) => {
    // The browser posts cross-origin, like it does to the real ingest host, so answer CORS the same way.
    res.setHeader("access-control-allow-origin", "*");
    res.setHeader("access-control-allow-headers", "*");
    res.setHeader("access-control-allow-methods", "POST, GET, OPTIONS");
    if (req.method === "OPTIONS") { res.writeHead(204); return res.end(); }
    if (req.url === "/__reset" && req.method === "POST") { received.length = 0; res.writeHead(200); return res.end("{}"); }
    if (req.url === "/__events") {
      const all = received.flatMap((r) => parseEnvelope(r.text));
      res.writeHead(200, { "content-type": "application/json" });
      return res.end(JSON.stringify({ events: all.filter((i) => i.header.type === "event").map((i) => i.payload), raw: received.map((r) => r.text), itemTypes: all.map((i) => i.header.type), urls: received.map((r) => r.url) }));
    }
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      let buf = Buffer.concat(chunks);
      try {
        if (req.headers["content-encoding"] === "gzip") buf = zlib.gunzipSync(buf);
      } catch {
        /* send as-is */
      }
      received.push({ url: req.url, headers: req.headers, text: buf.toString("utf8") });
      res.writeHead(200, { "content-type": "application/json" });
      res.end("{}");
    });
  });
  return new Promise((resolve) => {
    server.listen(port, "127.0.0.1", () => {
      const { port: p } = server.address();
      resolve({
        port: p,
        dsn: `http://fakepublickey@127.0.0.1:${p}/1`,
        raw: () => received.map((r) => r.text),
        envelopes: () => received.map((r) => parseEnvelope(r.text)),
        events: () => received.flatMap((r) => parseEnvelope(r.text)).filter((i) => i.header.type === "event").map((i) => i.payload),
        itemTypes: () => received.flatMap((r) => parseEnvelope(r.text)).map((i) => i.header.type),
        clear: () => { received.length = 0; },
        close: () => new Promise((r) => server.close(() => r())),
      });
    });
  });
}

module.exports = { startFakeSentry, parseEnvelope };

if (require.main === module) {
  const port = Number(process.env.FAKE_SENTRY_PORT || 4030);
  startFakeSentry(port).then(() => console.log(`fake Sentry ingest on :${port}`));
}
