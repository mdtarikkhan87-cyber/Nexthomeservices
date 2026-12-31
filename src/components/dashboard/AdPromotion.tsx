"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { Button } from "@/components/ui/Button";
import { StatusBanner } from "@/components/ui/StatusBanner";
import { PostedLabel } from "@/components/property/AdSignals";
import { apiRenewListing } from "@/lib/listings-client";
import { ApiError } from "@/lib/backend-client";
import { fetchSubscriptionOverview, formatDate, formatKobo, startBoldCheckout, AddonInfo } from "@/lib/subscription-client";
import type { PropertyListing } from "@/lib/types";

// The two things an advertiser can do to get an ad seen, on the ad's own management page:
//   Bold Ad (Terms 4.3): a paid add-on for THIS ad, highlighted and listed above ordinary ads.
//   Renew (Terms 4.12): moves the ad back up the new listings WITHOUT resetting
//   "Posted N days ago" to "New Today". Free, but only with an ACTIVE plan (paid or admin comp):
//   without one the server answers PLAN_REQUIRED and this panel points to the Plans page instead.
// What either costs, whether it is allowed right now and when Renew is next possible are all the
// server's answers; this only shows them.

/** Bold time kept while the ad is hidden: whole days to the nearest day ("28 days" right after buying,
    not "27"), and hours once less than a day is left ("5 hours"). */
function pausedTimeLeft(seconds: number): string {
  const days = Math.round(seconds / 86400);
  if (seconds >= 86400) return `${days} ${days === 1 ? "day" : "days"}`;
  const hours = Math.max(1, Math.floor(seconds / 3600));
  return `${hours} ${hours === 1 ? "hour" : "hours"}`;
}

