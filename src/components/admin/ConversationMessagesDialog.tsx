"use client";

import { useState } from "react";
import { Button } from "@/components/ui/Button";
import { EmptyState } from "@/components/ui/EmptyState";
import { StatusBadge } from "@/components/ui/StatusBadge";
import { ReviewDialogShell } from "./ReviewDialogShell";
import { useAdminReview } from "@/lib/use-admin-review";
import { AdminConversationDetail, AdminConversationMessage, fetchConversationMessages } from "@/lib/admin-client";
import { cn } from "@/lib/utils";

const when = (iso: string) => new Date(iso).toLocaleString();

function MessageRow({ message }: { message: AdminConversationMessage }) {
  const archived = message.archivedAt !== null;
  return (
    <li
      className={cn(
        "rounded-[var(--radius-control)] border px-3.5 py-2.5",
        archived
          ? "border-dashed border-[var(--color-border-default)] bg-[var(--color-surface-dense)]/60"
          : "border-[var(--color-border-hairline)] bg-[var(--color-surface-raised)]"
      )}
    >
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        <p className="font-bold text-[var(--color-text-primary)]">{message.senderName ?? "Unknown sender"}</p>
        <p className="text-sm text-[var(--color-text-secondary)]">Sent {when(message.createdAt)}</p>
        {archived && <StatusBadge kind="unavailable" label="Archived" dense />}
      </div>
      <p className="mt-1 whitespace-pre-wrap break-words text-[var(--color-text-primary)]">{message.body}</p>
      {archived && message.archivedAt && (
        <p className="mt-1 text-xs text-[var(--color-text-secondary)]">
          Archived {when(message.archivedAt)}: hidden from the people in this conversation.
        </p>
      )}
    </li>
  );
}

// Opened fresh per conversation by its caller, like the other admin review dialogs.
export function ConversationMessagesDialog({
  open,
  conversationId,
  onClose,
}: {
  open: boolean;
  conversationId: string;
  onClose: () => void;
}) {
  const { state, reload } = useAdminReview<AdminConversationDetail>(() => fetchConversationMessages(conversationId));
  const [archivedOnly, setArchivedOnly] = useState(false);

  const detail = state.status === "loaded" ? state.data : null;
  const names = detail?.conversation.participants.map((p) => p.name).join(" and ");
  const archivedCount = detail?.messages.filter((m) => m.archivedAt !== null).length ?? 0;

  return (
    <ReviewDialogShell
      open={open}
      titleId="conversation-messages-title"
      title={names ? `Conversation: ${names}` : "Conversation"}
      subtitle={detail?.conversation.context ? `About: ${detail.conversation.context.title}` : undefined}
      state={state}
      errorTitle="Couldn't load this conversation"
      onReload={reload}
      onClose={onClose}
      renderBody={(data) => {
        const shown = archivedOnly ? data.messages.filter((m) => m.archivedAt !== null) : data.messages;
        return (
          <div className="flex flex-col gap-3">
            <div className="flex flex-wrap items-center gap-2">
              <p className="mr-auto text-sm text-[var(--color-text-secondary)]">
                {data.messages.length} message{data.messages.length === 1 ? "" : "s"}, {archivedCount} archived
              </p>
              <Button variant={archivedOnly ? "secondary" : "primary"} size="dense" aria-pressed={!archivedOnly} onClick={() => setArchivedOnly(false)}>
                All messages
              </Button>
              <Button variant={archivedOnly ? "primary" : "secondary"} size="dense" aria-pressed={archivedOnly} onClick={() => setArchivedOnly(true)}>
                Archived only
              </Button>
            </div>
            {shown.length === 0 ? (
              <EmptyState
                title={archivedOnly ? "No archived messages" : "No messages"}
                description={archivedOnly ? "Nothing in this conversation is older than 60 days yet." : "Nobody has written in this conversation."}
              />
            ) : (
              <ul className="flex flex-col gap-2">
                {shown.map((m) => (
                  <MessageRow key={m.id} message={m} />
                ))}
              </ul>
            )}
          </div>
        );
      }}
      footer={
        <Button variant="secondary" size="dense" onClick={onClose}>
          Close
        </Button>
      }
    />
  );
}
