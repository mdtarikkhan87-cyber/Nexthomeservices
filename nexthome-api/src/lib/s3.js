const {
  S3Client,
  PutObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  CopyObjectCommand,
  DeleteObjectCommand,
  ListObjectsV2Command,
} = require("@aws-sdk/client-s3");
const { getSignedUrl } = require("@aws-sdk/s3-request-presigner");
const { v4: uuidv4 } = require("uuid");

const { extensionForType } = require("./upload-policy");

// Lazily created — NOT at module load time. Building this eagerly (the
// previous version of this file) crashes the whole server on startup if
// AWS_REGION isn't set yet, since the AWS SDK treats an empty string
// differently from "not configured". Every function below checks
// isConfigured() first and falls back to a dev-mode response instead.
let s3Client = null;
function isConfigured() {
  return Boolean(
    process.env.AWS_REGION &&
      process.env.AWS_ACCESS_KEY_ID &&
      process.env.AWS_SECRET_ACCESS_KEY &&
      process.env.AWS_S3_BUCKET,
  );
}
function getClient() {
  if (!s3Client) {
    s3Client = new S3Client({
      region: process.env.AWS_REGION,
      credentials: {
        accessKeyId: process.env.AWS_ACCESS_KEY_ID,
        secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY,
      },
    });
  }
  return s3Client;
}

// Returns a short-lived URL the FRONTEND uploads the file to directly
// (browser -> S3, never touching our server, keeping large file uploads
// off our backend entirely). `purpose` controls the folder + whether the
// object should be publicly readable:
//   "listing-photo"   -> public (anyone can view a live listing's photos)
//   "ad-image"        -> public (anyone can view a live ad's creative)
//   "ad-image-pending"-> private (an ad's creative until an admin approves it;
//                         admins view it through a signed URL, and approval
//                         moves it to the public ads/ prefix — see
//                         copyObject/deleteObject below and admin.routes.js)
//   "trust-document"  -> private (only admins should ever see these)
//
// DEV MODE (NODE_ENV !== "production" only): if AWS isn't configured, returns
// a fake placeholder URL instead of failing — lets you build/test the upload
// flow's shape (the request/response contract) before an AWS account exists.
// In production this throws instead — see below. `baseUrl` is the
// caller's own live origin (see uploads.routes.js), NOT a hardcoded
// "localhost:4000" — that was reachable from a developer's own machine
// running the backend locally, but was returned to EVERY caller including
// real visitors on the live site, whose browsers have nothing listening on
// their own localhost:4000. Pointing this at the actual backend host means
// the URL at least resolves to a real server (see app.js's dev-fake-upload/
// dev-fake-file handlers) — but it is still not durable storage: Railway's
// filesystem is ephemeral, so anything saved this way is gone on the next
// deploy or restart. Set up real AWS S3 credentials to replace this.
const PUBLIC_PURPOSES = ["listing-photo", "ad-image"];
// ads-pending/ is deliberately NOT under ads/: the bucket policy grants public
// read on the prefix "ads/" (with the slash), which does not match
// "ads-pending/…", so pending creatives stay private.
const FOLDER_BY_PURPOSE = { "trust-document": "documents", "ad-image": "ads", "ad-image-pending": "ads-pending" };

