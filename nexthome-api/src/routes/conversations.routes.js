const express = require("express");
const { body, param, validationResult } = require("express-validator");

const prisma = require("../lib/prisma");
const { authenticate, isServiceUserOnly, SERVICE_USER_ONLY_MESSAGE } = require("../middleware/auth.middleware");
const { getIO } = require("../lib/socket");
const { emitToUser } = require("../lib/realtime");

const router = express.Router();

function checkValidation(req, res) {
  const errors = validationResult(req);
  if (!errors.isEmpty()) {
    res.status(400).json({ errors: errors.array() });
    return false;
  }
  return true;
}

// Loads a conversation and checks the current user is actually a
// participant in it. Returns the conversation, or sends a 404/403 response
// and returns null if the caller should stop processing.
async function loadConversationForParticipant(req, res) {
  const conversation = await prisma.conversation.findUnique({
    where: { id: req.params.id },
  });
  if (!conversation) {
    res.status(404).json({ message: "Conversation not found." });
    return null;
  }
  const isParticipant =
    conversation.participantAId === req.user.sub ||
    conversation.participantBId === req.user.sub;
  if (!isParticipant) {
    res.status(403).json({ message: "You're not part of this conversation." });
    return null;
  }
  return conversation;
}

// -----------------------------------------------------------------------
// POST /conversations — start a conversation about a listing or service,
// OR return the existing one if this pair already has one for that
// listing/service (prevents duplicate threads for the same context).
// Body: { listingId } OR { serviceListingId }
// -----------------------------------------------------------------------
router.post(
  "/",
  authenticate,
  [
    body("listingId").optional().isString(),
    body("serviceListingId").optional().isString(),
  ],
  async (req, res) => {
    if (!checkValidation(req, res)) return;

    const { listingId, serviceListingId } = req.body;
    if (!listingId && !serviceListingId) {
      return res.status(400).json({
        message: "Provide either listingId or serviceListingId.",
      });
    }
    if (listingId && serviceListingId) {
      return res.status(400).json({
        message: "Provide only one of listingId or serviceListingId, not both.",
      });
    }

    // Messaging a landlord is a property feature; messaging a service provider
    // is not. A Service User-only account may start the second, never the first.
    if (listingId && (await isServiceUserOnly(req.user.sub))) {
      return res.status(403).json({ message: SERVICE_USER_ONLY_MESSAGE });
    }

    // Figure out who the other participant is: the listing's landlord, or
    // the service's provider. You can't start a conversation with yourself
    // about your own listing.
    let otherUserId;
    if (listingId) {
      const listing = await prisma.listing.findUnique({ where: { id: listingId } });
      // Unpublished listings are hidden from the public, so they can't be messaged about either.
      if (!listing || !listing.isPublished) return res.status(404).json({ message: "Listing not found." });
      otherUserId = listing.landlordId;
    } else {
      const service = await prisma.serviceListing.findUnique({ where: { id: serviceListingId } });
      // Same rule as for a property listing: an unpublished service is hidden, so it can't be messaged about.
      if (!service || !service.isPublished) return res.status(404).json({ message: "Service listing not found." });
      otherUserId = service.providerId;
    }

    if (otherUserId === req.user.sub) {
      return res.status(400).json({ message: "You can't message yourself about your own listing." });
    }

    const contextFilter = listingId ? { listingId } : { serviceListingId };

    // Check both possible orderings of participantA/B, since we don't
    // enforce which side is "A" vs "B" when creating.
    const existing = await prisma.conversation.findFirst({
      where: {
        ...contextFilter,
        OR: [
          { participantAId: req.user.sub, participantBId: otherUserId },
          { participantAId: otherUserId, participantBId: req.user.sub },
        ],
      },
    });
    if (existing) {
      return res.json(existing);
    }

    const conversation = await prisma.conversation.create({
      data: {
        ...contextFilter,
        participantAId: req.user.sub,
        participantBId: otherUserId,
      },
    });

    res.status(201).json(conversation);
  },
);

// -----------------------------------------------------------------------
// GET /conversations — the authenticated user's inbox: every conversation
// they're a participant in, most recently active first, with the last
// message and the other participant's basic info attached.
// -----------------------------------------------------------------------
router.get("/", authenticate, async (req, res) => {
  const conversations = await prisma.conversation.findMany({
    where: {
      OR: [{ participantAId: req.user.sub }, { participantBId: req.user.sub }],
    },
    include: {
      // anonymizedAt: set once that account was deleted, so the app can say so (the name is already "Deleted user").
      participantA: { select: { id: true, name: true, anonymizedAt: true } },
      participantB: { select: { id: true, name: true, anonymizedAt: true } },
      listing: { select: { id: true, title: true, photoUrl: true } },
      serviceListing: { select: { id: true, category: true } },
      messages: {
        // Archived messages (older than 60 days, Terms 4.9) are not shown to the two people
        // in the conversation: the preview is the latest message that is still visible.
        where: { archivedAt: null },
        orderBy: { createdAt: "desc" },
        take: 1, // just the most recent message, for an inbox preview
      },
    },
    orderBy: { updatedAt: "desc" },
  });

  res.json(conversations);
});

