"use client";

import { Button } from "@/components/ui/Button";

// Previous / Next with "Page 2 of 6 · 137 payments". The count is a number of rows, never money.
// It stays on screen while the next page loads (buttons locked), so keyboard focus is not lost.
export function BillingPager({
  page,
  totalPages,
  total,
  noun,
  busy,
  onPage,
}: {
  page: number;
  totalPages: number;
  total: number;
  /** Singular: "payment". */
  noun: string;
  busy: boolean;
  onPage: (page: number) => void;
}) {
  const count = `${total} ${noun}${total === 1 ? "" : "s"}`;
  // Said aloud (politely) when a page has arrived, not while it is loading.
  const spoken = busy ? "" : totalPages > 1 ? `Page ${page} of ${totalPages}, ${count}` : count;

  if (totalPages <= 1) {
    return (
      <p className="mt-4 text-sm text-[var(--color-text-secondary)]" role="status">
        {spoken || count}
      </p>
    );
  }

  return (
    <nav aria-label="Pagination" className="mt-6 flex flex-wrap items-center justify-between gap-3">
      <Button variant="secondary" size="dense" disabled={busy || page <= 1} aria-label="Previous page" onClick={() => onPage(page - 1)}>
        Previous
      </Button>
      <p className="text-sm text-[var(--color-text-secondary)]" aria-hidden>
        Page {page} of {totalPages} · {count}
      </p>
      <span className="sr-only" role="status">
        {spoken}
      </span>
      <Button variant="secondary" size="dense" disabled={busy || page >= totalPages} aria-label="Next page" onClick={() => onPage(page + 1)}>
        Next
      </Button>
    </nav>
  );
}
