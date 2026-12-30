#!/usr/bin/env node
// Runs ONE test suite against a fresh, throwaway stack, then tears it down. Used by CI (one matrix job per suite)
// and by hand:   node nexthome-api/tests/run.mjs <suite>      e.g.  deltest, phase2test, phase2ui
//                node nexthome-api/tests/run.mjs --list-json   the suite list, for the CI matrix
//
// Stack per suite (all local, nothing real):
//   Postgres  database nexthome_deltest on localhost:5432 (postgres/postgres), dropped and re-created, migrated, seeded
//   fake S3 :4010, fake Paystack :4020 (the API is pointed at it), the API (:4001 for API suites, :4000 for browser suites)
//   browser suites also need the production web build (`next build` with NEXT_PUBLIC_API_URL=http://localhost:4000
//   and NEXT_PUBLIC_SENTRY_DSN_FRONTEND=http://fakepublickey@127.0.0.1:4030/1) served by `next start` on :3000,
//   a fake Sentry ingest on :4030 (so they run with error monitoring ON, like production), and Chrome (CHROME_PATH).
// Every outside service (Twilio, Brevo, Termii, real Paystack, real AWS) is switched OFF or faked explicitly, so a
// developer's own gitignored .env can never leak real credentials into a test run.
//
// Optional:  --real-paystack   use the keys in nexthome-api/.env against Paystack's real TEST-mode API instead of the fake.
import { spawn, spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";

const here = import.meta.dirname;
const apiDir = path.resolve(here, "..");
const repoDir = path.resolve(apiDir, "..");
const e2eDir = path.join(repoDir, "e2e");

// Suites that need no database / API / fakes from the runner (sentrytest starts its own API against a fake Sentry).
const PURE = new Set(["adrulestest", "sentrytest"]);
const listSuites = (dir) => fs.readdirSync(dir).filter((f) => f.endsWith(".mjs") && f !== "run.mjs" && f !== "subhelpers.mjs").map((f) => f.replace(/\.mjs$/, "")).sort();
const apiSuites = listSuites(here), webSuites = listSuites(e2eDir);

const args = process.argv.slice(2);
if (args.includes("--list-json")) {
  console.log(JSON.stringify({ api: apiSuites, web: webSuites }));
  process.exit(0);
}
const suite = args.find((a) => !a.startsWith("--"));
const real = args.includes("--real-paystack");
const isWeb = webSuites.includes(suite);
if (!suite || (!isWeb && !apiSuites.includes(suite))) {
  console.error(`usage: node tests/run.mjs <suite> [--real-paystack]\n  api suites: ${apiSuites.join(", ")}\n  web suites: ${webSuites.join(", ")}`);
  process.exit(2);
}
const file = isWeb ? path.join(e2eDir, suite + ".mjs") : path.join(here, suite + ".mjs");

const DB_NAME = "nexthome_deltest";
const ADMIN_URL = process.env.TEST_DB_ADMIN_URL ?? "postgresql://postgres:postgres@localhost:5432/postgres";
const DB_URL = `postgresql://postgres:postgres@localhost:5432/${DB_NAME}`;
const API_PORT = isWeb ? 4000 : 4001;
const LOG_DIR = path.join(here, ".tmp");
fs.mkdirSync(LOG_DIR, { recursive: true });
const API_LOG = path.join(LOG_DIR, "deltest-api.log");

// ---- the environment every process in the stack sees --------------------------------------------------------------
const hex = (n) => crypto.randomBytes(n).toString("hex");
let paystack;
if (real) {
  const dotenv = createRequire(path.join(apiDir, "package.json"))("dotenv");
  const k = dotenv.parse(fs.readFileSync(path.join(apiDir, ".env")));
  paystack = { PAYSTACK_SECRET_KEY: k.PAYSTACK_SECRET_KEY, PAYSTACK_PUBLIC_KEY: k.PAYSTACK_PUBLIC_KEY };
} else {
  // Random, made up per run, never committed. The fake accepts any sk_test_ key.
  paystack = { PAYSTACK_SECRET_KEY: `sk_test_${hex(20)}`, PAYSTACK_PUBLIC_KEY: `pk_test_${hex(20)}`, PAYSTACK_API_URL: "http://127.0.0.1:4020" };
}
const env = {
  ...process.env,
  NODE_ENV: "development",
  DATABASE_URL: DB_URL,
  TEST_DATABASE_URL: DB_URL,
  PORT: String(API_PORT),
  FRONTEND_URL: "http://localhost:3000",
  JWT_ACCESS_SECRET: hex(32),
  JWT_REFRESH_SECRET: hex(32),
  JWT_ACCESS_EXPIRES_IN: "15m",
  EMAIL_FROM: "NextHome Test <test@example.invalid>",
  // storage: the fake S3
  AWS_REGION: "us-east-1", AWS_S3_BUCKET: "nexthome-test", AWS_ACCESS_KEY_ID: "test", AWS_SECRET_ACCESS_KEY: "test", AWS_ENDPOINT_URL_S3: "http://127.0.0.1:4010",
  // everything else that could reach a real service is OFF (empty beats unset: dotenv never overrides a set variable)
  TWILIO_ACCOUNT_SID: "", TWILIO_AUTH_TOKEN: "", TWILIO_VERIFY_SERVICE_SID: "", TERMII_API_KEY: "", TERMII_SENDER_ID: "", BREVO_API_KEY: "",
  // error monitoring: never report test runs to the real Sentry projects (sentrytest uses a fake one)
  SENTRY_DSN_API: "", SENTRY_DSN_FRONTEND: "", NEXT_PUBLIC_SENTRY_DSN_FRONTEND: "",
  ...paystack,
  TEST_API_LOG: API_LOG,
  API_PORT: String(API_PORT),
  FAKE_S3_PORT: "4010", FAKE_PAYSTACK_PORT: "4020", FAKE_SENTRY_PORT: "4030", FAKE_SENTRY_URL: "http://127.0.0.1:4030",
  CHROME_PATH: process.env.CHROME_PATH ?? (process.platform === "win32" ? "C:/Program Files/Google/Chrome/Application/chrome.exe" : process.platform === "darwin" ? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" : "/usr/bin/google-chrome"),
};
if (real) delete env.PAYSTACK_API_URL;

// ---- helpers ------------------------------------------------------------------------------------------------------
const children = [];
const step = (m) => console.log(`[runner] ${m}`);
function start(name, cmd, cmdArgs, { cwd, logFile, extraEnv } = {}) {
  const out = logFile ? fs.openSync(logFile, "w") : "ignore";
  // detached (on Unix) puts the child in its own process group so teardown can stop it AND anything it started.
  const child = spawn(cmd, cmdArgs, { cwd, env: { ...env, ...extraEnv }, stdio: ["ignore", out, out], detached: process.platform !== "win32" });
  child.on("error", (e) => console.error(`[runner] ${name} failed to start: ${e.message}`));
  children.push({ name, child });
  return child;
}
function runToEnd(name, cmd, cmdArgs, cwd) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, cmdArgs, { cwd, env, stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (out += d));
    child.on("exit", (code) => (code === 0 ? resolve(out) : reject(new Error(`${name} failed (exit ${code}):\n${out.split("\n").slice(-25).join("\n")}`))));
  });
}
const portInUse = (port) => new Promise((resolve) => {
  const sock = net.connect({ port, host: "127.0.0.1" });
  sock.on("connect", () => { sock.destroy(); resolve(true); });
  sock.on("error", () => resolve(false));
});
async function waitFor(url, label, ms = 90000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    try { const r = await fetch(url); if (r.status < 500) return; } catch { /* not up yet */ }
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error(`${label} did not come up at ${url} within ${ms / 1000}s`);
}
// `next start` runs the real server in a child process, so stopping only the parent leaves it holding the port.
function teardown() {
  for (const { child } of children) {
    try {
      if (process.platform === "win32") spawnSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], { stdio: "ignore" });
      else process.kill(-child.pid, "SIGTERM");
    } catch { /* already gone */ }
  }
}
const tail = (f, n = 40) => { try { return fs.readFileSync(f, "utf8").split("\n").slice(-n).join("\n"); } catch { return "(no log)"; } };