export function AdPromotion({ listing, onChanged }: { listing: PropertyListing; onChanged: (l: PropertyListing) => void }) {
  const [bold, setBold] = useState<AddonInfo | null>(null);
  const [busy, setBusy] = useState<"bold" | "renew" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [now, setNow] = useState(() => Date.now());
  // null = not known yet (the server enforces it either way).
  const [hasPlan, setHasPlan] = useState<boolean | null>(null);
  const router = useRouter();

  useEffect(() => {
    let alive = true;
    fetchSubscriptionOverview()
      .then((o) => {
        if (!alive) return;
        setBold(o.addons.bold);
        setHasPlan(o.access.active);
      })
      .catch(() => undefined); // the panel simply shows no Bold price if this can't load
    return () => {
      alive = false;
    };
  }, []);

  const onMarket = listing.status === "live" && listing.isPublished !== false && listing.availability === "available";
  if (!onMarket) {
    const paused = listing.boldPausedSeconds;
    return (
      <section aria-labelledby="promote" className="mt-6 rounded-[var(--radius-card)] border border-[var(--color-border-hairline)] bg-[var(--color-surface-raised)] p-5 shadow-[var(--elevation-xs)]">
        <h2 id="promote" className="text-lg font-bold text-[var(--color-text-primary)]">Promote this ad</h2>
        {paused ? (
          <div data-testid="bold-paused" className="mt-1.5">
            <p className="text-sm font-semibold text-[var(--color-brand-primary)]">Bold paused: {pausedTimeLeft(paused)} left</p>
            <p className="mt-1 text-sm text-[var(--color-text-secondary)]">Bold time doesn’t run while this ad is hidden. It starts again when the ad is live, published and still available.</p>
          </div>
        ) : (
          <p className="mt-1.5 text-sm text-[var(--color-text-secondary)]">Bold Ads and Renew are available once this ad is live, published and still available.</p>
        )}
      </section>
    );
  }

  const nextRenew = listing.nextRenewAt ? Date.parse(listing.nextRenewAt) : 0;
  const canRenew = nextRenew <= now;

  const buyBold = async () => {
    setBusy("bold");
    setError(null);
    try {
      const c = await startBoldCheckout(listing.id);
      window.location.assign(c.authorizationUrl); // Paystack's hosted page; it sends the customer to the return page
    } catch (err) {
      setError(err instanceof Error ? err.message : "Couldn’t start the payment. Please try again.");
      setBusy(null);
    }
  };

  const renew = async () => {
    setBusy("renew");
    setError(null);
    setNotice(null);
    try {
      const updated = await apiRenewListing(listing.id);
      setNow(Date.now());
      onChanged({ ...listing, renewedAt: updated.renewedAt, nextRenewAt: updated.nextRenewAt });
      setNotice("Renewed. Your ad is back at the top of the new listings. It still shows when it was first posted.");
    } catch (err) {
      if (err instanceof ApiError && err.code === "PLAN_REQUIRED") {
        setHasPlan(false);
        return;
      }
      setError(err instanceof Error ? err.message : "Couldn’t renew just now. Please try again.");
    } finally {
      setBusy(null);
    }
  };

  return (
    <section aria-labelledby="promote" data-testid="ad-promotion" className="mt-6 rounded-[var(--radius-card)] border border-[var(--color-border-hairline)] bg-[var(--color-surface-raised)] p-5 shadow-[var(--elevation-xs)]">
      <h2 id="promote" className="text-lg font-bold text-[var(--color-text-primary)]">Promote this ad</h2>
      {error && <StatusBanner className="mt-3" kind="rejected" title="That didn’t work" description={error} />}
      {notice && <StatusBanner className="mt-3" kind="subscription-inactive" title={notice} />}

      <div className="mt-4">
        <p className="font-bold text-[var(--color-text-primary)]">Bold Ad</p>
        <p className="mt-1 text-sm text-[var(--color-text-secondary)]">
          Highlighted, and listed above ordinary ads on the same page.
          {bold ? ` ${formatKobo(bold.amountKobo)} for ${bold.periodDays} days.` : ""}
        </p>
        {listing.isBold && listing.boldUntil && (
          <p className="mt-1 text-sm font-semibold text-[var(--color-brand-primary)]" data-testid="bold-until">This is a Bold Ad until {formatDate(listing.boldUntil, true)}.</p>
        )}
        {bold && bold.available ? (
          <>
            <Button className="mt-2" size="dense" loading={busy === "bold"} disabled={busy !== null} onClick={() => void buyBold()}>
              {listing.isBold ? `Extend by ${bold.periodDays} days · ${formatKobo(bold.amountKobo)}` : `Make it a Bold Ad · ${formatKobo(bold.amountKobo)}`}
            </Button>
            <p className="mt-1.5 text-xs text-[var(--color-text-secondary)]">Paid securely with Paystack. Bold Ads aren’t refundable once they’re live.</p>
          </>
        ) : bold ? (
          <p className="mt-2 text-sm text-[var(--color-text-secondary)]">
            Bold Ads are for members on a paid plan. <Link href="/dashboard/subscription" className="font-bold text-[var(--color-brand-primary)] hover:underline">See plans</Link>
          </p>
        ) : null}
      </div>

      <div className="mt-5 border-t border-[var(--color-border-hairline)] pt-4">
        <p className="font-bold text-[var(--color-text-primary)]">Renew</p>
        <p className="mt-1 text-sm text-[var(--color-text-secondary)]">
          Moves your ad back up the new listings. It keeps its real posting date (<PostedLabel createdAt={listing.createdAt} />), so it won’t appear as “New Today”. Where it lands also depends on how quickly you reply to enquiries.
        </p>
        {hasPlan === false ? (
          <div data-testid="renew-needs-plan">
            <p className="mt-2 text-sm font-semibold text-[var(--color-text-primary)]">Your plan has ended. Renew your plan to renew this ad.</p>
            <Button className="mt-2" size="dense" onClick={() => router.push("/dashboard/subscription")}>
              Renew your plan
            </Button>
          </div>
        ) : (
          <>
            <Button className="mt-2" size="dense" variant="secondary" loading={busy === "renew"} disabled={busy !== null || !canRenew} onClick={() => void renew()}>
              Renew this ad
            </Button>
            {!canRenew && <p className="mt-1.5 text-xs text-[var(--color-text-secondary)]" data-testid="renew-next">You can renew again {formatDate(listing.nextRenewAt, true)}.</p>}
          </>
        )}
      </div>
    </section>
  );
}
