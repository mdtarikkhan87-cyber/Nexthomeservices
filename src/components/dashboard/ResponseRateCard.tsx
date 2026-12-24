"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { StatusBanner } from "@/components/ui/StatusBanner";
import { responseLine } from "@/lib/ad-display";
import { apiFetchMyResponseRate, MyResponseRate } from "@/lib/listings-client";

// An advertiser's own response record (Terms 4.8), with the one thing that matters said first
// when it applies: your ads are not showing in search, why, and how to get them back. All of it
// is computed by the server over the same rolling window the public figure uses.
export function ResponseRateCard() {
  const [r, setR] = useState<MyResponseRate | null>(null);

  useEffect(() => {
    let alive = true;
    apiFetchMyResponseRate()
      .then((d) => alive && setR(d))
      .catch(() => undefined);
    return () => {
      alive = false;
    };
  }, []);

  if (!r) return null;
  const line = responseLine(r);
  const needed = Math.max(0, Math.ceil((r.rules.hideBelowPercent / 100) * r.counted) - r.answered);

  return (
    <div data-testid="response-rate-card" className="mb-5 flex flex-col gap-3">
      {r.hidden && (
        <StatusBanner
          kind="blocked"
          title={`${r.hiddenListingCount === 1 ? "One of your ads isn’t" : `${r.hiddenListingCount} of your ads aren’t`} showing in search`}
          description={`You’ve replied to ${r.answered} of ${r.counted} enquiries in the last ${r.rules.windowDays} days, below the ${r.rules.hideBelowPercent}% we need to list ads in search. Reply to the enquiries waiting in your messages (late replies count) and your ads come back straight away${r.exemptListingCount > 0 ? "; Bold Ads stay listed while they run" : ""}. Direct links to your ads still work.${needed > 0 ? ` About ${needed} more ${needed === 1 ? "reply" : "replies"} would do it.` : ""}`}
          action={<Link href="/dashboard/messages" className="text-sm font-bold text-[var(--color-brand-primary)] hover:underline">Go to my messages</Link>}
        />
      )}
      <p className="text-sm text-[var(--color-text-secondary)]">
        <span className="font-bold text-[var(--color-text-primary)]">Your response rate: </span>
        <span data-testid="my-response-line">{line.rated ? line.text : "not enough enquiries yet to show a percentage"}</span>
        {r.waiting > 0 && ` · ${r.waiting} recent ${r.waiting === 1 ? "enquiry" : "enquiries"} waiting for a reply`}
      </p>
    </div>
  );
}
