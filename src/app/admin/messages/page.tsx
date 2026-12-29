"use client";

import { useEffect, useMemo, useState } from "react";
import { AdminLoadGate } from "@/components/admin/AdminLoadError";
import { ConversationMessagesDialog } from "@/components/admin/ConversationMessagesDialog";
import { Button } from "@/components/ui/Button";
import { EmptyState } from "@/components/ui/EmptyState";
import { Input, Label } from "@/components/ui/Input";
import { Loader } from "@/components/ui/Loader";
import { StatusBadge } from "@/components/ui/StatusBadge";
import { AdminConversationSummary, AdminUser, fetchUserConversations, useAdminUsers } from "@/lib/admin-client";
import { ROLE_LABELS } from "@/lib/roles";

const MAX_MATCHES = 8;

export default function AdminMessagesPage() {
  const { users, loadState, hasLoaded, reload } = useAdminUsers();
  const [query, setQuery] = useState("");
  const [selected, setSelected] = useState<AdminUser | null>(null);
  const [conversations, setConversations] = useState<AdminConversationSummary[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [viewing, setViewing] = useState<string | null>(null);

  const matches = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return [];
    return users.filter((u) => u.name.toLowerCase().includes(q));
  }, [query, users]);

  // Looking at an account's conversations is recorded in Activity, so it happens only
  // when an admin picks someone, never as they type.
  useEffect(() => {
    if (!selected) return;
    let cancelled = false;
    fetchUserConversations(selected.id)
      .then((result) => {
        if (!cancelled) setConversations(result);
      })
      .catch(() => {
        if (!cancelled) setFailed(true);
      });
    return () => {
      cancelled = true;
    };
  }, [selected]);

  const choose = (user: AdminUser) => {
    setConversations(null);
    setFailed(false);
    setSelected(user);
  };

  return (
    <div>
      <h1 className="text-2xl font-bold tracking-tight text-[var(--color-text-primary)]">Messages</h1>
      <p className="mt-1.5 text-[var(--color-text-secondary)]">
        Look up an account to read its conversations. Messages older than 60 days are archived: hidden from the
        people in the conversation, but kept here. Every look is recorded in Activity.
      </p>

      <AdminLoadGate load={{ loadState, hasLoaded, reload }} what="accounts" className="mt-6">
        <div className="mt-6 max-w-md">
          <Label htmlFor="message-user-search">Find an account</Label>
          <Input
            id="message-user-search"
            type="search"
            placeholder="Search by name"
            autoComplete="off"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
        </div>

        {query.trim() !== "" &&
          (matches.length === 0 ? (
            <p className="mt-3 text-sm text-[var(--color-text-secondary)]">No account matches &ldquo;{query.trim()}&rdquo;.</p>
          ) : (
            <ul className="mt-3 flex max-w-md flex-col gap-1.5" aria-label="Matching accounts">
              {matches.slice(0, MAX_MATCHES).map((user) => (
                <li key={user.id}>
                  <button
                    type="button"
                    onClick={() => choose(user)}
                    className="flex w-full flex-col rounded-[var(--radius-control)] border border-[var(--color-border-hairline)] bg-[var(--color-surface-raised)] px-3.5 py-2.5 text-left transition-colors duration-[var(--motion-duration-short)] hover:border-[var(--color-brand-accent)]"
                  >
                    <span className="font-bold text-[var(--color-text-primary)]">{user.name}</span>
                    <span className="text-sm text-[var(--color-text-secondary)]">
                      {user.roles.map((r) => ROLE_LABELS[r.role]).join(", ")}
                    </span>
                  </button>
                </li>
              ))}
              {matches.length > MAX_MATCHES && (
                <li className="px-1 text-sm text-[var(--color-text-secondary)]">
                  {matches.length - MAX_MATCHES} more: type more of the name to narrow it down.
                </li>
              )}
            </ul>
          ))}

        {selected && (
          <section className="mt-8" aria-labelledby="conversations-heading">
            <h2 id="conversations-heading" className="text-lg font-bold text-[var(--color-text-primary)]">
              Conversations of {selected.name}
            </h2>
            {failed ? (
              <EmptyState
                className="mt-4"
                title="Couldn't load these conversations"
                description="Something went wrong asking for them."
                action={
                  <Button variant="secondary" size="dense" onClick={() => choose(selected)}>
                    Try again
                  </Button>
                }
              />
            ) : conversations === null ? (
              <Loader label="Loading conversations…" className="mt-2" />
            ) : conversations.length === 0 ? (
              <EmptyState className="mt-4" title="No conversations" description={`${selected.name} hasn't messaged anyone.`} />
            ) : (
              <ul className="mt-4 flex flex-col gap-3">
                {conversations.map((c) => (
                  <li
                    key={c.id}
                    className="flex flex-wrap items-center gap-3 rounded-[var(--radius-card)] border border-[var(--color-border-hairline)] bg-[var(--color-surface-raised)] p-5 shadow-[var(--elevation-xs)]"
                  >
                    <div className="min-w-0 flex-1">
                      <p className="font-bold text-[var(--color-text-primary)]">{c.participants.map((p) => p.name).join(" and ")}</p>
                      <p className="mt-0.5 text-sm text-[var(--color-text-secondary)]">
                        {c.context ? `About: ${c.context.title}` : "About: a listing that is no longer available"} · Last activity{" "}
                        {new Date(c.updatedAt).toLocaleDateString()}
                      </p>
                      <p className="mt-0.5 text-sm text-[var(--color-text-secondary)]">
                        {c.messageCount} message{c.messageCount === 1 ? "" : "s"}
                      </p>
                    </div>
                    {c.archivedCount > 0 && <StatusBadge kind="unavailable" label={`${c.archivedCount} archived`} dense />}
                    <Button variant="secondary" size="dense" onClick={() => setViewing(c.id)}>
                      View messages
                    </Button>
                  </li>
                ))}
              </ul>
            )}
          </section>
        )}
      </AdminLoadGate>

      {viewing && <ConversationMessagesDialog open conversationId={viewing} onClose={() => setViewing(null)} />}
    </div>
  );
}
