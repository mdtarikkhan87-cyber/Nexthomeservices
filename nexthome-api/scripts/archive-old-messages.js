// Archives messages that are more than 60 days old (Terms 4.9). ARCHIVES, never deletes:
// an archived message is hidden from the two people in the conversation and stays in the
// database, where an admin can still read it. Messages are counted from when they were sent.
//
//   node scripts/archive-old-messages.js                       # DRY RUN: only reports (the default)
//   node scripts/archive-old-messages.js --execute             # really archive (local database only)
//   node scripts/archive-old-messages.js --execute --allow-remote-database
//                                                              # really archive a NON-local database (production)
//
// Options:
//   --now=<ISO date>     pretend it is this date (to test the 60-day cutoff). Never with --execute
//                        on a non-local database.
//   --json               print the full report as JSON
//
// SAFETY (the same rules as scripts/purge-deleted-accounts.js)
//   * Dry-run unless --execute is given. A dry run only counts; it writes nothing.
//   * --execute against a database that is not on this machine needs the second,
//     deliberate switch --allow-remote-database.
//   * --execute with --now is refused against a non-local database: a wrong clock must
//     never be able to archive messages early in production. A dry run may simulate a
//     date anywhere, because it writes nothing.
//   * Safe to run again and again: it only ever sets archivedAt on messages that don't have
//     it yet, and an interrupted run resumes where it stopped.
//   * Exit code 1 if the run failed, so a scheduler marks it failed.
//
// What counts as archivable, and what is not touched, is described at the top of
// src/lib/message-archive.js.

require("dotenv").config();

const { archiveOldMessages } = require("../src/lib/message-archive");
const prisma = require("../src/lib/prisma");

function parseArgs(argv) {
  const opts = { execute: false, allowRemote: false, json: false, now: null };
  for (const arg of argv) {
    if (arg === "--execute") opts.execute = true;
    else if (arg === "--allow-remote-database") opts.allowRemote = true;
    else if (arg === "--json") opts.json = true;
    else if (arg.startsWith("--now=")) opts.now = arg.slice("--now=".length);
    else throw new Error(`Unknown option: ${arg}`);
  }
  return opts;
}

// Host only: the connection string holds the password and must never be printed.
function databaseHost() {
  const raw = process.env.DATABASE_URL;
  if (!raw) throw new Error("DATABASE_URL is not set.");
  try {
    return new URL(raw).hostname;
  } catch {
    throw new Error("DATABASE_URL is not a valid URL.");
  }
}

const isLocalHost = (host) => ["localhost", "127.0.0.1", "::1", "[::1]"].includes(host);
const n = (x) => String(x).padStart(8);

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const host = databaseHost();
  const local = isLocalHost(host);
  const dryRun = !opts.execute;

  let now = new Date();
  if (opts.now) {
    if (!local && opts.execute) {
      throw new Error("Refusing --now with --execute: a simulated date can only archive messages in a database on this machine.");
    }
    now = new Date(opts.now);
    if (Number.isNaN(now.getTime())) throw new Error("--now is not a valid date.");
  }
  if (opts.execute && !local && !opts.allowRemote) {
    throw new Error(
      `Refusing to --execute: the database is at "${host}", not on this machine. ` +
        "Add --allow-remote-database only if you really mean to archive messages in that database.",
    );
  }

  console.log(`Message archive: ${dryRun ? "DRY RUN (nothing will be changed)" : "EXECUTE"}`);
  console.log(`  database: ${host}${local ? " (local)" : " (REMOTE)"}`);
  console.log(`  as of:    ${now.toISOString()}${opts.now ? " (simulated)" : ""}`);

  const r = await archiveOldMessages({ now, dryRun });
  console.log(`  archives: messages sent before ${r.cutoff} (${r.archiveAfterDays} days before "as of")`);
  console.log("");
  console.log(`                      ${"BEFORE".padStart(8)} ${(dryRun ? "AFTER*" : "AFTER").padStart(8)}`);
  console.log(`  all messages        ${n(r.before.total)} ${n(r.after.total)}`);
  console.log(`  visible to users    ${n(r.before.visible)} ${n(r.after.visible)}`);
  console.log(`  archived            ${n(r.before.archived)} ${n(r.after.archived)}`);
  console.log("");
  console.log(
    `  ${dryRun ? "would archive" : "archived"}: ${dryRun ? r.eligible.messages : r.archivedNow} message(s) in ${r.eligible.conversations} conversation(s)` +
      (r.eligible.oldestSent ? `, sent between ${r.eligible.oldestSent} and ${r.eligible.newestSent}` : ""),
  );
  if (dryRun) console.log("  * projected. Dry run: nothing was written. Re-run with --execute to do it.");
  else console.log("  Nothing was deleted: archived messages are still in the database and readable by an admin.");
  if (opts.json) console.log(JSON.stringify(r, null, 2));
  return 0;
}

main()
  .then((code) => {
    process.exitCode = code;
  })
  .catch((err) => {
    console.error(err.message || err);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