async function getPresignedUploadUrl({ purpose, fileName, fileType, fileSize, userId, baseUrl }) {
  const folder = FOLDER_BY_PURPOSE[purpose] || "listings";
  // fileName is user-supplied: keep only a safe basename so it can't add path
  // segments to the key (or odd characters to the public URL).
  const baseName = String(fileName).split(/[\\/]/).pop().replace(/\.[^.]*$/, "").replace(/[^A-Za-z0-9._-]/g, "_").slice(-90) || "file";
  // The extension comes from the validated MIME type (see upload-policy.js),
  // not from the user's file name, so the key can never claim a type the
  // upload isn't. A caller that skipped validation gets no extension rather
  // than a trusted-looking one.
  const ext = extensionForType(fileType);
  const key = `${folder}/${userId}/${uuidv4()}-${baseName}${ext ? "." + ext : ""}`;
  const isPublic = PUBLIC_PURPOSES.includes(purpose);

  if (!isConfigured()) {
    // Never hand out a fake local URL in production: the file would be
    // written to Railway's ephemeral disk and lost on the next deploy, while
    // the user was told the upload worked. assertEnv() should already have
    // refused to boot; this is the runtime backstop.
    if (process.env.NODE_ENV === "production") {
      throw new Error("S3 is not configured (AWS_REGION/AWS_ACCESS_KEY_ID/AWS_SECRET_ACCESS_KEY/AWS_S3_BUCKET) — refusing to use local-disk uploads in production.");
    }
    console.log(`[DEV S3 — AWS env vars not set] Would upload to key: ${key} (${fileType})`);
    // Local dev only: a pending ad image also gets a (local) URL, so the whole
    // ad flow still renders on a machine with no AWS account. There is nothing
    // private about local-disk storage, and none of this runs in production.
    return {
      uploadUrl: `${baseUrl}/dev-fake-upload/${key}`,
      key,
      publicUrl: isPublic || purpose === "ad-image-pending" ? `${baseUrl}/dev-fake-file/${key}` : null,
      dev: true,
    };
  }

  // No per-object ACL here — every bucket created since April 2023 defaults
  // to "Bucket owner enforced" (Object Ownership), which disables ACLs
  // entirely; a PutObjectCommand carrying ACL: "public-read" against such a
  // bucket fails outright. Public read for listings/ and ads/ is granted by
  // a bucket policy scoped to those prefixes instead (see the setup notes
  // this project's README/setup guide), which works regardless of Object
  // Ownership setting and doesn't require "Block Public Access" disabled
  // for ACLs at all — only for bucket policies.
  // ContentLength is part of the signature: S3 rejects a PUT whose body isn't
  // exactly the size the (already limit-checked) request declared, so the
  // size cap can't be bypassed by uploading something bigger to the URL.
  const command = new PutObjectCommand({
    Bucket: process.env.AWS_S3_BUCKET,
    Key: key,
    ContentType: fileType,
    ContentLength: fileSize,
  });

  // signableHeaders makes the Content-Type part of the signature as well:
  // by default the SDK leaves it out, which would let a client declare
  // "image/png" to pass validation and then upload text/html to the URL.
  const uploadUrl = await getSignedUrl(getClient(), command, {
    expiresIn: 300, // 5 minutes
    signableHeaders: new Set(["content-type", "content-length"]),
  });

  const publicUrl = isPublic
    ? `https://${process.env.AWS_S3_BUCKET}.s3.${process.env.AWS_REGION}.amazonaws.com/${key}`
    : null; // trust documents have no public URL — admins access via a signed GET later

  return { uploadUrl, key, publicUrl };
}

// ---------------------------------------------------------------------------
// Admin document/ad-image review (GET side) — see admin.routes.js.
//
// Trust documents and not-yet-approved ad creatives are the private upload
// purposes (no publicUrl is ever generated for them — see PUBLIC_PURPOSES
// above), so an admin needs a short-lived signed GET to view one at all. A
// LIVE ad's image is public by design and never goes through this;
// admin.routes.js passes it through unsigned.
// ---------------------------------------------------------------------------

const IMAGE_EXTENSIONS = ["jpg", "jpeg", "png", "webp", "gif"];
const MIME_BY_EXTENSION = {
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  png: "image/png",
  webp: "image/webp",
  gif: "image/gif",
  pdf: "application/pdf",
};
// Matches the "<uuid>-" prefix getPresignedUploadUrl's key format always adds
// (see `key` above), so the admin UI can show the file's original name
// rather than its storage key.
const UUID_PREFIX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}-/i;

function extensionFromKey(key) {
  const match = /\.([a-zA-Z0-9]+)$/.exec(key);
  return match ? match[1].toLowerCase() : "";
}

// "image" | "pdf" | "other" — decided from the key's extension alone, since
// nothing in the DB records the original content type for a trust document.
function kindFromKey(key) {
  const ext = extensionFromKey(key);
  if (IMAGE_EXTENSIONS.includes(ext)) return "image";
  if (ext === "pdf") return "pdf";
  return "other";
}

function fileNameFromKey(key) {
  const basename = key.split("/").pop() || key;
  return basename.replace(UUID_PREFIX, "") || basename;
}

// True only if the object genuinely exists in the bucket. Without
// s3:ListBucket, S3 returns 403 (not 404) for a key that was never
// written (the account purge needs ListBucket, so once that is granted a
// missing key is a plain 404 instead) — both, along with the SDK's own "NotFound" error name, mean
// "can't show this" from the caller's point of view. Any other failure
// (network, throttling, a real permissions problem) degrades to the same
// "unavailable" result rather than throwing, so a storage hiccup shows the
// admin a plain "not found" instead of a 500 — the real error is logged
// server-side (with no credentials in it) for whoever investigates.
async function objectExists(key) {
  if (!isConfigured()) return false;
  try {
    await getClient().send(new HeadObjectCommand({ Bucket: process.env.AWS_S3_BUCKET, Key: key }));
    return true;
  } catch (err) {
    const status = err?.$metadata?.httpStatusCode;
    if (status === 403) {
      // Ambiguous by nature: no s3:ListBucket means a genuinely missing key
      // 403s instead of 404ing (see above) — but this IAM user could just as
      // easily be missing s3:GetObject on a key that actually exists. Can't
      // tell which from this response alone, so this is a warning to go
      // check, not a confirmed diagnosis either way.
      console.warn(
        `[s3] HeadObject got 403 for key "${key}" — either the key doesn't exist, or the IAM user is missing s3:GetObject on it.`,
      );
    } else if (err?.name !== "NotFound" && status !== 404) {
      console.error(`[s3] HeadObject failed unexpectedly for key "${key}":`, err?.name || err);
    }
    return false;
  }
}

