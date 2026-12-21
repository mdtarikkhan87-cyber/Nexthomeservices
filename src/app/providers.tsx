"use client";

import { ReactNode } from "react";
import { MotionConfig } from "motion/react";
import { AuthProvider } from "@/lib/auth-context";
import { NotificationProvider } from "@/lib/notification-context";
import { ListingsProvider } from "@/lib/listings-context";
import { SocketProvider } from "@/lib/socket-context";
import { LiveUpdates } from "@/components/shared/LiveUpdates";
import { AuthGateProvider } from "@/components/shared/AuthGate";
import { Header } from "@/components/shared/Header";
import { RoleSessionPrompt } from "@/components/shared/RoleSessionPrompt";
import { RoleSwitchNoticeProvider } from "@/components/shared/RoleSwitchNotice";
import { PendingDeletionGate } from "@/components/shared/PendingDeletionGate";

// AUDIT FIX (Phase 4/5): the reduced-motion rule in globals.css only
// zeroes out CSS transition/animation durations — it has no effect on
// Motion's JS-driven transform/opacity animations (AuthGate,
// ConfirmationDialog), which use the transition prop, not CSS. Without
// this, a user with prefers-reduced-motion: reduce would still see full
// scale/slide motion on every modal — a real accessibility gap, now fixed
// at the root so every Motion component in the tree respects it automatically.
export function Providers({ children }: { children: ReactNode }) {
  return (
    <MotionConfig reducedMotion="user">
      <AuthProvider>
        {/* Inside AuthProvider — the notification feed is scoped to the
            active role, so it needs auth state to exist above it. Same
            reasoning for SocketProvider: the connection is only ever
            established once isAuthenticated is known. */}
        <SocketProvider>
          <NotificationProvider>
            <ListingsProvider>
              {/* Turns server-pushed events into live state updates; renders
                  nothing. Inside Auth/Listings/Notification so it can patch all three. */}
              <LiveUpdates />
              {/* Above AuthGateProvider because the dashboard's role guard
                  (RoleScoped) announces automatic role switches through it,
                  and that guard renders inside the gated tree. */}
              <RoleSwitchNoticeProvider>
                <AuthGateProvider>
                  {/* The page, capped (1600px, growing only as far as the
                      fluid content needs — see --width-wrapper in globals.css)
                      and centred. Beyond that width (a 2K/4K monitor, or the
                      browser zoomed out) the body's Off-white shows either
                      side, so the margins read as intentional instead of the
                      layout stretching. Same ground colour as the body, so
                      nothing changes below 1600px. */}
                  <div className="mx-auto flex w-full max-w-[var(--width-wrapper)] flex-1 flex-col bg-[var(--color-surface-base)]">
                    <Header />
                    {children}
                  </div>
                  {/* The conditional "how do you want to act today?" prompt.
                      Mounted at the root, not per page, because a session starts
                      wherever the user happens to be — and because mounting it
                      once is what makes "only when there is a real choice"
                      structurally true rather than a thing every page has to
                      remember not to re-trigger. */}
                  <RoleSessionPrompt />
                  {/* An account scheduled for deletion can do nothing but cancel or
                      log out; any request the API refuses for that reason lands here
                      too (see PendingDeletionGate). */}
                  <PendingDeletionGate />
                </AuthGateProvider>
              </RoleSwitchNoticeProvider>
            </ListingsProvider>
          </NotificationProvider>
        </SocketProvider>
      </AuthProvider>
    </MotionConfig>
  );
}
