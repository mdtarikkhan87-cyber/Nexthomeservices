// RULES FOR HOW ADS ARE RANKED, WHEN THEY ARE HIDDEN, AND WHAT RENEW DOES (Terms 4.3, 4.8, 4.12).
// Pure functions and constants only: no database, no clock (callers pass `now`), so every rule can
// be tested at its edges. Every number marked PLACEHOLDER is a starting point to tune, not a
// decision from the client; each is explained where it is defined.

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

// ---------------------------------------------------------------------------------------------
// RESPONSE RATE (Terms 4.8)
//
// An ENQUIRY is a conversation about one of the advertiser's listings in which the other person
// has written: it arrives when that person's first message is sent. It is ANSWERED once the
// advertiser has written anything in that conversation afterwards. (Replying implies reading, so
// "read" and "responded" are one signal. Follow-up messages in a thread are the same enquiry.)
//
// Only enquiries received in the last RESPONSE_WINDOW_DAYS count, so a bad month is forgiven.
// An enquiry COUNTS once it is answered, or once it has gone unanswered for RESPONSE_GRACE_HOURS.
// Until then it is "waiting": it can only help (once answered), never hurt. A late reply still
// counts as answered; how slow replies are is measured separately, as the typical reply time.
// ---------------------------------------------------------------------------------------------
const RESPONSE_WINDOW_DAYS = 30; // PLACEHOLDER: "persistently" low means low over a month, not a weekend
const RESPONSE_GRACE_HOURS = 48; // PLACEHOLDER: how long an enquiry may wait before it counts against you
const RESPONSE_MIN_PUBLIC = 3; // below this many counted enquiries no percentage is shown publicly ("New advertiser")
const RESPONSE_PRIOR_ANSWERED = 2; // ranking only: a new advertiser starts as if 2 of 2 were answered
const RESPONSE_PRIOR_COUNTED = 2; //   (benefit of the doubt, then the real record takes over)
const SPEED_FULL_HOURS = 24; // typical reply within this: no ranking penalty for speed
const SPEED_FLOOR_HOURS = 168; // typical reply at or beyond this (7 days): the speed factor bottoms out
const SPEED_FLOOR = 0.5; //   at this (never zero: slowness lowers an ad, it does not erase it)

// EXCLUSION FROM SEARCH (Terms 4.8: "temporarily exclude ... until you recommence reading and responding").
// An advertiser is hidden from search results when, in the window, at least EXCLUDE_MIN_COUNTED
// enquiries have counted AND fewer than EXCLUDE_BELOW_RATE of them were answered. With 5 counted
// that means 0 or 1 answered. RECOVERY IS AUTOMATIC AND IMMEDIATE: answering the waiting enquiries
// (late replies count) lifts the rate back over the line, and so does enough time passing for the
// ignored ones to leave the window. There is deliberately no stored "excluded" flag and no
// separate recovery threshold: the rule is evaluated from the real record each time, so it cannot
// get stuck, and nothing has to run to un-hide anyone.
const EXCLUDE_MIN_COUNTED = 5; // PLACEHOLDER: never hide anyone on a handful of enquiries
const EXCLUDE_BELOW_RATE = 0.3; // PLACEHOLDER

/**
 * @param enquiries [{ receivedAt: Date, repliedAt: Date | null }]
 * @returns { counted, answered, waiting, rate (0..1 | null), typicalReplyHours | null }
 *   rate is null when too few enquiries have counted to say anything fair.
 */
function summariseEnquiries(enquiries, now) {
  const windowStart = now.getTime() - RESPONSE_WINDOW_DAYS * DAY;
  let counted = 0;
  let answered = 0;
  let waiting = 0;
  const hours = [];
  for (const e of enquiries) {
    const at = e.receivedAt.getTime();
    if (at <= windowStart || at > now.getTime()) continue;
    const replied = e.repliedAt && e.repliedAt.getTime() <= now.getTime() ? e.repliedAt : null;
    if (replied) {
      counted++;
      answered++;
      hours.push(Math.max(0, (replied.getTime() - at) / HOUR));
    } else if (now.getTime() - at >= RESPONSE_GRACE_HOURS * HOUR) {
      counted++;
    } else {
      waiting++;
    }
  }
  hours.sort((a, b) => a - b);
  const mid = Math.floor(hours.length / 2);
  const typicalReplyHours = hours.length === 0 ? null : hours.length % 2 ? hours[mid] : (hours[mid - 1] + hours[mid]) / 2;
  return { counted, answered, waiting, rate: counted >= 1 ? answered / counted : null, typicalReplyHours };
}

