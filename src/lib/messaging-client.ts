import { authedRequest as apiAuthedRequest } from "./backend-client";

export interface ConversationSummary {
  id: string;
  participantAId: string;
  participantAName: string;
  participantBId: string;
  participantBName: string;
  /** True once that account was deleted: its name reads "Deleted user", the history stays, and no new message can be sent. */
  participantADeleted: boolean;
  participantBDeleted: boolean;
  /** Human label for what this conversation is about — a listing title or
      a service category — and where to view it. */
  contextTitle: string;
  contextHref: string;
  lastMessageBody?: string;
  lastMessageSenderId?: string;
  lastMessageReadAt?: string | null;
  updatedAt: string;
}

/** A conversation is unread for `myUserId` when its latest message is from the
    other person and hasn't been read yet. */
export function isConversationUnread(conv: ConversationSummary, myUserId: string): boolean {
  return Boolean(conv.lastMessageSenderId && conv.lastMessageSenderId !== myUserId && !conv.lastMessageReadAt);
}

/** The other person in a conversation, from `myUserId`'s side. */
export function otherParticipant(conv: ConversationSummary, myUserId: string): { id: string; name: string; deleted: boolean } {
  return conv.participantAId === myUserId
    ? { id: conv.participantBId, name: conv.participantBName, deleted: conv.participantBDeleted }
    : { id: conv.participantAId, name: conv.participantAName, deleted: conv.participantADeleted };
}

export interface Message {
  id: string;
  conversationId: string;
  senderId: string;
  body: string;
  createdAt: string;
  readAt: string | null;
}

interface BackendParticipant {
  id: string;
  name: string;
  anonymizedAt?: string | null;
}

interface BackendMessage {
  id: string;
  conversationId: string;
  senderId: string;
  body: string;
  createdAt: string;
  readAt: string | null;
}

interface BackendConversation {
  id: string;
  listingId: string | null;
  serviceListingId: string | null;
  participantA: BackendParticipant;
  participantB: BackendParticipant;
  listing: { id: string; title: string } | null;
  serviceListing: { id: string; category: string } | null;
  messages: BackendMessage[]; // just the most recent, per GET /conversations
  updatedAt: string;
}

function toConversationSummary(b: BackendConversation): ConversationSummary {
  const last = b.messages[0];
  // A conversation can outlive what it was about: the listing or service may have been
  // deleted (its owner's account was purged), and then the API sends neither. This used
  // to throw on `serviceListing!`, taking the whole inbox down with it.
  const context = b.listing
    ? { title: b.listing.title, href: `/listing/${b.listing.id}` }
    : b.serviceListing
      ? { title: b.serviceListing.category, href: `/services/${b.serviceListing.id}` }
      : { title: "Listing no longer available", href: "/listings" };

  return {
    id: b.id,
    participantAId: b.participantA.id,
    participantAName: b.participantA.name,
    participantBId: b.participantB.id,
    participantBName: b.participantB.name,
    participantADeleted: Boolean(b.participantA.anonymizedAt),
    participantBDeleted: Boolean(b.participantB.anonymizedAt),
    contextTitle: context.title,
    contextHref: context.href,
    lastMessageBody: last?.body,
    lastMessageSenderId: last?.senderId,
    lastMessageReadAt: last?.readAt ?? null,
    updatedAt: b.updatedAt,
  };
}

/** Starts a conversation about a listing or service, or returns the
    existing one for that pair/context — matches POST /conversations'
    find-or-create behavior. Pass exactly one of listingId/serviceListingId. */
export async function apiStartConversation(
  context: { listingId: string } | { serviceListingId: string },
): Promise<{ id: string }> {
  return apiAuthedRequest<{ id: string }>("/conversations", {
    method: "POST",
    body: JSON.stringify(context),
  });
}

export async function apiFetchConversations(): Promise<ConversationSummary[]> {
  const result = await apiAuthedRequest<BackendConversation[]>("/conversations");
  return result.map(toConversationSummary);
}

export async function apiFetchMessages(conversationId: string): Promise<Message[]> {
  return apiAuthedRequest<Message[]>(`/conversations/${conversationId}/messages`);
}

export async function apiSendMessage(conversationId: string, body: string): Promise<Message> {
  return apiAuthedRequest<Message>(`/conversations/${conversationId}/messages`, {
    method: "POST",
    body: JSON.stringify({ body }),
  });
}

export async function apiMarkConversationRead(conversationId: string): Promise<void> {
  await apiAuthedRequest(`/conversations/${conversationId}/read`, { method: "PATCH" });
}
