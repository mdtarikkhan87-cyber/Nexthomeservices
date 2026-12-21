// Turns a value stored in the database into the S3 object (or local dev file) it
// refers to. The database holds uploads in three different shapes:
//
//   - a raw KEY:          "documents/<userId>/<uuid>-id.pdf"   (UserRole.documentUrl),
//                         "ads-pending/<userId>/<uuid>-ad.png" (a pending Advertisement.imageUrl)
//   - a public S3 URL:    "https://<bucket>.s3.<region>.amazonaws.com/listings/..."
//                         (Listing.photoUrl / galleryUrls, ServiceListing.photoUrl,
//                         a live Advertisement.imageUrl)
//   - a dev-mode URL:     "<api>/dev-fake-file/<key>" (local disk, no AWS configured)
//   - anything else:      an external image (Unsplash in the seed data, or any
//                         https URL a user pasted). NOT ours, never touched.
//
// The purge deletes objects by the keys read from the rows themselves (not by
// guessing a prefix), so this is the single place that decides what counts as
// "ours". Be strict: a wrong answer here is the difference between cleaning up
// and deleting somebody else's file.

const KEY_FOLDERS = ["documents", "listings", "ads", "ads-pending"];

// The host our own public S3 URLs have, or null when S3 isn't configured.
function ownBucketHost(env = process.env) {
  if (!env.AWS_S3_BUCKET || !env.AWS_REGION) return null;
  return `${env.AWS_S3_BUCKET}.s3.${env.AWS_REGION}.amazonaws.com`.toLowerCase();
}

// A key we would ever have generated: under one of our folders, no traversal.
function isSafeKey(key) {
  if (typeof key !== "string" || key.length === 0 || key.length > 1024) return false;
  if (key.startsWith("/") || key.includes("..") || key.includes("\\") || key.includes("\0")) return false;
  const parts = key.split("/");
  return parts.length >= 2 && parts.every(Boolean) && KEY_FOLDERS.includes(parts[0]);
}

// Returns one of:
//   { kind: "key", key }       an object in OUR bucket (or, with no S3 configured, a local dev file)
//   { kind: "local", key }     a dev-mode /dev-fake-file/ URL: a file under uploads/
//   { kind: "external", value } not ours: left alone
//   null                       nothing stored
function classifyStoredValue(value, { host = ownBucketHost() } = {}) {
  if (typeof value !== "string" || value.trim() === "") return null;
  const v = value.trim();

  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(v)) {
    return isSafeKey(v) ? { kind: "key", key: v } : { kind: "external", value: v };
  }

  let url;
  try {
    url = new URL(v);
  } catch {
    return { kind: "external", value: v };
  }

  if (url.pathname.startsWith("/dev-fake-file/")) {
    let key;
    try {
      key = decodeURIComponent(url.pathname.slice("/dev-fake-file/".length));
    } catch {
      return { kind: "external", value: v };
    }
    return isSafeKey(key) ? { kind: "local", key } : { kind: "external", value: v };
  }

  if (host && url.hostname.toLowerCase() === host) {
    let key;
    try {
      key = decodeURIComponent(url.pathname.slice(1));
    } catch {
      return { kind: "external", value: v };
    }
    return isSafeKey(key) ? { kind: "key", key } : { kind: "external", value: v };
  }

  return { kind: "external", value: v };
}

// "documents/<userId>/…" for the folder a key is in and the owner segment, or null.
function ownerPrefixOf(key, userId) {
  const folder = key.split("/")[0];
  return `${folder}/${userId}/`;
}

module.exports = { KEY_FOLDERS, ownBucketHost, isSafeKey, classifyStoredValue, ownerPrefixOf };
