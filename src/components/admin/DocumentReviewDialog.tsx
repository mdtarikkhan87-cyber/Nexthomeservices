"use client";

import { useState } from "react";
import { Button } from "@/components/ui/Button";
import { EmptyState } from "@/components/ui/EmptyState";
import { ReviewDialogShell } from "./ReviewDialogShell";
import { useAdminReview } from "@/lib/use-admin-review";
import { AdminDocumentFile, AdminDocumentReview, fetchUserDocument } from "@/lib/admin-client";
import { RoleName } from "@/lib/types";

const REASON_COPY: Record<NonNullable<AdminDocumentReview["reason"]>, string> = {
  "no-document": "No document on file.",
  placeholder:
    "This was submitted before cloud storage was configured, so nothing was actually saved. Ask the user to resubmit.",
  "not-found": "File not found in storage; it may have been uploaded before storage was set up.",
};

// One stored file: shown as an image or PDF, or why it can't be.
function DocumentViewer({
  doc,
  failed,
  onFailed,
  onReload,
}: {
  doc: AdminDocumentFile;
  failed: boolean;
  onFailed: () => void;
  onReload: () => void;
}) {
  if (!doc.available) {
    return (
      <EmptyState
        title="Document unavailable"
        description={REASON_COPY[doc.reason ?? "not-found"]}
        action={
          doc.reason === "not-found" ? (
            <Button variant="secondary" size="dense" onClick={onReload}>
              Reload
            </Button>
          ) : undefined
        }
      />
    );
  }
  if (failed) {
    return (
      <EmptyState
        title="Couldn't display this file"
        description="The link may have expired."
        action={
          <Button variant="secondary" size="dense" onClick={onReload}>
            Reload
          </Button>
        }
      />
    );
  }
  if (doc.kind === "image") {
    // A signed S3 URL, not a static asset next/image can optimize.
    return (
      // eslint-disable-next-line @next/next/no-img-element
      <img
        src={doc.url}
        alt={doc.fileName ?? "Submitted document"}
        className="max-h-[480px] w-full rounded-[var(--radius-card)] border border-[var(--color-border-hairline)] object-contain"
        onError={onFailed}
      />
    );
  }
  if (doc.kind === "pdf") {
    return (
      <div className="flex flex-col gap-2">
        <iframe
          src={doc.url}
          title={doc.fileName ?? "Submitted document"}
          className="h-[480px] w-full rounded-[var(--radius-card)] border border-[var(--color-border-hairline)]"
          onError={onFailed}
        />
        <a
          href={doc.url}
          target="_blank"
          rel="noopener noreferrer"
          className="self-start text-sm font-bold text-[var(--color-brand-primary)] hover:underline"
        >
          Open in new tab
        </a>
      </div>
    );
  }
  return (
    <EmptyState
      title="Unsupported file type"
      description={doc.fileName ?? "This file can't be previewed here."}
      action={
        <a href={doc.url} download={doc.fileName} className="text-sm font-bold text-[var(--color-brand-primary)] hover:underline">
          Download
        </a>
      }
    />
  );
}

// What the applicant typed, set beside the documents so the admin can compare the two by eye.
// Terms 5.12.4: name and date of birth against a government photo ID; a company's name
// against its CAC certificate (Terms 2.3.2). Nothing is read from the document by machine.
function ApplicantDetails({ review, userName }: { review: AdminDocumentReview; userName: string }) {
  const { accountType, dateOfBirth, companyName } = review.applicant;
  const formatted = dateOfBirth
    ? new Date(`${dateOfBirth}T00:00:00Z`).toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric", timeZone: "UTC" })
    : null;
  return (
    <section
      aria-label="Details entered by the applicant"
      className="rounded-[var(--radius-card)] border border-[var(--color-border-hairline)] bg-[var(--color-surface-dense)] p-4"
    >
      <p className="u-label text-[var(--color-text-secondary)]">Entered by the applicant: compare with the document</p>
      <dl className="mt-2 grid grid-cols-[auto_1fr] gap-x-4 gap-y-1.5 text-sm">
        {accountType === "company" && (
          <>
            <dt className="text-[var(--color-text-secondary)]">Company name</dt>
            <dd className="font-bold text-[var(--color-text-primary)]">{companyName ?? "Not provided"}</dd>
          </>
        )}
        <dt className="text-[var(--color-text-secondary)]">{accountType === "company" ? "Representative" : "Name"}</dt>
        <dd className="font-bold text-[var(--color-text-primary)]">{userName}</dd>
        {accountType === "individual" && (
          <>
            <dt className="text-[var(--color-text-secondary)]">Date of birth</dt>
            <dd className="font-bold text-[var(--color-text-primary)]">
              {formatted ?? (
                <span className="font-medium text-[var(--color-text-secondary)]">
                  Not provided (this account was created before date of birth was collected)
                </span>
              )}
            </dd>
          </>
        )}
      </dl>
      <p className="mt-2 text-sm text-[var(--color-text-secondary)]">
        The document must be in English, or translated and attested into English.
      </p>
    </section>
  );
}

