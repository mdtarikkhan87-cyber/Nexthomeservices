const { isBold } = require("./ad-rules");

// Shapes a Listing for LIST responses (search, "my listings", saved).
//
// A card only ever shows the cover photo (`photoUrl`), so the full
// `galleryUrls` array is replaced by a count. The complete gallery is still
// returned by GET /listings/:id, which is where it's actually displayed.
// When galleries were inline base64 this was the difference between a 9 MB
// and a few-KB list response; with S3 URLs it's still the right shape.
function toListItem(listing) {
  // boldUntil (when the paid period ends) and boldPausedSeconds (Bold time kept while the ad is
  // hidden) are the owner's business: the public only learns isBold.
  const { galleryUrls, boldUntil, boldPausedSeconds, ...rest } = listing;
  // isBold is computed here, once, so every list and detail response agrees on whether a Bold
  // Ad is still running (boldUntil alone would make each client compare dates itself).
  return { ...rest, galleryCount: Math.max(galleryUrls ? galleryUrls.length : 0, 1), isBold: isBold(listing, new Date()) };
}

module.exports = { toListItem };
