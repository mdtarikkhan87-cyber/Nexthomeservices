"use client";

import { createContext, useCallback, useContext, useEffect, useMemo, useState, ReactNode } from "react";
import { RoleName, TenantBuyerContext } from "./types";
import {
  apiRegister,
  apiLogin,
  apiLogout,
  apiFetchCurrentUser,
  apiAddRole,
  apiDeleteAccount,
  apiCancelAccountDeletion,
  setPendingDeletionHandler,
  RegisterInput,
} from "./backend-client";

// ===========================================================================
// REAL BACKEND INTEGRATION (2 Sept 2026)
// ===========================================================================
// This file previously held demo-only, in-memory auth state with no backend.
// It's now wired to the real NextHome API (see backend-client.ts), while
// keeping the SAME public shape (isAuthenticated, roles, activeRole,
// needsRoleChoice, etc.) so AuthGate, RoleScoped, and every other consumer
// built against the old interface keeps working unchanged.
//
// What changed concretely:
//   - login() now takes (email, password), is async, and can throw.
//   - A new register() function replaces the old demo "pick an account" flow.
//   - Session now persists across page reloads: on mount, we check for a
//     stored token and re-hydrate the user from GET /auth/me if one exists.
//   - addRole/addRoles now call the real backend, then re-fetch the
//     authoritative user record rather than computing role state locally.
//
// What did NOT change: activeRole / needsRoleChoice / role-preference
// persistence is still a pure client-side view concept — the backend has no
// notion of "active role", by design (see roles.guard.js on the backend).
// ===========================================================================

export interface HeldRole {
  role: RoleName;
  state: "role-added" | "pending-admin-document-review" | "role-verified";
  subscriptionState?: "inactive" | "pending-confirmation" | "active"; // Landlord only
  /** Tenant/Buyer only — a switchable context (not a separate role), defaults to "rent". */
  context?: TenantBuyerContext;
}

export interface AuthUser {
  id: string;
  name: string;
  email: string;
  roles: RoleName[];
  /** Orthogonal to `roles` — real, backend-verified now (User.isAdmin on
      the server), never combined with the tenant/landlord/etc. role
      system. Admin routes (AdminGate) gate on this flag directly. */
  isAdmin?: boolean;
  /** The account's phone number has already passed OTP verification
      (during registration or later). */
  /** E.164, e.g. +2348012345678. */
  phone?: string;
  /** ISO timestamp the account was created. */
  createdAt?: string;
  phoneVerified?: boolean;
  /** The emailed verification link has been clicked. */
  emailVerified?: boolean;
  /** ISO date. Set only while the account is scheduled for deletion: the account
      can then do nothing but cancel or log out (PendingDeletionGate). */
  deletionScheduledFor?: string;
  /** Verification Check (Terms 5.12.4). "YYYY-MM-DD"; absent for accounts from before the
      check and for companies. */
  dateOfBirth?: string;
  /** "company" registrations also supply a CAC certificate and proof of address. */
  accountType?: "individual" | "company";
  companyName?: string;
}

interface AuthState {
  isAuthenticated: boolean;
  /** True only until the initial mount-time session check (GET /auth/me via
      a stored token) has finished. Lets consumers avoid a flash of
      logged-out UI while that check is in flight, if they choose to. */
  isHydrating: boolean;
  user: AuthUser | null;
  roles: HeldRole[];
  activeRole: RoleName | null;
  needsRoleChoice: boolean;
}