// Content-Disposition is a header value, not a JSON field — an arbitrary
// original file name (unicode, quotes, CRLF) can break the header or inject
// into it. Restricted to a safe ASCII subset for THIS use only; the real
// fileName (returned to the frontend for display, via fileNameFromKey) is
// never touched by this.
function sanitizeFileNameForHeader(fileName, ext) {
  const cleaned = (fileName || "").replace(/[^A-Za-z0-9._ -]/g, "_");
  if (!/[A-Za-z0-9]/.test(cleaned)) {
    return ext ? `document.${ext}` : "document";
  }
  return cleaned;
}

// Short-lived signed GET for a private object (trust documents only — see
// above). `disposition` is "inline" for image/pdf so the browser renders
// them directly in the viewer dialog, and "attachment" for anything else so
// an unrecognized file type downloads instead of being executed/rendered by
// the browser.
async function getSignedReadUrl({ key, expiresIn = 300, disposition = "inline", fileName }) {
  const ext = extensionFromKey(key);
  const contentType = MIME_BY_EXTENSION[ext];
  const safeFileName = fileName ? sanitizeFileNameForHeader(fileName, ext) : null;
  const command = new GetObjectCommand({
    Bucket: process.env.AWS_S3_BUCKET,
    Key: key,
    ResponseContentDisposition: safeFileName ? `${disposition}; filename="${safeFileName}"` : disposition,
    ...(contentType ? { ResponseContentType: contentType } : {}),
  });
  return getSignedUrl(getClient(), command, { expiresIn });
}

// ---------------------------------------------------------------------------
// Approving an ad: move its creative from the private ads-pending/ prefix to
// the public ads/ prefix. Two separate steps (copy, then delete) so the caller
// can save the new URL in the database BETWEEN them — deleting first would
// lose the image if that save then failed.
//
// IAM: CopyObject needs s3:GetObject on the source and s3:PutObject on the
// destination; DeleteObject needs s3:DeleteObject.
// ---------------------------------------------------------------------------

const PENDING_AD_PREFIX = "ads-pending/";
const PUBLIC_AD_PREFIX = "ads/";

function publicUrlForKey(key) {
  return `https://${process.env.AWS_S3_BUCKET}.s3.${process.env.AWS_REGION}.amazonaws.com/${key}`;
}

// Copies an object to another key in the same bucket. Content type and
// metadata are carried over (CopyObject's default).
async function copyObject({ fromKey, toKey }) {
  const bucket = process.env.AWS_S3_BUCKET;
  const source = `${encodeURIComponent(bucket)}/${fromKey.split("/").map(encodeURIComponent).join("/")}`;
  await getClient().send(new CopyObjectCommand({ Bucket: bucket, CopySource: source, Key: toKey }));
}

async function deleteObject(key) {
  await getClient().send(new DeleteObjectCommand({ Bucket: process.env.AWS_S3_BUCKET, Key: key }));
}

// Every key under `prefix`, following S3's 1000-per-page pagination. Used by the
// account purge to find a user's trust documents (documents/<userId>/…).
// IAM: needs s3:ListBucket on the BUCKET (arn:aws:s3:::name, not name/*).
async function listObjectKeys(prefix) {
  const keys = [];
  let ContinuationToken;
  do {
    const page = await getClient().send(
      new ListObjectsV2Command({ Bucket: process.env.AWS_S3_BUCKET, Prefix: prefix, ContinuationToken }),
    );
    for (const item of page.Contents ?? []) if (item.Key) keys.push(item.Key);
    ContinuationToken = page.IsTruncated ? page.NextContinuationToken : undefined;
  } while (ContinuationToken);
  return keys;
}

module.exports = {
  getPresignedUploadUrl,
  PENDING_AD_PREFIX,
  PUBLIC_AD_PREFIX,
  publicUrlForKey,
  copyObject,
  deleteObject,
  listObjectKeys,
  isConfigured,
  kindFromKey,
  fileNameFromKey,
  objectExists,
  getSignedReadUrl,
};