// Permanently removes accounts whose deletion grace period is over.
//
//   node scripts/purge-deleted-accounts.js                       # DRY RUN: only reports (the default)
//   node scripts/purge-deleted-accounts.js --execute             # really purge (local database only)
//   node scripts/purge-deleted-accounts.js --execute --allow-remote-database
//                                                                # really purge a NON-local database (production)
//
// Options:
//   --now=<ISO date>     pretend it is this date (to test grace expiry). Never with --execute
//                        on a non-local database.
//   --user-id=<id>       only this account
//   --limit=<n>          at most n accounts this run (default 50)
//   --json               print the full report as JSON
//
// SAFETY
//   * Dry-run unless --execute is given. A dry run reads the database and lists the
//     files it WOULD delete; it changes nothing.
//   * --execute against a database that is not on this machine needs the second,
//     deliberate switch --allow-remote-database. Production runs it from the
//     scheduled Railway service (see README: "Account deletion").
//   * --execute with --now is refused against a non-local database: a wrong clock
//     must never be able to purge accounts early in production. A dry run may
//     simulate a date anywhere, because it writes nothing.
//   * Exit code is 1 if any account was skipped or the run failed, so a scheduler
//     marks the run as failed and someone looks at it.
//
// What it deletes and keeps is described at the top of src/lib/account-purge.js.

require("dotenv").config();

const { purgeDueAccounts } = require("../src/lib/account-purge");
const prisma = require("../src/lib/prisma");

function parseArgs(argv) {
  const opts = { execute: false, allowRemote: false, json: false, limit: 50, now: null, userId: undefined };
  for (const arg of argv) {
    if (arg === "--execute") opts.execute = true;
    else if (arg === "--allow-remote-database") opts.allowRemote = true;
    else if (arg === "--json") opts.json = true;
    else if (arg.startsWith("--now=")) opts.now = arg.slice("--now=".length);
    else if (arg.startsWith("--user-id=")) opts.userId = arg.slice("--user-id=".length);
    else if (arg.startsWith("--limit=")) opts.limit = Number(arg.slice("--limit=".length));
    else throw new Error(`Unknown option: ${arg}`);
  }
  if (!Number.isInteger(opts.limit) || opts.limit < 1) throw new Error("--limit must be a positive whole number.");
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

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const host = databaseHost();
  const local = isLocalHost(host);
  const dryRun = !opts.execute;

  let now = new Date();
  if (opts.now) {
    if (!local && opts.execute) {
      throw new Error("Refusing --now with --execute: a simulated date can only purge a database on this machine.");
    }
    now = new Date(opts.now);
    if (Number.isNaN(now.getTime())) throw new Error("--now is not a valid date.");
  }
  if (opts.execute && !local && !opts.allowRemote) {
    throw new Error(
      `Refusing to --execute: the database is at "${host}", not on this machine. ` +
        "Add --allow-remote-database only if you really mean to purge that database.",
    );
  }

  console.log(`Account purge: ${dryRun ? "DRY RUN (nothing will be changed)" : "EXECUTE"}`);
  console.log(`  database: ${host}${local ? " (local)" : " (REMOTE)"}`);
  console.log(`  as of:    ${now.toISOString()}${opts.now ? " (simulated)" : ""}`);

  const summary = await purgeDueAccounts({ now, dryRun, limit: opts.limit, userId: opts.userId });
  console.log(`  storage:  ${summary.storage}`);
  console.log(`  due:      ${summary.due} account(s)`);

  for (const r of summary.results) {
    const files = r.filesToDelete ? `${r.filesToDelete.length} file(s)` : "";
    const extra = r.status === "skipped" ? ` -- ${r.reason}` : "";
    console.log(`  - ${r.userId}: ${r.status}${files ? ` (${files})` : ""}${extra}`);
    if (r.auditLogEntriesAnonymized !== undefined) {
      console.log(
        `      audit entries: ${r.auditLogEntriesAnonymizedById} by account id, ${r.auditLogEntriesAnonymizedByName} by name (legacy, no id), ${r.auditLogEntriesLeftAmbiguous} left ambiguous`,
      );
    }
    if (r.auditLogEntriesLeftAmbiguous) {
      console.log(`      ${r.auditLogEntriesLeftAmbiguous} audit entr(ies) left named: another account has the same name and role`);
    }
    if (r.failures) for (const f of r.failures) console.log(`      could not delete ${f.key}: ${f.error}`);
  }
  if (dryRun) console.log(`Dry run: ${summary.wouldPurge} account(s) would be purged. Re-run with --execute to do it.`);
  else console.log(`Done: ${summary.purged} purged, ${summary.skipped} skipped.`);
  if (opts.json) console.log(JSON.stringify(summary, null, 2));

  return summary.skipped > 0 ? 1 : 0;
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