interface AuthContextValue extends AuthState {
  login: (email: string, password: string) => Promise<void>;
  register: (input: RegisterInput) => Promise<void>;
  logout: () => void;
  /** Asks to delete the account (the API re-checks the password and rejects with a
      message if it is wrong). Nothing is removed yet: content is hidden, the user is
      signed out here and everywhere, and has a grace period to log in and cancel.
      Resolves with the ISO date the deletion is scheduled for. */
  deleteAccount: (password: string) => Promise<string>;
  /** Cancels a pending deletion. Content stays unpublished until republished by hand. */
  cancelAccountDeletion: () => Promise<void>;
  /** Re-fetches the current user's roles/state from the backend without
      touching activeRole or needsRoleChoice — for surfaces (like the
      dashboard) that need to notice something an admin changed
      out-of-band, e.g. a role moving from pending review to verified.
      Returns the freshly-fetched roles directly (not just via context
      state) so a caller gating on role state right this instant — e.g. the
      Submit button on a listing draft — doesn't have to wait a render
      cycle for the context to catch up before checking it. */
  refreshUser: () => Promise<HeldRole[] | null>;
  /** Patches one held role in place (live updates). No-op if the role isn't held. */
  applyRoleUpdate: (role: RoleName, patch: Partial<Pick<HeldRole, "state" | "subscriptionState">>) => void;
  /** Patches the signed-in user's own account fields in place (live updates). */
  applyUserPatch: (patch: Partial<AuthUser>) => void;
  setActiveRole: (role: RoleName) => void;
  addRole: (role: RoleName) => Promise<void>;
  addRoles: (roles: RoleName[]) => Promise<void>;
  /** False only for an account whose sole role is Service User: it finds and
      messages service providers but has no property features (save a home,
      message a landlord). The server enforces the same rule. */
  canUsePropertyFeatures: boolean;
  chooseSessionRole: (role: RoleName) => void;
  clearRolePreference: (userId?: string) => void;
  setTenantBuyerContext: (context: TenantBuyerContext) => void;
}

const AuthContext = createContext<AuthContextValue | null>(null);

const activeRoleKey = (userId: string) => `activeRole:${userId}`;

/** Maps GET /auth/me (as returned by apiFetchCurrentUser) onto AuthUser. */
function toAuthUser(r: NonNullable<Awaited<ReturnType<typeof apiFetchCurrentUser>>>): AuthUser {
  return {
    id: r.id,
    name: r.name,
    email: r.email,
    roles: r.roles,
    isAdmin: r.isAdmin,
    phone: r.phone,
    createdAt: r.createdAt,
    phoneVerified: r.phoneVerified,
    emailVerified: r.emailVerified,
    deletionScheduledFor: r.deletionScheduledFor,
    dateOfBirth: r.dateOfBirth,
    accountType: r.accountType,
    companyName: r.companyName,
  };
}

const ROLE_PRIORITY: RoleName[] = ["tenant-buyer", "landlord", "service-provider", "advertiser", "service-user"];

function primaryRole(roles: RoleName[]): RoleName | null {
  return ROLE_PRIORITY.find((r) => roles.includes(r)) ?? roles[0] ?? null;
}

function readStoredRole(userId: string): RoleName | null {
  if (typeof window === "undefined") return null;
  try {
    return (localStorage.getItem(activeRoleKey(userId)) as RoleName | null) ?? null;
  } catch {
    return null;
  }
}

function writeStoredRole(userId: string, role: RoleName | null) {
  if (typeof window === "undefined") return;
  try {
    if (role) localStorage.setItem(activeRoleKey(userId), role);
    else localStorage.removeItem(activeRoleKey(userId));
  } catch {
    /* non-fatal */
  }
}

function resolveRoleSelection(user: AuthUser): Pick<AuthState, "activeRole" | "needsRoleChoice"> {
  const { roles } = user;
  if (roles.length === 0) return { activeRole: null, needsRoleChoice: false };

  if (roles.length === 1) {
    writeStoredRole(user.id, roles[0]);
    return { activeRole: roles[0], needsRoleChoice: false };
  }

  const stored = readStoredRole(user.id);
  if (stored && roles.includes(stored)) return { activeRole: stored, needsRoleChoice: false };
  if (stored) writeStoredRole(user.id, null);

  return { activeRole: primaryRole(roles), needsRoleChoice: true };
}

