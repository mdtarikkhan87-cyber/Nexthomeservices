// Ends access for accounts whose PAID subscription period has ended (Terms 5.3; no free tier). Nothing
// else has to run for that to be true (every read of an account settles it first, see
// lib/subscription-settle.js); this job only makes sure accounts nobody is reading settle too, and
// is safe to run as often as you like (it is idempotent). An admin comp has no end date and is
// never touched.
//
//   node scripts/expire-subscriptions.js              # DRY RUN: only counts who would revert (the default)
//   node scripts/expire-subscriptions.js --execute    # really revert them
//   node scripts/expire-subscriptions.js --execute --allow-remote-database
//
// It is cheap and reversible in spirit (the next payment re-activates), but it follows the same
// rules as the other jobs: dry-run unless --execute, and a database that is not on this machine
// needs --allow-remote-database as a second, deliberate switch.
require("dotenv").config();

const prisma = require("../src/lib/prisma");
const { settleExpiredSubscriptions } = require("../src/lib/subscription-settle");

const args = process.argv.slice(2);
const execute = args.includes("--execute");
const allowRemote = args.includes("--allow-remote-database");
const unknown = args.filter((a) => !["--execute", "--allow-remote-database"].includes(a));

async function main() {
  if (unknown.length) throw new Error(`Unknown option: ${unknown[0]}`);
  const host = new URL(process.env.DATABASE_URL).hostname;
  const local = ["localhost", "127.0.0.1", "::1", "[::1]"].includes(host);
  if (execute && !local && !allowRemote) throw new Error(`Refusing to --execute: the database is at "${host}", not on this machine. Add --allow-remote-database only if you mean it.`);
  const now = new Date();
  console.log(`Subscription expiry: ${execute ? "EXECUTE" : "DRY RUN (nothing will be changed)"}`);
  console.log(`  database: ${host}${local ? " (local)" : " (REMOTE)"}`);
  console.log(`  as of:    ${now.toISOString()}`);
  const due = await prisma.userRole.count({ where: { role: "landlord", subscriptionState: "active", subscriptionExpiresAt: { not: null, lte: now } } });
  if (!execute) {
    console.log(`  would end access (paid period over): ${due} account(s). Re-run with --execute to do it.`);
    return;
  }
  const { settled } = await settleExpiredSubscriptions({ now, notify: false });
  console.log(`  ended access (paid period over): ${settled} account(s).`);
}

main()
  .catch((err) => {
    console.error(err.message || err);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
