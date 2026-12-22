// Date of birth for the Verification Check (Terms 5.12.4). The same rules as the API
// (nexthome-api/src/lib/identity.js), so a mistake is caught before the request is made;
// the API is what actually enforces them.

const MIN_AGE_YEARS = 18;
const OLDEST_BIRTH_YEAR = 1900;

const pad = (n: number) => String(n).padStart(2, "0");
const toIso = (y: number, m: number, d: number) => `${String(y).padStart(4, "0")}-${pad(m)}-${pad(d)}`;

/** The latest date of birth that is still 18 or over today, as "YYYY-MM-DD" (the `max` of a date input). */
export function latestAdultBirthDate(now = new Date()): string {
  return toIso(now.getFullYear() - MIN_AGE_YEARS, now.getMonth() + 1, now.getDate());
}

/** Returns a message to show the person, or null when the date is acceptable. */
export function dateOfBirthError(value: string, now = new Date()): string | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return "Enter your date of birth.";
  const [y, m, d] = value.split("-").map(Number);
  const real = new Date(Date.UTC(y, m - 1, d));
  if (real.getUTCFullYear() !== y || real.getUTCMonth() !== m - 1 || real.getUTCDate() !== d) return "That isn't a real date.";
  if (y < OLDEST_BIRTH_YEAR) return "That date of birth doesn't look right.";
  const today = toIso(now.getFullYear(), now.getMonth() + 1, now.getDate());
  if (value > today) return "Your date of birth can't be in the future.";
  if (value > latestAdultBirthDate(now)) return "You must be at least 18 years old to register.";
  return null;
}
