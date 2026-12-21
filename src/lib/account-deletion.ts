// Shared wording and dates for account deletion, so the Account page, the login
// banner and the cancel screen never disagree.

/** How long an account can still be restored after asking to delete it. The server
    decides the real date (nexthome-api GRACE_DAYS); this is only used to word the
    warning before the request is made. */
export const ACCOUNT_DELETION_GRACE_DAYS = 30;

/** "18 January 2027". UTC on purpose: the API words the same date in UTC in its own
    messages, so a user never sees two different days for one deletion. */
export function formatDeletionDate(iso: string): string {
  return new Date(iso).toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric", timeZone: "UTC" });
}

/** The line shown on the login page after the owner is signed out by their own
    deletion request. Same sentence the API returns. */
export function deletionPendingMessage(iso: string): string {
  return `Your account is scheduled for deletion on ${formatDeletionDate(iso)}. Log in to cancel.`;
}

/** True once the date has passed, i.e. the cancellation period is over. */
export function isGracePeriodOver(iso: string, now: Date = new Date()): boolean {
  return new Date(iso).getTime() <= now.getTime();
}

/** A valid ISO date from an untrusted query-string value, or null. */
export function parseDeletionDateParam(value: string | null): string | null {
  if (!value) return null;
  const t = Date.parse(value);
  return Number.isNaN(t) ? null : new Date(t).toISOString();
}