// -----------------------------------------------------------------------
// GET /conversations/:id/messages — the visible message history for one
// conversation (not the archived ones). Only accessible to its two participants.
// -----------------------------------------------------------------------
router.get(
  "/:id/messages",
  authenticate,
  [param("id").isString()],
  async (req, res) => {
    if (!checkValidation(req, res)) return;

    const conversation = await loadConversationForParticipant(req, res);
    if (!conversation) return; // response already sent

    // Archived messages stay in the database but are hidden here (Terms 4.9); an admin can
    // still read them: GET /admin/conversations/:id/messages.
    const messages = await prisma.message.findMany({
      where: { conversationId: conversation.id, archivedAt: null },
      orderBy: { createdAt: "asc" },
    });

    res.json(messages);
  },
);

// -----------------------------------------------------------------------
// POST /conversations/:id/messages — send a message. Only participants.
// Body: { body: string }
// -----------------------------------------------------------------------
router.post(
  "/:id/messages",
  authenticate,
  [param("id").isString(), body("body").isString().trim().notEmpty().isLength({ max: 1000 }).withMessage("Messages can be up to 1000 characters.")],
  async (req, res) => {
    if (!checkValidation(req, res)) return;

    const conversation = await loadConversationForParticipant(req, res);
    if (!conversation) return;

    // The history of a conversation with a deleted account stays readable (their
    // messages show as "Deleted user"), but nobody is there to receive a new one.
    const otherId = conversation.participantAId === req.user.sub ? conversation.participantBId : conversation.participantAId;
    const other = await prisma.user.findUnique({ where: { id: otherId }, select: { anonymizedAt: true } });
    if (other?.anonymizedAt) {
      return res.status(409).json({ message: "This person has deleted their account, so you can't send them a message." });
    }

    const message = await prisma.message.create({
      data: {
        conversationId: conversation.id,
        senderId: req.user.sub,
        body: req.body.body,
      },
    });

    // Bump the conversation's updatedAt so it sorts to the top of the
    // inbox — this is why GET /conversations orders by updatedAt.
    await prisma.conversation.update({
      where: { id: conversation.id },
      data: { updatedAt: new Date() },
    });

    // Real-time push (see lib/socket.js). `new-message` carries the message
    // itself, for whoever has this exact thread open, to append instantly
    // with no round trip. `conversation-updated` is deliberately just the
    // id — the inbox list's shape (participant names, context title, last-
    // message preview) is already built by toConversationSummary() on the
    // frontend from a REST refetch, so this only needs to say "something
    // changed here," not reconstruct that shape a second time over the
    // socket. Sent to both participants' personal rooms, including the
    // sender's, so their own other open tabs/devices stay in sync too.
    //
    // Deliberately isolated in its own try/catch: the message is already
    // committed at this point, so a failure here (Socket.IO not yet
    // initialized, an emit throwing) must not turn an already-successful
    // send into a client-visible 500 — that would make the frontend treat
    // the send as failed and leave the draft for a retry, creating a
    // duplicate message row on the next attempt.
    try {
      const io = getIO();
      io.to(`conversation:${conversation.id}`).emit("new-message", message);
      io.to(`user:${conversation.participantAId}`).emit("conversation-updated", { conversationId: conversation.id });
      io.to(`user:${conversation.participantBId}`).emit("conversation-updated", { conversationId: conversation.id });
    } catch (err) {
      console.error("Failed to push real-time message event:", err);
    }

    res.status(201).json(message);
  },
);

// -----------------------------------------------------------------------
// PATCH /conversations/:id/read — mark every message NOT sent by me (i.e.
// sent by the other participant) as read.
// -----------------------------------------------------------------------
router.patch(
  "/:id/read",
  authenticate,
  [param("id").isString()],
  async (req, res) => {
    if (!checkValidation(req, res)) return;

    const conversation = await loadConversationForParticipant(req, res);
    if (!conversation) return;

    const result = await prisma.message.updateMany({
      where: {
        conversationId: conversation.id,
        senderId: { not: req.user.sub },
        readAt: null,
      },
      data: { readAt: new Date() },
    });

    // Reading in one tab clears the unread dot in the user's other tabs too.
    // Reuses the event the inbox already listens for (it just refetches).
    if (result.count > 0) emitToUser(req.user.sub, "conversation-updated", { conversationId: conversation.id });

    res.json({ markedRead: result.count });
  },
);

module.exports = router;