// Three ways this dialog can be opened:
//  - "actionable" (role in pending-admin-document-review): Verify + Reject,
//    Verify disabled until the document is confirmed viewable.
//  - "previous" (role-added, but a document from a PRIOR, already-rejected
//    submission is still on file): view-only, deliberately relabeled so an
//    admin doesn't mistake a stale file for a new pending one.
//  - "verified" (role-verified): view-only — the backend's reject route has
//    no state restriction, so this is viewable only by this UI's own
//    choice not to expose Reject here, not a backend limitation.
export type DocumentReviewMode =
  | { kind: "actionable"; onVerify: () => void; onReject: () => void }
  | { kind: "view-only"; variant: "previous" | "verified" };

export function DocumentReviewDialog({
  open,
  userId,
  userName,
  role,
  roleLabel,
  mode,
  onClose,
}: {
  open: boolean;
  userId: string;
  userName: string;
  role: RoleName;
  roleLabel: string;
  mode: DocumentReviewMode;
  onClose: () => void;
}) {
  const { state, reload } = useAdminReview<AdminDocumentReview>(() => fetchUserDocument(userId, role));
  // Which files the browser couldn't display (the main document, or a company paper by type).
  const [failedPreviews, setFailedPreviews] = useState<ReadonlySet<string>>(new Set());
  const markFailed = (key: string) => setFailedPreviews((prev) => new Set(prev).add(key));

  const handleReload = () => {
    setFailedPreviews(new Set());
    reload();
  };

  const review = state.status === "loaded" ? state.data : null;
  // Every document the registration needs must be on view: one for an individual, three for a company.
  const everyFile = review ? [review, ...(review.companyDocuments ?? [])] : [];
  const canVerify = review !== null && everyFile.every((f) => f.available) && failedPreviews.size === 0;
  const isPrevious = mode.kind === "view-only" && mode.variant === "previous";

  return (
    <ReviewDialogShell
      open={open}
      titleId="document-review-title"
      title={isPrevious ? "Previous document" : `${roleLabel} document — ${userName}`}
      subtitle={
        isPrevious
          ? `${roleLabel} — ${userName}`
          : review?.submittedAt
            ? `Submitted ${new Date(review.submittedAt).toLocaleString()}`
            : undefined
      }
      state={state}
      errorTitle="Couldn't load this document"
      onReload={handleReload}
      onClose={onClose}
      renderBody={(data) => (
        <div className="flex flex-col gap-3">
          {isPrevious && (
            <p className="text-sm font-bold text-[var(--color-text-secondary)]">
              Waiting for the user to submit a document.
            </p>
          )}
          <ApplicantDetails review={data} userName={userName} />
          {data.companyDocuments && (
            <h3 className="mt-1 text-sm font-bold text-[var(--color-text-primary)]">Government-issued photo ID of the representative</h3>
          )}
          <DocumentViewer doc={data} failed={failedPreviews.has("id")} onFailed={() => markFailed("id")} onReload={handleReload} />
          {data.companyDocuments?.map((doc) => (
            <div key={doc.type} className="flex flex-col gap-3">
              <h3 className="mt-3 text-sm font-bold text-[var(--color-text-primary)]">{doc.label}</h3>
              <DocumentViewer
                doc={doc}
                failed={failedPreviews.has(doc.type)}
                onFailed={() => markFailed(doc.type)}
                onReload={handleReload}
              />
            </div>
          ))}
        </div>
      )}
      footer={
        mode.kind === "view-only" ? (
          <Button variant="secondary" size="dense" onClick={onClose}>
            Close
          </Button>
        ) : (
          <>
            <Button variant="secondary" size="dense" onClick={onClose}>
              Close
            </Button>
            <Button variant="destructive" size="dense" onClick={mode.onReject}>
              Reject
            </Button>
            <Button
              variant="primary"
              size="dense"
              disabled={!canVerify}
              title={!canVerify ? "Every document must be visible before you can verify." : undefined}
              onClick={mode.onVerify}
            >
              Verify
            </Button>
          </>
        )
      }
    />
  );
}