// ---- main ---------------------------------------------------------------------------------------------------------
let exitCode = 1;
const killer = setTimeout(() => { console.error(`[runner] ${suite} exceeded 20 minutes; stopping.`); teardown(); process.exit(1); }, 20 * 60 * 1000);
try {
  if (!PURE.has(suite)) {
    const wanted = [API_PORT, 4010, ...(real ? [] : [4020]), ...(isWeb ? [3000, 4030] : [])];
    const busy = [];
    for (const p of wanted) if (await portInUse(p)) busy.push(p);
    if (busy.length) throw new Error(`Port(s) ${busy.join(", ")} already in use (a leftover from an earlier run? stop it first). The tests use fixed ports.`);
    step(`fresh database ${DB_NAME}`);
    const { PrismaClient } = createRequire(path.join(apiDir, "package.json"))("@prisma/client");
    const admin = new PrismaClient({ datasourceUrl: ADMIN_URL });
    await admin.$executeRawUnsafe(`DROP DATABASE IF EXISTS ${DB_NAME} WITH (FORCE)`);
    await admin.$executeRawUnsafe(`CREATE DATABASE ${DB_NAME}`);
    await admin.$disconnect();
    step("migrate + seed");
    await runToEnd("prisma migrate deploy", process.execPath, [path.join(apiDir, "node_modules/prisma/build/index.js"), "migrate", "deploy"], apiDir);
    await runToEnd("seed", process.execPath, ["scripts/seed-dev.js"], apiDir);
    step("fakes (S3 :4010" + (real ? "" : ", Paystack :4020") + ")");
    start("fake-s3", process.execPath, [path.join(here, "fakes/s3.js")], { cwd: apiDir, logFile: path.join(LOG_DIR, "fake-s3.log") });
    if (!real) start("fake-paystack", process.execPath, [path.join(here, "fakes/paystack.js")], { cwd: apiDir, logFile: path.join(LOG_DIR, "fake-paystack.log") });
    step(`API :${API_PORT}`);
    start("api", process.execPath, ["src/server.js"], { cwd: apiDir, logFile: API_LOG });
    await waitFor(`http://127.0.0.1:${API_PORT}/health`, "API");
    if (isWeb) {
      if (!fs.existsSync(path.join(repoDir, ".next/BUILD_ID"))) throw new Error("No production web build found. Build it first:  NEXT_PUBLIC_API_URL=http://localhost:4000 NEXT_PUBLIC_SENTRY_DSN_FRONTEND=http://fakepublickey@127.0.0.1:4030/1 npm run build");
      // The DSN is baked into the build. A build made with the REAL one would report every test error to the real
      // Sentry project, so refuse it.
      const realDsn = (dir) => fs.readdirSync(dir, { recursive: true }).some((f) => /\.js$/.test(f) && /ingest(\.[a-z]+)?\.sentry\.io/.test(fs.readFileSync(path.join(dir, f), "utf8")));
      if (realDsn(path.join(repoDir, ".next/static")) || realDsn(path.join(repoDir, ".next/server"))) throw new Error("This web build contains a real Sentry DSN; the tests would report to the real project. Rebuild with NEXT_PUBLIC_SENTRY_DSN_FRONTEND=http://fakepublickey@127.0.0.1:4030/1");
      start("fake-sentry", process.execPath, [path.join(here, "fakes/sentry.js")], { cwd: apiDir, logFile: path.join(LOG_DIR, "fake-sentry.log") });
      step("web :3000 (next start)");
      start("web", process.execPath, [path.join(repoDir, "node_modules/next/dist/bin/next"), "start", "-p", "3000"], { cwd: repoDir, logFile: path.join(LOG_DIR, "web.log"), extraEnv: { NODE_ENV: "production" } });
      await waitFor("http://127.0.0.1:3000/", "web");
    }
  }

  step(`running ${suite}`);
  const output = [];
  const code = await new Promise((resolve) => {
    const t = spawn(process.execPath, [file], { cwd: isWeb ? e2eDir : here, env, stdio: ["ignore", "pipe", "pipe"] });
    const pipe = (stream, sink) => stream.on("data", (d) => { sink.write(d); output.push(d.toString()); });
    pipe(t.stdout, process.stdout); pipe(t.stderr, process.stderr);
    t.on("exit", (c) => resolve(c ?? 1));
  });
  const summary = output.join("").split("\n").filter((l) => /\d+ passed, \d+ failed/.test(l)).pop();
  // A suite must report a summary AND exit 0; a silent crash or an empty run must not look like a pass.
  const clean = code === 0 && summary && /\b0 failed\b/.test(summary) && !/^0 passed/.test(summary.trim());
  console.log(`\n[runner] ${suite}: ${summary?.trim() ?? "NO SUMMARY LINE"} (exit ${code}) -> ${clean ? "PASS" : "FAIL"}`);
  // On GitHub: annotate the failing checks and add the result to the job summary page.
  const failing = output.join("").split("\n").filter((l) => l.startsWith("FAIL"));
  if (process.env.GITHUB_ACTIONS) {
    if (!clean) {
      for (const l of failing.slice(0, 10)) console.log(`::error title=${suite} failed::${l.replace(/[\r\n%]/g, " ").slice(0, 300)}`);
      if (!failing.length) console.log(`::error title=${suite} failed::${summary?.trim() ?? "no result line; the suite crashed or stopped early (see the log)"}`);
    }
    if (process.env.GITHUB_STEP_SUMMARY) {
      const lines = [`### ${clean ? "✅" : "❌"} ${suite}: ${summary?.trim() ?? "no result line"}`];
      if (!clean && failing.length) lines.push("", "Failing checks:", "", ...failing.slice(0, 25).map((l) => "- `" + l.replace(/`/g, "'").slice(0, 220) + "`"));
      fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, lines.join("\n") + "\n\n");
    }
  }
  if (!clean) {
    console.log(`\n[runner] last lines of the API log:\n${tail(API_LOG)}`);
    if (children.some((c) => c.name === "web")) console.log(`\n[runner] last lines of the web log:\n${tail(path.join(LOG_DIR, "web.log"), 15)}`);
  }
  exitCode = clean ? 0 : 1;
} catch (e) {
  console.error(`[runner] ${e.message}`);
  console.log(`\n[runner] last lines of the API log:\n${tail(API_LOG)}`);
  exitCode = 1;
} finally {
  clearTimeout(killer);
  teardown();
}
process.exit(exitCode);
