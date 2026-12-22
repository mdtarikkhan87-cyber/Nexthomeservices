"use client";

import { useAuth } from "@/lib/auth-context";
import { useState } from "react";
import { Button } from "@/components/ui/Button";
import { Input, Label } from "@/components/ui/Input";
import { IconCheck } from "@/components/ui/icons";
import { dateOfBirthError, latestAdultBirthDate } from "@/lib/date-of-birth";
import {
  apiSendPhoneOtp,
  apiVerifyPhoneOtp,
  apiGetPresignedUpload,
  apiSubmitTrustDocument,
  apiPreRegisterSendOtp,
  apiPreRegisterVerifyOtp,
  apiPreRegisterPresignDocument,
} from "@/lib/backend-client";
import { ROLE_LABELS } from "@/lib/roles";
import { RoleName } from "@/lib/types";

/**
 * Phone OTP + identity document upload — the actual trust-layer step,
 * shared by every place a role that needs review is added to an account:
 * registration (all roles now need this) and "Add a role" from /account.
 * One real implementation, not a second copy — the two call sites differ
 * only in what happens once `onComplete` fires.
 *
 * TWO MODES, since registration and "Add a role" are at fundamentally
 * different points in an account's life:
 *
 * "authenticated" (default) — /account's "Add a role": a real account
 * already exists, so this hits the authenticated /trust/* endpoints exactly
 * as it always has, and `onComplete()` fires with no argument once the
 * document is attached to the role.
 *
 * "pre-registration" — /register's trust-layer step: NO account exists yet
 * (see pre-register.routes.js's own comment for why registration no longer
 * creates one until this whole step finishes), so OTP send/verify and the
 * document presign all hit the unauthenticated /auth/pre-register/*
 * endpoints instead, keyed by the phone number itself rather than a userId.
 * `onComplete` fires with the collected proof — the phone-verification
 * token and the uploaded document's URL — for the caller to submit in the
 * single POST /auth/register call that actually creates the account.
 */
// Terms 5.12.4: verification documents are only accepted in English, or translated and
// attested into English. Said wherever a document is asked for. Nothing checks the
// language by machine; our team does when they review.
const ENGLISH_ONLY_NOTE = "Documents must be in English, or translated and attested into English.";

type DocumentSlot = {
  key: "id" | "cac" | "address";
  label: string;
  hint: string;
};

const ID_SLOT_INDIVIDUAL: DocumentSlot = {
  key: "id",
  label: "Government-issued photo ID",
  hint: "A driver's license, international passport or national ID. We compare your name and date of birth with it.",
};
const COMPANY_SLOTS: DocumentSlot[] = [
  {
    key: "id",
    label: "Government-issued photo ID of the person representing the company",
    hint: "A driver's license, international passport or national ID.",
  },
  { key: "cac", label: "CAC registration certificate", hint: "The company name on it must match the name you entered." },
  { key: "address", label: "Proof of address", hint: "A document that shows the company's address." },
];