const NO_ENQUIRIES = summariseEnquiries([], new Date());

/** 0..1 used only for ranking: the answered share (smoothed for new advertisers) times a speed factor. */
function responseScore(summary = NO_ENQUIRIES) {
  const smoothed = (summary.answered + RESPONSE_PRIOR_ANSWERED) / (summary.counted + RESPONSE_PRIOR_COUNTED);
  let speed = 1;
  const h = summary.typicalReplyHours;
  if (h !== null && h > SPEED_FULL_HOURS) {
    const t = Math.min(1, (h - SPEED_FULL_HOURS) / (SPEED_FLOOR_HOURS - SPEED_FULL_HOURS));
    speed = 1 - t * (1 - SPEED_FLOOR);
  }
  return smoothed * speed;
}

/** True when the record is bad enough to hide the advertiser's ads from search (before any exemption). */
function hasPersistentlyLowResponse(summary = NO_ENQUIRIES) {
  return summary.counted >= EXCLUDE_MIN_COUNTED && summary.answered / summary.counted < EXCLUDE_BELOW_RATE;
}

/** What the public sees next to an ad or profile: a percentage and a typical reply time, nothing about volume. */
function publicResponse(summary = NO_ENQUIRIES) {
  const rated = summary.counted >= RESPONSE_MIN_PUBLIC && summary.rate !== null;
  return {
    rated,
    ratePercent: rated ? Math.round(summary.rate * 100) : null,
    typicalReplyHours: rated && summary.typicalReplyHours !== null ? Math.round(summary.typicalReplyHours * 10) / 10 : null,
    windowDays: RESPONSE_WINDOW_DAYS,
  };
}

// ---------------------------------------------------------------------------------------------
// BOLD ADS and the "Boosted" exemption (Terms 4.3, 4.8)
//
// A Bold Ad is a listing whose `boldUntil` is in the future.
//
// CONFIRMED BY THE CLIENT (2026-12-31): "Bold" (clause 4.3) and "Boosted" (clause 4.8) are the
// same feature. A Boosted ad IS a Bold ad that is currently active, and Boosted ads are exempt
// from the response-rate EXCLUSION. Also confirmed: an ad ranks as Bold for the period paid for
// and drops back to basic automatically when it ends (isBold compares boldUntil with `now` on
// every request; nothing has to run). That exemption is its own rule below, nothing else in the ranking
// knows about it: to separate the two features later, set BOLD_COUNTS_AS_BOOSTED to false (or
// replace boostedBy) and nothing else changes.
// ---------------------------------------------------------------------------------------------
const BOLD_COUNTS_AS_BOOSTED = true;

function isBold(listing, now) {
  return Boolean(listing.boldUntil) && listing.boldUntil.getTime() > now.getTime();
}

/** Each rule says "this listing is Boosted right now". Add or remove entries to change what Boosted means. */
const BOOSTED_RULES = [(listing, now) => BOLD_COUNTS_AS_BOOSTED && isBold(listing, now)];
const isBoosted = (listing, now) => BOOSTED_RULES.some((rule) => rule(listing, now));
/** Terms 4.8: Boosted ads are not excluded from search during the period they are Boosted. */
const isExemptFromExclusion = (listing, now) => isBoosted(listing, now);

// ---------------------------------------------------------------------------------------------
// BOLD PAUSE (client, 2026-12-31): Bold time only runs while the ad can be seen.
//
// An ad is VISIBLE when it is approved (status live), published and available: the same test
// search uses. When a Bold ad stops being visible (the owner unpublishes it or marks it rented or
// sold, an edit sends it back to review, an admin rejects it, the account asks to be deleted), the
// time left is stored in boldPausedSeconds and boldUntil is cleared, so it is not Bold anywhere
// while hidden. When it is visible again the time left starts running from that moment. There is
// no limit on how long an ad can stay paused, and pausing many times never adds or loses time.
// lib/listing-write.js applies this on every write that can change visibility.
// ---------------------------------------------------------------------------------------------
const isVisible = (l) => l.status === "live" && l.isPublished === true && l.availability === "available";

