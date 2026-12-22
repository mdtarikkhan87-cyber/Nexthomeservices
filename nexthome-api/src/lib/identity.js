// Verification Check helpers (Terms 5.12.4): the date of birth an individual enters, and
// the extra documents a company registration needs.

// Terms 2.3: "You must be at least 18 years old to register".
const MIN_AGE_YEARS = 18;
const OLDEST_BIRTH_YEAR = 1900;

// The company documents, in the order they are shown. The third thing a company
// registration must supply, the representative's government ID, is the ordinary role
// document (UserRole.documentUrl), so it is not listed here.
const COMPANY_DOCUMENTS = [
  { kind: "cac_certificate", field: "cacCertificateUrl", label: "CAC registration certificate" },
  { kind: "proof_of_address", field: "proofOfAddressUrl", label: "Proof of address" },
];

// Parses "YYYY-MM-DD" as a calendar date (no time, no time zone) and checks it is a real
// date, not in the future, not absurdly old, and that the person is at least 18 today.
// Returns { ok: true, date } with a Date at 00:00 UTC (what a DATE column stores), or
// { ok: false, message }.
function parseDateOfBirth(value, now = new Date()) {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value.trim())) {
    return { ok: false, message: "Enter your date of birth as a date, for example 1990-05-17." };
  }
  const [y, m, d] = value.trim().split("-").map(Number);
  const date = new Date(Date.UTC(y, m - 1, d));
  // Date.UTC rolls 31 February over into March: a real date reads back the same.
  if (date.getUTCFullYear() !== y || date.getUTCMonth() !== m - 1 || date.getUTCDate() !== d) {
    return { ok: false, message: "That date of birth isn't a real date." };
  }
  if (y < OLDEST_BIRTH_YEAR) return { ok: false, message: "That date of birth doesn't look right." };
  const today = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  if (date.getTime() > today) return { ok: false, message: "Your date of birth can't be in the future." };
  const eighteenthBirthday = Date.UTC(y + MIN_AGE_YEARS, m - 1, d);
  if (eighteenthBirthday > today) return { ok: false, message: "You must be at least 18 years old to register." };
  return { ok: true, date };
}

// A DATE column read back as "YYYY-MM-DD" (or null).
function formatDateOnly(date) {
  return date instanceof Date && !Number.isNaN(date.getTime()) ? date.toISOString().slice(0, 10) : null;
}

module.exports = { MIN_AGE_YEARS, COMPANY_DOCUMENTS, parseDateOfBirth, formatDateOnly };