export function TrustLayerVerification({
  reviewRoles,
  instantRoles = [],
  mode = "authenticated",
  accountType: accountTypeProp,
  phone,
  onComplete,
}: {
  /** Roles this submission covers — usually one (adding a role later) or
      several (registering with more than one role that needs review at once). */
  reviewRoles: RoleName[];
  /** Roles on this same account that DON'T need review, shown only for
      context ("your X access already works"). Registration-only. */
  instantRoles?: RoleName[];
  mode?: "authenticated" | "pre-registration";
  /** Which documents are asked for: one photo ID for an individual, three papers for a
      company (Terms 5.12.4). In "pre-registration" mode the register page passes what
      was chosen; in "authenticated" mode it is read from the account. */
  accountType?: "individual" | "company";
  /** Required in "pre-registration" mode — there is no account yet to look
      a phone number up from, so the number entered on the previous step has
      to be passed in explicitly. Unused in "authenticated" mode. */
  phone?: string;
  /** "authenticated" mode calls this with no argument. "pre-registration"
      mode calls it with the collected proof, and AWAITS it — letting the
      caller's own apiRegister() call fail back into this component's
      existing error UI (documentError) rather than needing a second one. */
  onComplete: (
    result?: { phoneVerificationToken: string; documentUrl: string; cacCertificateUrl?: string; proofOfAddressUrl?: string },
  ) => void | Promise<void>;
}) {
  const [otpSent, setOtpSent] = useState(false);
  const [otpCode, setOtpCode] = useState("");
  const { user, roles: heldRoles } = useAuth();
  const accountType = mode === "pre-registration" ? (accountTypeProp ?? "individual") : (user?.accountType ?? "individual");
  const slots = accountType === "company" ? COMPANY_SLOTS : [ID_SLOT_INDIVIDUAL];
  const [phoneVerifiedLocal, setPhoneVerified] = useState(false);
  // An account whose phone was already verified (at registration, or an
  // earlier session) has nothing to verify here — the backend rejects a new
  // code with "Phone is already verified", so asking would only dead-end.
  const phoneVerified = phoneVerifiedLocal || (mode === "authenticated" && Boolean(user?.phoneVerified));
  const [otpError, setOtpError] = useState<string | null>(null);
  const [otpSubmitting, setOtpSubmitting] = useState(false);
  // Only ever set in "pre-registration" mode — the proof submitDocument
  // needs to hand off to presign-document and then to onComplete.
  const [phoneVerificationToken, setPhoneVerificationToken] = useState<string | null>(null);

  const [files, setFiles] = useState<Partial<Record<DocumentSlot["key"], File | null>>>({});
  // "authenticated" mode, individuals: the date of birth is asked here when the account has
  // none (accounts from before this check), and can be corrected until something is verified.
  const [dateOfBirth, setDateOfBirth] = useState(user?.dateOfBirth ?? "");
  const dateOfBirthLocked = Boolean(user?.dateOfBirth) && heldRoles.some((h) => h.state === "role-verified");
  const needsDateOfBirth = mode === "authenticated" && accountType === "individual" && !dateOfBirthLocked;
  const dateOfBirthProblem = needsDateOfBirth ? dateOfBirthError(dateOfBirth) : null;
  const allFilesChosen = slots.every((s) => Boolean(files[s.key]));
  const [documentSubmitting, setDocumentSubmitting] = useState(false);
  const [documentError, setDocumentError] = useState<string | null>(null);

  const sendOtp = async () => {
    setOtpError(null);
    setOtpSubmitting(true);
    try {
      if (mode === "pre-registration") {
        await apiPreRegisterSendOtp(phone!);
      } else {
        await apiSendPhoneOtp();
      }
      setOtpSent(true);
    } catch (err) {
      // Local state can lag the server (e.g. verified in another tab).
      if (err instanceof Error && /already verified/i.test(err.message)) {
        setPhoneVerified(true);
        return;
      }
      setOtpError(err instanceof Error ? err.message : "Couldn't send a code. Try again.");
    } finally {
      setOtpSubmitting(false);
    }
  };

  const verifyOtp = async () => {
    setOtpError(null);
    setOtpSubmitting(true);
    try {
      if (mode === "pre-registration") {
        const { phoneVerificationToken: token } = await apiPreRegisterVerifyOtp(phone!, otpCode);
        setPhoneVerificationToken(token);
      } else {
        await apiVerifyPhoneOtp(otpCode);
      }
      setPhoneVerified(true);
    } catch (err) {
      setOtpError(err instanceof Error ? err.message : "Incorrect code.");
    } finally {
      setOtpSubmitting(false);
    }
  };

  // Uploads the file directly to storage (S3, or the dev-mode fake
  // endpoint). What happens after that upload is the one real difference
  // between the two modes: "authenticated" tells the backend where it
  // landed for EACH role that needs review (a user can be reviewing more
  // than one role at once); "pre-registration" has no role rows to attach
  // it to yet, so it hands the reference up to onComplete instead, which is
  // awaited here so a failure in the caller's own apiRegister() call
  // surfaces through documentError below rather than silently vanishing.
  const submitDocument = async () => {
    if (!allFilesChosen || dateOfBirthProblem) return;
    setDocumentError(null);
    setDocumentSubmitting(true);
    try {
      // Uploads one file straight to storage and returns where it landed.
      const uploadFile = async (file: File) => {
        const presigned =
          mode === "pre-registration"
            ? await apiPreRegisterPresignDocument({
                fileName: file.name,
                fileType: file.type,
                fileSize: file.size,
                phoneVerificationToken: phoneVerificationToken!,
              })
            : await apiGetPresignedUpload({
                purpose: "trust-document",
                fileName: file.name,
                fileType: file.type,
                fileSize: file.size,
              });
        const upload = await fetch(presigned.uploadUrl, {
          method: "PUT",
          headers: { "Content-Type": file.type },
          body: file,
        });
        if (!upload.ok) throw new Error(`Upload failed (${upload.status}). Try again.`);
        return presigned.publicUrl || presigned.key;
      };

      const documentReference = await uploadFile(files.id!);
      const company =
        accountType === "company"
          ? { cacCertificateUrl: await uploadFile(files.cac!), proofOfAddressUrl: await uploadFile(files.address!) }
          : {};

      if (mode === "pre-registration") {
        await onComplete({ phoneVerificationToken: phoneVerificationToken!, documentUrl: documentReference, ...company });
      } else {
        for (const role of reviewRoles) {
          await apiSubmitTrustDocument(role, documentReference, {
            ...company,
            ...(needsDateOfBirth ? { dateOfBirth } : {}),
          });
        }
        onComplete();
      }
    } catch (err) {
      setDocumentError(err instanceof Error ? err.message : "Upload failed. Try again.");
    } finally {
      setDocumentSubmitting(false);
    }
  };

  return (
    <>
      <h1 className="u-heading text-2xl text-[var(--color-text-primary)]">A bit more verification</h1>
      <p className="mt-1 text-[var(--color-text-secondary)]">
        Because {reviewRoles.map((r) => ROLE_LABELS[r]).join(" and ")}
        {reviewRoles.length > 1 ? " roles" : "s"} list things others pay for and contact, we ask for
        {accountType === "company"
          ? "we ask for phone verification and your company's documents before you can publish: its CAC certificate, a proof of address and a government-issued photo ID for the person representing it."
          : "we ask for phone verification, your date of birth and a government-issued photo ID before you can publish."}{" "}
        Document review is done by our team, not automatic.
      </p>
      {instantRoles.length > 0 && (
        <p className="u-ui mt-3 text-sm text-[var(--color-text-secondary)]">
          Your {instantRoles.map((r) => ROLE_LABELS[r]).join(" and ")} access is not affected and
          works already.
        </p>
      )}

      <div className="mt-6 rounded-[var(--radius-card)] border border-[var(--color-border-hairline)] p-4">
        <p className="font-bold text-[var(--color-text-primary)]">Phone verification</p>
        {phoneVerified ? (
          <p className="mt-2 flex items-center gap-2 text-sm font-bold text-[var(--color-brand-primary-text)]">
            <IconCheck className="h-4 w-4" /> Verified
          </p>
        ) : !otpSent ? (
          <Button variant="secondary" size="dense" className="mt-3" loading={otpSubmitting} onClick={sendOtp}>
            Send verification code
          </Button>
        ) : (
          <div className="mt-3 flex flex-col gap-2.5">
            <Input
              inputMode="numeric"
              maxLength={6}
              placeholder="123456"
              value={otpCode}
              onChange={(e) => setOtpCode(e.target.value)}
            />
            <Button variant="secondary" size="dense" loading={otpSubmitting} onClick={verifyOtp}>
              Verify code
            </Button>
          </div>
        )}
        {otpError && <p className="mt-2 text-sm font-bold text-red-600">{otpError}</p>}
      </div>

      <div className="mt-4 rounded-[var(--radius-card)] border border-[var(--color-border-hairline)] p-4">
        <p className="font-bold text-[var(--color-text-primary)]">
          {accountType === "company" ? "Company documents" : "Identity document"}
        </p>
        <p id="doc-language-note" className="mt-1 text-sm font-medium text-[var(--color-text-primary)]">
          {ENGLISH_ONLY_NOTE}
        </p>
        {needsDateOfBirth && (
          <div className="mt-3">
            <Label htmlFor="trust-dob">Date of birth</Label>
            <Input
              id="trust-dob"
              type="date"
              autoComplete="bday"
              max={latestAdultBirthDate()}
              value={dateOfBirth}
              onChange={(e) => setDateOfBirth(e.target.value)}
              error={dateOfBirth ? (dateOfBirthProblem ?? undefined) : undefined}
              hint="As shown on your ID. Our team compares the two."
            />
          </div>
        )}
        {accountType === "individual" && dateOfBirthLocked && user?.dateOfBirth && (
          <p className="mt-3 text-sm text-[var(--color-text-secondary)]">
            Date of birth on file: <span className="font-bold text-[var(--color-text-primary)]">{user.dateOfBirth}</span>
          </p>
        )}
        {slots.map((slot) => (
          <div key={slot.key} className="mt-3">
            <Label htmlFor={`doc-${slot.key}`}>{slot.label}</Label>
            <input
              id={`doc-${slot.key}`}
              type="file"
              accept="image/jpeg,image/png,image/webp,image/gif,application/pdf"
              aria-describedby={`doc-${slot.key}-hint doc-language-note`}
              onChange={(e) => setFiles((prev) => ({ ...prev, [slot.key]: e.target.files?.[0] ?? null }))}
              className="block w-full rounded-[var(--radius-control)] border border-[var(--color-border-hairline)] bg-[var(--color-surface-raised)] p-3 text-sm"
            />
            <p id={`doc-${slot.key}-hint`} className="mt-1.5 text-sm text-[var(--color-text-secondary)]">
              {slot.hint}
            </p>
          </div>
        ))}
        <p className="mt-3 text-sm text-[var(--color-text-secondary)]">An image (JPG, PNG, WebP, GIF) or a PDF, up to 10 MB each.</p>
        {documentError && <p className="mt-2 text-sm font-bold text-red-600">{documentError}</p>}
      </div>

      {!phoneVerified && (
        <p className="mt-4 text-sm font-medium text-[var(--color-text-secondary)]">
          Verify your phone number above before submitting.
        </p>
      )}
      <Button
        className="mt-2"
        disabled={!allFilesChosen || !phoneVerified || Boolean(dateOfBirthProblem)}
        loading={documentSubmitting}
        onClick={submitDocument}
      >
        Submit for review
      </Button>
    </>
  );
}