export function AuthProvider({ children }: { children: ReactNode }) {
  const [state, setState] = useState<AuthState>({
    isAuthenticated: false,
    isHydrating: true,
    user: null,
    roles: [],
    activeRole: null,
    needsRoleChoice: false,
  });

  // Any API call refused because the account is scheduled for deletion lands here
  // (see ACCOUNT_PENDING_DELETION in backend-client.ts) and flips the user into the
  // pending state, which PendingDeletionGate turns into the "cancel?" screen. This is
  // what makes EVERY page degrade the same way, whichever request it happened to make.
  useEffect(() => {
    setPendingDeletionHandler((scheduledFor) =>
      setState((prev) =>
        prev.user
          ? { ...prev, user: { ...prev.user, deletionScheduledFor: scheduledFor ?? prev.user.deletionScheduledFor ?? new Date().toISOString() } }
          : prev,
      ),
    );
    return () => setPendingDeletionHandler(null);
  }, []);

  // Runs once on mount, client-side only. If a token is already stored
  // (returning user, page refresh), this silently restores their session by
  // asking the backend who they are — this is the persistence that the old
  // demo-only version explicitly did not have.
  useEffect(() => {
    let cancelled = false;
    (async () => {
      const result = await apiFetchCurrentUser();
      if (cancelled) return;
      if (result) {
        const user = toAuthUser(result);
        setState({
          isAuthenticated: true,
          isHydrating: false,
          user,
          roles: result.heldRoles,
          ...resolveRoleSelection(user),
        });
      } else {
        setState((prev) => ({ ...prev, isHydrating: false }));
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  const login = useCallback(async (email: string, password: string) => {
    await apiLogin(email, password);
    const result = await apiFetchCurrentUser();
    if (!result) throw new Error("Login succeeded but fetching the profile failed.");
    const user = toAuthUser(result);
    setState({
      isAuthenticated: true,
      isHydrating: false,
      user,
      roles: result.heldRoles,
      ...resolveRoleSelection(user),
    });
  }, []);

   const register = useCallback(
    async (input: RegisterInput) => {
      await apiRegister(input);
      const result = await apiFetchCurrentUser();
      if (!result) throw new Error("Registration succeeded but fetching the profile failed.");
      const user = toAuthUser(result);
      // Deliberately NOT resolveRoleSelection() here, even for a multi-role
      // signup. That helper sets needsRoleChoice: true, which pops the
      // global "How do you want to act today?" prompt (RoleSessionPrompt) —
      // and choosing a role there navigates straight to its dashboard,
      // bypassing the trust-layer/OTP step the register page is about to
      // show. There is no genuine choice to make immediately after
      // registering: the roles were just picked, seconds ago, on this same
      // form — so pick a sane default and persist it instead of re-asking.
      const active = primaryRole(user.roles);
      if (active) writeStoredRole(user.id, active);
      setState({
        isAuthenticated: true,
        isHydrating: false,
        user,
        roles: result.heldRoles,
        activeRole: active,
        needsRoleChoice: false,
      });
    },
    [],
  );

  const logout = useCallback(() => {
    // Fire-and-forget: local state clears immediately; the server-side
    // revocation completes in the background.
    void apiLogout();
    // The saved role preference deliberately survives logout — signing back
    // in restores it rather than re-asking.
    setState({ isAuthenticated: false, isHydrating: false, user: null, roles: [], activeRole: null, needsRoleChoice: false });
  }, []);

  const deleteAccount = useCallback(async (password: string) => {
    const { deletionScheduledFor } = await apiDeleteAccount(password);
    // The server has already signed this user out everywhere; clear this tab the same
    // way logout does (this also clears the refresh cookie).
    void apiLogout();
    setState({ isAuthenticated: false, isHydrating: false, user: null, roles: [], activeRole: null, needsRoleChoice: false });
    return deletionScheduledFor;
  }, []);

  const setActiveRole = useCallback((role: RoleName) => {
    setState((prev) => {
      if (prev.user && !prev.user.roles.includes(role)) return prev;
      if (prev.user) writeStoredRole(prev.user.id, role);
      return { ...prev, activeRole: role, needsRoleChoice: false };
    });
  }, []);

  const chooseSessionRole = useCallback((role: RoleName) => setActiveRole(role), [setActiveRole]);

  const clearRolePreference = useCallback((userId?: string) => {
    setState((prev) => {
      const id = userId ?? prev.user?.id;
      if (id) writeStoredRole(id, null);
      return prev;
    });
  }, []);

  const addRoles = useCallback(async (incoming: RoleName[]) => {
    // Ask the backend for each new role, then re-fetch the authoritative
    // record rather than computing role state locally in two places.
    for (const role of incoming) {
      await apiAddRole(role);
    }
    const result = await apiFetchCurrentUser();
    if (!result) throw new Error("Adding role(s) succeeded but re-fetching the profile failed.");

    const user = toAuthUser(result);
    const active = primaryRole(incoming) ?? readStoredRole(user.id) ?? primaryRole(user.roles);
    if (active) writeStoredRole(user.id, active);

    setState((prev) => ({
      ...prev,
      isAuthenticated: true,
      user,
      roles: result.heldRoles,
      activeRole: active,
      needsRoleChoice: false,
    }));
  }, []);

  const addRole = useCallback((role: RoleName) => addRoles([role]), [addRoles]);

  const refreshUser = useCallback(async () => {
    const result = await apiFetchCurrentUser();
    if (!result) return null; // token expired/missing — leave existing state, apiFetchCurrentUser has its own handling
    const user = toAuthUser(result);
    setState((prev) => ({
      ...prev,
      isAuthenticated: true,
      user,
      // The Renting/Buying toggle is client-side view state the backend doesn't
      // store yet (see setTenantBuyerContext) — a refresh, including the one
      // that runs after every live-update reconnect, must not reset it.
      roles: result.heldRoles.map((h) => ({
        ...h,
        context: h.context ?? prev.roles.find((p) => p.role === h.role)?.context,
      })),
    }));
    return result.heldRoles;
  }, []);

  const cancelAccountDeletion = useCallback(async () => {
    await apiCancelAccountDeletion();
    await refreshUser();
  }, [refreshUser]);

  const applyRoleUpdate = useCallback<AuthContextValue["applyRoleUpdate"]>((role, patch) => {
    setState((prev) => {
      if (!prev.roles.some((r) => r.role === role)) return prev;
      return { ...prev, roles: prev.roles.map((r) => (r.role === role ? { ...r, ...patch } : r)) };
    });
  }, []);

  const applyUserPatch = useCallback<AuthContextValue["applyUserPatch"]>((patch) => {
    setState((prev) => (prev.user ? { ...prev, user: { ...prev.user, ...patch } } : prev));
  }, []);

  const setTenantBuyerContext = useCallback((context: TenantBuyerContext) => {
    // Client-side view state only for now — the backend does store a
    // per-role `context` field, but no endpoint updates it yet.
    setState((prev) => ({
      ...prev,
      roles: prev.roles.map((r) => (r.role === "tenant-buyer" ? { ...r, context } : r)),
    }));
  }, []);

  const value = useMemo(
    () => ({
      ...state,
      login,
      register,
      logout,
      deleteAccount,
      cancelAccountDeletion,
      setActiveRole,
      chooseSessionRole,
      clearRolePreference,
      addRole,
      addRoles,
      setTenantBuyerContext,
      refreshUser,
      applyRoleUpdate,
      applyUserPatch,
      canUsePropertyFeatures: !(state.roles.length > 0 && state.roles.every((r) => r.role === "service-user")),
    }),
    [state, login, register, logout, deleteAccount, cancelAccountDeletion, setActiveRole, chooseSessionRole, clearRolePreference, addRole, addRoles, setTenantBuyerContext, refreshUser, applyRoleUpdate, applyUserPatch],
  );

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useAuth() {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error("useAuth must be used within AuthProvider");
  return ctx;
}