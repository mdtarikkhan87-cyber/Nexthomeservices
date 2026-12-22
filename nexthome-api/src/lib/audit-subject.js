// Admin audit-log entries are free text with no user id, so the few that name a
// person are written in one fixed form: "<name> — <role label>". Admin routes
// write it here and the account purge matches it here, so they can't drift apart.

const ROLE_LABELS = {
  landlord: "Landlord",
  tenant_buyer: "Renter / Buyer",
  service_provider: "Service Provider",
  advertiser: "Advertiser",
  service_user: "Service User",
};

// The actions whose itemTitle starts with a user's name. Add to this list when an
// admin route starts logging another action about a person.
const USER_AUDIT_ACTIONS = [
  "Verified user role",
  "Rejected user role",
  "Viewed user document",
  "Viewed company certificate",
  "Viewed proof of address",
  "Activated subscription",
  "Deactivated subscription",
];

const auditUserSubject = (name, role) => `${name} — ${ROLE_LABELS[role]}`;

// The same entry with the person taken out: "<name> — <role>" becomes "Deleted user — <role>",
// and a noted document key ("... (cleared document: <key>)", which holds the original file
// name and a hash of the phone number) is dropped. Used by the purge for entries it finds BY
// ACCOUNT ID, where the name in the title is whatever it was when the entry was written, so it
// cannot be rebuilt from the account. A title in no known shape loses everything but "Deleted user".
const DELETED_NAME = "Deleted user";
const TITLE_SHAPE = new RegExp(
  `^.* — (${Object.values(ROLE_LABELS).map((l) => l.replace(/[.*+?^${}()|[\]\\\/]/g, "\\$&")).join("|")})( \\(cleared document: .*\\))?$`,
  "s",
);
function anonymizeAuditTitle(itemTitle) {
  const m = TITLE_SHAPE.exec(itemTitle);
  if (!m) return DELETED_NAME;
  return `${DELETED_NAME} — ${m[1]}${m[2] ? " (cleared document)" : ""}`;
}

module.exports = { USER_AUDIT_ACTIONS, auditUserSubject, anonymizeAuditTitle, DELETED_NAME };
