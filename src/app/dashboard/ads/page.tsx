"use client";

import Link from "next/link";
import { useEffect, useState } from "react";
import { StatusBadge } from "@/components/ui/StatusBadge";
import { Button } from "@/components/ui/Button";
import { EmptyState } from "@/components/ui/EmptyState";
import { Advertisement } from "@/lib/types";
import { apiFetchMyAds, apiSetAdPublished } from "@/lib/ads-client";
import { useLiveEvent, type AdUpdatedEvent } from "@/lib/live-events";

export default function MyAdvertisementsPage() {
  const [ads, setAds] = useState<Advertisement[]>([]);
  const [isLoading, setIsLoading] = useState(true);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  // A hidden ad (for instance after the account's deletion was cancelled) stays
  // hidden until the owner publishes it again. It was already approved, so it
  // needs no new review.
  const publishAgain = async (id: string) => {
    setError(null);
    setBusyId(id);
    try {
      const saved = await apiSetAdPublished(id, true);
      setAds((prev) => prev.map((a) => (a.id === id ? { ...a, isPublished: saved.isPublished } : a)));
    } catch (err) {
      setError(err instanceof Error ? err.message : "Couldn't publish that ad. Please try again.");
    } finally {
      setBusyId(null);
    }
  };

  // Written as a promise callback (not synchronous code in the effect body)
  // to satisfy React's "no setState directly in an effect" guidance — same
  // pattern as listings-context.tsx's refetchMyListings effect.
  // Bumped by a live "ad:updated" event (an admin approved/rejected one of
  // these ads, or it changed in another tab) to re-read the list.
  const [reloadKey, setReloadKey] = useState(0);
  useLiveEvent<AdUpdatedEvent>("ad:updated", () => setReloadKey((k) => k + 1));

  useEffect(() => {
    let cancelled = false;
    Promise.resolve().then(async () => {
      try {
        const result = await apiFetchMyAds();
        if (!cancelled) setAds(result);
      } catch {
        if (!cancelled) setAds([]);
      } finally {
        if (!cancelled) setIsLoading(false);
      }
    });
    return () => {
      cancelled = true;
    };
  }, [reloadKey]);

  return (
    <div>
      <div className="mb-6 flex items-center justify-between">
        <h1 className="text-2xl font-bold tracking-tight text-[var(--color-text-primary)]">My Advertisements</h1>
        <Link href="/dashboard/ads/new">
          <Button size="dense">Submit Advertisement</Button>
        </Link>
      </div>

      {error && (
        <p role="alert" className="mb-4 text-sm font-bold text-red-600">
          {error}
        </p>
      )}

      {isLoading ? (
        <p className="text-sm text-[var(--color-text-secondary)]">Loading…</p>
      ) : ads.length === 0 ? (
        <EmptyState title="No advertisements yet" description="Submit your first ad to start reaching NextHome visitors." />
      ) : (
        <div className="flex flex-col gap-3">
          {ads.map((ad) => (
            <div
              key={ad.id}
              className="flex items-center gap-3 rounded-[var(--radius-card)] border border-[var(--color-border-hairline)] bg-[var(--color-surface-raised)] p-4 shadow-[var(--elevation-xs)]"
            >
              <StatusBadge kind={ad.status === "live" ? "live" : ad.status === "rejected" ? "rejected" : "pending"} dense />
              {ad.isPublished === false && <StatusBadge kind="unavailable" label="Unpublished" dense />}
              <p className="font-bold text-[var(--color-text-primary)]">{ad.headline}</p>
              {ad.isPublished === false && (
                <Button variant="secondary" size="dense" className="ml-auto shrink-0" loading={busyId === ad.id} onClick={() => publishAgain(ad.id)}>
                  Publish again
                </Button>
              )}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
