import { ApiError } from "./backend-client";

// What an admin sees when an action (verify, reject, approve, resolve, activate...) fails.
//
// Only a SHORT message string is ever shown: the server's own `message` when it sent one (those are
// written for people: "This role is already verified."), capped at 200 characters. Never a stack
// trace, a status line, or a raw response body (ApiError never carries one).

export const MAX_ACTION_ERROR_LENGTH = 200;
export const GENERIC_ACTION_ERROR = "Something went wrong. Try again.";
export const UNREACHABLE_ACTION_ERROR = "Couldn't reach the server. Check your connection and try again.";
export const SESSION_EXPIRED_ACTION_ERROR = "Your session has expired. Sign in again.";
export const NOT_ADMIN_ACTION_ERROR = "This account doesn't have admin access.";

/** An error whose message was written by this app for the admin, safe to show as it is. */
export class AdminActionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AdminActionError";
  }
}

// request() falls back to this when the response had no readable message.
const NO_MESSAGE = /^Request failed with status \d+$/;

function shorten(text: string): string {
  const oneLine = text.replace(/\s+/g, " ").trim();
  return oneLine.length > MAX_ACTION_ERROR_LENGTH ? `${oneLine.slice(0, MAX_ACTION_ERROR_LENGTH - 1).trimEnd()}…` : oneLine;
}

export function describeAdminActionError(err: unknown): string {
  if (err instanceof AdminActionError) return shorten(err.message) || GENERIC_ACTION_ERROR;

  if (err instanceof ApiError) {
    if (err.status === 401) return SESSION_EXPIRED_ACTION_ERROR;
    if (err.status === 403 && !err.code) return NOT_ADMIN_ACTION_ERROR;
    const message = typeof err.message === "string" ? shorten(err.message) : "";
    // No readable message (empty, the generic status line, a stringified object, or something that looks like markup).
    if (!message || NO_MESSAGE.test(message) || message.includes("[object ") || message.startsWith("<")) return GENERIC_ACTION_ERROR;
    return message;
  }

  // Not an API answer at all: the network is down, the request timed out, CORS blocked it.
  return UNREACHABLE_ACTION_ERROR;
}
