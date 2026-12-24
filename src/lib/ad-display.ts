import type { LandlordResponse } from "./types";

// How the paid-ad and response-rate features are WORDED. Presentation only: what counts as a
// response, who is ranked where, and who is hidden is decided by the server
// (nexthome-api/src/lib/ad-rules.js). Nothing here recalculates any of it.

/**
 * "New Today" or "Posted N days ago", from the day the ad was FIRST posted (`createdAt`) and
 * nothing else. Renewing an ad (Terms 4.12) moves it up the results but does not change this, so
 * a renewed ad is never shown as "New Today". Compared by calendar day in the viewer's time zone.
 */
export function postedLabel(createdAt: string | undefined, now: Date = new Date()): { label: string; isNew: boolean } | null {
  if (!createdAt) return null;
  const posted = new Date(createdAt);
  if (Number.isNaN(posted.getTime())) return null;
  const startOfDay = (d: Date) => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  const days = Math.max(0, Math.round((startOfDay(now) - startOfDay(posted)) / 86_400_000));
  if (days === 0) return { label: "New Today", isNew: true };
  if (days === 1) return { label: "Posted yesterday", isNew: false };
  return { label: `Posted ${days} days ago`, isNew: false };
}

/** "within an hour", "within 3 hours", "within 2 days". */
export function replyTimeLabel(hours: number): string {
  if (hours < 1) return "within an hour";
  if (hours < 24) {
    const h = Math.round(hours);
    return `within ${h} ${h === 1 ? "hour" : "hours"}`;
  }
  const d = Math.round(hours / 24);
  return `within ${d} ${d === 1 ? "day" : "days"}`;
}

/** The public line under an ad or on a profile (Terms 4.8). A new advertiser has no percentage yet. */
export function responseLine(r: LandlordResponse | undefined): { text: string; rated: boolean } {
  if (!r || !r.rated || r.ratePercent === null) return { text: "New advertiser", rated: false };
  const reply = r.typicalReplyHours !== null ? ` · usually replies ${replyTimeLabel(r.typicalReplyHours)}` : "";
  return { text: `Replies to ${r.ratePercent}% of enquiries${reply}`, rated: true };
}
