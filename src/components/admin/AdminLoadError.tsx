"use client";

import { ReactNode } from "react";
import { Button } from "@/components/ui/Button";
import { EmptyState } from "@/components/ui/EmptyState";
import { Loader } from "@/components/ui/Loader";
import type { AdminLoad } from "@/lib/admin-client";

// A failed load must never look like an empty list ("No users yet" when the API
// was simply unreachable). Two shapes:
//   - the whole-section error, when there is nothing to show yet;
//   - a slim banner above the data, when a REFRESH failed but older data is still on screen.
// Both carry a Retry button and role="alert".

export function AdminLoadError({
  title,
  description = "Check your connection and try again. If it keeps happening, your session may have expired: sign in again.",
  onRetry,
  variant = "section",
  className,
}: {
  title: string;
  description?: string;
  onRetry: () => void;
  variant?: "section" | "banner";
  className?: string;
}) {
  if (variant === "banner") {
    return (
      <div
        role="alert"
        className={`flex flex-wrap items-center gap-3 rounded-[var(--radius-control)] border border-[var(--color-status-rejected)] px-3.5 py-2.5 ${className ?? ""}`}
      >
        <p className="min-w-0 flex-1 text-sm text-[var(--color-text-primary)]">
          <span className="font-bold">{title}</span> {description}
        </p>
        <Button variant="secondary" size="dense" onClick={onRetry}>
          Retry
        </Button>
      </div>
    );
  }

  return (
    <div role="alert" className={className}>
      <EmptyState
        title={title}
        description={description}
        action={
          <Button variant="secondary" size="dense" onClick={onRetry}>
            Retry
          </Button>
        }
      />
    </div>
  );
}

/**
 * Decides what a page shows for the data behind it. Pass one hook's load info, or several
 * (Overview reads three): the children render once everything has loaded at least once.
 *
 *   still loading the first time        -> Loader
 *   the first load failed               -> the whole-section error with Retry
 *   a later refresh failed (data shown) -> a banner with Retry, and the data underneath
 *   otherwise                           -> the children
 */
export function AdminLoadGate({
  load,
  what,
  loadingLabel,
  className,
  children,
}: {
  load: AdminLoad | AdminLoad[];
  /** What is being loaded, in a few words, for the messages: "users", "listings"... */
  what: string;
  loadingLabel?: string;
  className?: string;
  children: ReactNode;
}) {
  const loads = Array.isArray(load) ? load : [load];
  const retry = () => loads.filter((l) => l.loadState === "error").forEach((l) => l.reload());

  const neverLoaded = loads.filter((l) => !l.hasLoaded);
  if (neverLoaded.some((l) => l.loadState === "error")) {
    return <AdminLoadError className={className} title={`Couldn't load ${what}`} onRetry={retry} />;
  }
  if (neverLoaded.length > 0) {
    return <Loader label={loadingLabel ?? `Loading ${what}…`} className={className} />;
  }

  const refreshFailed = loads.some((l) => l.loadState === "error");
  return (
    <>
      {refreshFailed && (
        <AdminLoadError
          variant="banner"
          className={className}
          title={`Couldn't refresh ${what}.`}
          description="What you see may be out of date."
          onRetry={retry}
        />
      )}
      {children}
    </>
  );
}