/** The Bold fields to write when a listing changes from `before` to `after`; null when Bold is unaffected. */
function boldPauseChange(before, after, now) {
  if (isVisible(before) && !isVisible(after) && isBold(before, now)) {
    return { boldUntil: null, boldPausedSeconds: Math.max(1, Math.ceil((before.boldUntil.getTime() - now.getTime()) / 1000)) };
  }
  if (isVisible(after) && before.boldPausedSeconds != null) {
    return { boldUntil: new Date(now.getTime() + before.boldPausedSeconds * 1000), boldPausedSeconds: null };
  }
  return null;
}

// ---------------------------------------------------------------------------------------------
// RANKING (Terms 4.3, 4.8, 4.12)
//
//   1. Bold Ads come first, above ordinary ads (4.3).
//   2. Inside each group, by rankScore = recency × (0.4 + 0.6 × responseScore):
//        recency halves every RANK_HALF_LIFE_DAYS, counted from the LATER of the listing's creation
//        and its last Renew (4.12), so a renewed ad is placed as newly bumped. Response score is
//        0..1 (above). The 0.4 floor means a slow responder is placed lower than an equivalent ad
//        but is not buried under much older ones.
//   3. Ties: more recently bumped first, then id (so the order is stable).
// Response rate counts for Bold ads too (it ranks them among the Bold group); only the exclusion
// has an exemption.
// ---------------------------------------------------------------------------------------------
const RANK_HALF_LIFE_DAYS = 14; // PLACEHOLDER
const RANK_RESPONSE_FLOOR = 0.4; // PLACEHOLDER
const RENEW_COOLDOWN_HOURS = 24; // PLACEHOLDER: one Renew per day per ad, so Renew can't be used to sit permanently on top

const rankTime = (listing) => Math.max(listing.createdAt.getTime(), listing.renewedAt ? listing.renewedAt.getTime() : 0);

function rankScore(listing, summary, now) {
  const ageDays = Math.max(0, (now.getTime() - rankTime(listing)) / DAY);
  const recency = Math.pow(0.5, ageDays / RANK_HALF_LIFE_DAYS);
  return recency * (RANK_RESPONSE_FLOOR + (1 - RANK_RESPONSE_FLOOR) * responseScore(summary));
}

/**
 * @param candidates [{ id, landlordId, createdAt, renewedAt, boldUntil }]
 * @param statsByLandlord Map<landlordId, summary> (missing = no enquiries yet)
 * @returns { ranked: [{ id, bold, score }], hiddenIds: [id] } best first. hiddenIds are listings left
 *   out because their advertiser's response rate is persistently low (and the ad isn't exempt).
 */
function rankListings(candidates, statsByLandlord, now) {
  const ranked = [];
  const hiddenIds = [];
  for (const l of candidates) {
    const summary = statsByLandlord.get(l.landlordId);
    if (summary && hasPersistentlyLowResponse(summary) && !isExemptFromExclusion(l, now)) {
      hiddenIds.push(l.id);
      continue;
    }
    ranked.push({ id: l.id, bold: isBold(l, now), score: rankScore(l, summary, now), time: rankTime(l) });
  }
  ranked.sort((a, b) => Number(b.bold) - Number(a.bold) || b.score - a.score || b.time - a.time || (a.id < b.id ? -1 : 1));
  return { ranked: ranked.map(({ id, bold, score }) => ({ id, bold, score })), hiddenIds };
}

// ---------------------------------------------------------------------------------------------
// RENEW (Terms 4.12)
// Reposts the ad as bumped in the ranking. It never touches createdAt, so the "Posted X days ago"
// badge is unchanged and the ad does NOT become "New Today". One Renew per cooldown.
// ---------------------------------------------------------------------------------------------
function renewStatus(listing, now) {
  const last = rankTime(listing);
  const next = new Date(last + RENEW_COOLDOWN_HOURS * HOUR);
  return { allowed: now.getTime() >= next.getTime(), nextRenewAt: next };
}

module.exports = {
  RESPONSE_WINDOW_DAYS,
  RESPONSE_GRACE_HOURS,
  RESPONSE_MIN_PUBLIC,
  EXCLUDE_MIN_COUNTED,
  EXCLUDE_BELOW_RATE,
  RENEW_COOLDOWN_HOURS,
  RANK_HALF_LIFE_DAYS,
  BOLD_COUNTS_AS_BOOSTED,
  summariseEnquiries,
  responseScore,
  hasPersistentlyLowResponse,
  publicResponse,
  isBold,
  isBoosted,
  isExemptFromExclusion,
  isVisible,
  boldPauseChange,
  rankTime,
  rankScore,
  rankListings,
  renewStatus,
};
