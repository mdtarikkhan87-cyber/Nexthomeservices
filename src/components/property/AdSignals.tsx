import { IconCheck } from "@/components/ui/icons";
import { postedLabel, responseLine } from "@/lib/ad-display";
import type { LandlordResponse } from "@/lib/types";

// The small paid-ad and trust signals shown with a listing, kept in one place so the card, the
// detail page and the landlord's own list say the same thing in the same way.

/** A Bold Ad (Terms 4.3). Solid brand colour so it reads on a photograph and on white alike. */
export function BoldPill({ className = "" }: { className?: string }) {
  return (
    <span
      data-testid="bold-pill"
      className={`inline-flex items-center gap-1.5 rounded-full bg-[var(--color-brand-primary)] px-3 py-1.5 text-xs font-bold text-white shadow-[var(--elevation-xs)] ${className}`}
    >
      <IconCheck className="h-3.5 w-3.5" aria-hidden />
      Bold ad
    </span>
  );
}

/** "New Today" or "Posted N days ago", from the day it was first posted: renewing doesn't change it. */
export function PostedLabel({ createdAt, className = "" }: { createdAt: string | undefined; className?: string }) {
  const posted = postedLabel(createdAt);
  if (!posted) return null;
  return (
    <span
      data-testid="posted-label"
      // Computed against the viewer's clock, so the server and the browser can disagree around midnight.
      suppressHydrationWarning
      className={`${posted.isNew ? "font-bold text-[var(--color-brand-primary)]" : "text-[var(--color-text-secondary)]"} ${className}`}
    >
      {posted.label}
    </span>
  );
}

/** How reliably the advertiser answers enquiries (Terms 4.8). */
export function ResponseRateLine({ response, className = "" }: { response: LandlordResponse | undefined; className?: string }) {
  const { text, rated } = responseLine(response);
  return (
    <span data-testid="response-rate" data-rated={rated} className={`${rated ? "text-[var(--color-text-body)]" : "text-[var(--color-text-secondary)]"} ${className}`}>
      {text}
    </span>
  );
}
