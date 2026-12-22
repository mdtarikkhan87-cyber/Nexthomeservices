"use client";

import { Suspense, useState } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import Link from "next/link";
import { AnimatePresence, motion } from "motion/react";
import { isValidPhoneNumber } from "react-phone-number-input";
import { Button } from "@/components/ui/Button";
import { Input, Label, PasswordInput } from "@/components/ui/Input";
import { PhoneNumberField } from "@/components/ui/PhoneNumberField";
import { PasswordRequirements } from "@/components/ui/PasswordRequirements";
import { StatusBanner } from "@/components/ui/StatusBanner";
import { IconCheck } from "@/components/ui/icons";
import { consumeAuthReturnTo } from "@/components/shared/AuthGate";
import { TrustLayerVerification } from "@/components/shared/TrustLayerVerification";
import { useAuth } from "@/lib/auth-context";
import { dateOfBirthError, latestAdultBirthDate } from "@/lib/date-of-birth";
import { passwordMeetsRules } from "@/lib/password-rules";
import { ROLE_BLURBS, ROLE_LABELS, roleLandingHref } from "@/lib/roles";
import { RoleName } from "@/lib/types";
import { cn } from "@/lib/utils";

// The roles for people who USE the site sit together at the top (Renter / Buyer,
// Service User), then Landlord; the roles that offer something under "Also available".
const PRIMARY_ROLES: RoleName[] = ["tenant-buyer", "service-user", "landlord"];
const SECONDARY_ROLES: RoleName[] = ["service-provider", "advertiser"];

// Every role now goes through phone + document review — extended from the
// original landlord/service-provider-only scope (PRD §6.1) to all four.
const NEEDS_TRUST_LAYER: RoleName[] = ["landlord", "tenant-buyer", "service-provider", "advertiser", "service-user"];

type Step = "role" | "basic-info" | "trust-layer" | "pending";
type AccountType = "individual" | "company";

const STEP_ORDER: { key: Step; label: string }[] = [
  { key: "role", label: "Choose your roles" },
  { key: "basic-info", label: "Your details" },
  { key: "trust-layer", label: "Identity verification" },
  { key: "pending", label: "Under review" },
];

function RoleOption({
  role,
  selected,
  onToggle,
  emphasis,
}: {
  role: RoleName;
  selected: boolean;
  onToggle: () => void;
  emphasis: "primary" | "secondary";
}) {
  return (
    <button
      type="button"
      role="checkbox"
      aria-checked={selected}
      onClick={onToggle}
      className={cn(
        "flex w-full items-start gap-3.5 rounded-[var(--radius-card)] border p-4 text-left transition-[border-color,box-shadow,background-color] duration-[var(--motion-duration-short)]",
        selected
          ? "border-[var(--color-brand-primary)] bg-[color-mix(in_srgb,var(--color-brand-primary)_8%,transparent)] shadow-[var(--elevation-xs)]"
          : "border-[var(--color-border-hairline)] hover:border-[var(--color-brand-accent)] hover:shadow-[var(--elevation-xs)]"
      )}
    >
      <span
        aria-hidden
        className={cn(
          "mt-0.5 flex h-5 w-5 shrink-0 items-center justify-center rounded-[6px] border-2 transition-colors duration-[var(--motion-duration-short)]",
          selected
            ? "border-[var(--color-brand-primary)] bg-[var(--color-brand-primary)] text-white"
            : "border-[var(--color-border-default)]"
        )}
      >
        <AnimatePresence initial={false}>
          {selected && (
            <motion.span
              initial={{ scale: 0.4, opacity: 0 }}
              animate={{ scale: 1, opacity: 1 }}
              exit={{ scale: 0.4, opacity: 0 }}
              transition={{ duration: 0.16, ease: [0.22, 1, 0.36, 1] }}
              className="flex"
            >
              <IconCheck className="h-3 w-3" />
            </motion.span>
          )}
        </AnimatePresence>
      </span>
      <span className="min-w-0">
        <span
          className={cn(
            "block font-bold text-[var(--color-text-primary)]",
            emphasis === "secondary" && "text-sm"
          )}
        >
          {ROLE_LABELS[role]}
        </span>
        <span className="u-ui block text-sm text-[var(--color-text-secondary)]">{ROLE_BLURBS[role]}</span>
      </span>
    </button>
  );
}

function RegisterFlow() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const { register, isAuthenticated, isHydrating, user, roles: heldRoles } = useAuth();

  const suggested = searchParams.get("role") as RoleName | null;
  const nextParam = searchParams.get("next");

  const [step, setStep] = useState<Step>("role");
  const [selected, setSelected] = useState<RoleName[]>(() => (suggested ? [suggested] : []));
  const [returnContext] = useState(() => consumeAuthReturnTo());
  const [resumed, setResumed] = useState(false);

  // register() creates the real account at the "basic info" step, before
  // phone OTP / document review happen — so a refresh (or closed tab)
  // between then and "Submit for review" leaves a real, authenticated,
  // partially-verified account behind. Without this, that account is
  // stranded: its email/phone are now taken, but landing back on /register
  // just shows role selection again, which fails immediately with "already
  // in use". Detect that case once auth hydrates and jump straight to
  // wherever the account actually is instead.
  //
  // Done as a render-time state adjustment (React's documented pattern for
  // deriving state from changing inputs) rather than in an effect: it fires
  // once, guarded by `resumed`, and avoids a cascading extra render.
  if (!isHydrating && !resumed && isAuthenticated && user) {
    const incomplete = heldRoles.filter(
      (h) => NEEDS_TRUST_LAYER.includes(h.role) && h.state !== "role-verified"
    );
    // Nothing unfinished means a fresh-signup form — leave it alone.
    if (incomplete.length > 0) {
      setSelected(user.roles);
      setStep(incomplete.some((h) => h.state === "role-added") ? "trust-layer" : "pending");
      setResumed(true);
    }
  }

  // Basic info — collected BEFORE register() is called, since the backend
  // needs all of this (including motherMaidenName) at registration time.
  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const [phone, setPhone] = useState<string | undefined>(undefined);
  const [phoneTouched, setPhoneTouched] = useState(false);
  const [password, setPassword] = useState("");
  const [motherMaidenName, setMotherMaidenName] = useState("");
  // Verification Check (Terms 5.12.4): an individual gives a date of birth, which our team
  // compares with their photo ID; a company gives its name, which must match its CAC certificate.
  const [accountType, setAccountType] = useState<AccountType>("individual");
  const [dateOfBirth, setDateOfBirth] = useState("");
  const [dateOfBirthTouched, setDateOfBirthTouched] = useState(false);
  const [companyName, setCompanyName] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const returnTo = nextParam || returnContext?.returnTo || null;

  const toggle = (role: RoleName) =>
    setSelected((prev) => (prev.includes(role) ? prev.filter((r) => r !== role) : [...prev, role]));

  const needsTrustLayer = selected.some((r) => NEEDS_TRUST_LAYER.includes(r));
  const instantRoles = selected.filter((r) => !NEEDS_TRUST_LAYER.includes(r));
  const reviewRoles = selected.filter((r) => NEEDS_TRUST_LAYER.includes(r));

  const goToBasicInfo = () => selected.length > 0 && setStep("basic-info");

  // For roles needing the trust-layer step, this used to create the REAL
  // account immediately — before phone OTP or document review ever
  // happened. That left a permanent, real account behind for anyone who
  // abandoned the flow mid-verification (their email/phone now "taken"
  // forever, with nothing to show for it). Now it just validates and holds
  // everything in this component's own state; the account isn't created
  // until "Submit for review" on the trust-layer step, in ONE call that
  // carries phone/document proof alongside it. See TrustLayerVerification's
  // "pre-registration" mode and pre-register.routes.js.
  //
  // Roles that DON'T need the trust-layer step have nothing left to collect
  // after this step, so THIS remains the last step for them — register()
  // still fires immediately here, unchanged.
  const completeBasicInfo = async () => {
    if (selected.length === 0) return;
    // Phone verification is a required part of the next step for these
    // roles (see the "Submit for review" gate below) — without a phone
    // number, POST /auth/pre-register/send-otp has nothing to text and
    // always fails, which would strand the user on trust-layer with no way
    // to complete it. Caught here, before advancing to that step at all.
    if (needsTrustLayer && !phone) {
      setPhoneTouched(true);
      setError("A phone number is required for identity verification.");
      return;
    }
    if (phone && !isValidPhoneNumber(phone)) {
      setPhoneTouched(true);
      setError("That doesn't look like a valid number for the selected country.");
      return;
    }
    if (needsTrustLayer && accountType === "individual") {
      const problem = dateOfBirthError(dateOfBirth);
      if (problem) {
        setDateOfBirthTouched(true);
        setError(problem);
        return;
      }
    }
    if (needsTrustLayer && accountType === "company" && companyName.trim().length < 2) {
      setError("Enter the company name exactly as it appears on the CAC certificate.");
      return;
    }
    if (!passwordMeetsRules(password)) {
      setError("Your password doesn't meet the requirements listed under the password field.");
      return;
    }
    setError(null);

    if (needsTrustLayer) {
      setStep("trust-layer");
      return;
    }

    setSubmitting(true);
    try {
      await register({
        name,
        email,
        phone: phone || undefined,
        password,
        roles: selected,
      });
      router.push(returnTo || roleLandingHref(selected[0]));
    } catch (err) {
      setError(err instanceof Error ? err.message : "Something went wrong creating your account.");
    } finally {
      setSubmitting(false);
    }
  };

  // The one moment a real account gets created for roles that DO need the
  // trust-layer step — fired by TrustLayerVerification's "pre-registration"
  // mode once phone OTP and document upload have both actually completed,
  // carrying all of basic-info alongside that proof in the single call
  // POST /auth/register requires. Awaited by submitDocument itself (see
  // TrustLayerVerification), so a failure here surfaces through that
  // component's own documentError UI rather than needing a second one.
  const completeTrustLayer = async (result: {
    phoneVerificationToken: string;
    documentUrl: string;
    cacCertificateUrl?: string;
    proofOfAddressUrl?: string;
  }) => {
    await register({
      name,
      email,
      phone: phone || undefined,
      password,
      motherMaidenName,
      roles: selected,
      phoneVerificationToken: result.phoneVerificationToken,
      documentUrl: result.documentUrl,
      accountType,
      ...(accountType === "individual"
        ? { dateOfBirth }
        : {
            companyName: companyName.trim(),
            cacCertificateUrl: result.cacCertificateUrl,
            proofOfAddressUrl: result.proofOfAddressUrl,
          }),
    });
    setStep("pending");
  };

  const visibleSteps = needsTrustLayer ? STEP_ORDER : STEP_ORDER.slice(0, 2);
  const currentStepIndex = visibleSteps.findIndex((s) => s.key === step);

  return (
    <div className="grid grid-cols-1 lg:min-h-[640px] min-[1600px]:min-h-[max(640px,calc(100dvh-5rem))]! lg:grid-cols-[380px_1fr]">
      <div className="hidden bg-[var(--color-surface-inverted)] px-10 py-14 lg:block">
        <p className="u-label text-[var(--color-light-blue)]">Create your account</p>
        <h2 className="u-heading mt-3 text-2xl text-white">
          Rent, list or offer a service on one account.
        </h2>
        <ol className="mt-10 flex flex-col gap-6">
          {visibleSteps.map((s, i) => {
            const done = i < currentStepIndex || (step === "pending" && s.key !== "pending");
            const active = s.key === step;
            return (
              <li key={s.key} className="flex items-center gap-3">
                <span
                  className={cn(
                    "flex h-7 w-7 shrink-0 items-center justify-center rounded-full text-xs font-bold",
                    done
                      ? "bg-[var(--color-light-blue)] text-[var(--color-dark-blue)]"
                      : active
                      ? "border-2 border-[var(--color-light-blue)] text-[var(--color-light-blue)]"
                      : "border-2 border-white/25 text-white/50"
                  )}
                >
                  {done ? <IconCheck className="h-3.5 w-3.5" /> : i + 1}
                </span>
                <span className={cn("u-ui text-sm", active || done ? "font-bold text-white" : "text-white/50")}>
                  {s.label}
                </span>
              </li>
            );
          })}
        </ol>

        {selected.length > 0 && (
          <div className="mt-10 border-t border-[var(--color-border-inverted)] pt-6">
            <p className="u-label text-[var(--color-text-inverted-secondary)]">Registering as</p>
            <div className="mt-3 flex flex-wrap gap-2">
              <AnimatePresence initial={false}>
                {selected.map((r) => (
                  <motion.span
                    key={r}
                    layout
                    initial={{ opacity: 0, scale: 0.9 }}
                    animate={{ opacity: 1, scale: 1 }}
                    exit={{ opacity: 0, scale: 0.9 }}
                    transition={{ duration: 0.18, ease: [0.22, 1, 0.36, 1] }}
                    className="u-ui rounded-full bg-white/12 px-3 py-1.5 text-[13px] font-bold text-white"
                  >
                    {ROLE_LABELS[r]}
                  </motion.span>
                ))}
              </AnimatePresence>
            </div>
          </div>
        )}
      </div>

      <div className="mx-auto w-full max-w-lg px-4 py-10 sm:px-6 lg:px-12">
        {step === "role" && (
          <>
            <h1 className="u-heading text-2xl text-[var(--color-text-primary)]">Create your account</h1>
            {returnContext ? (
              <p className="mt-1 text-sm font-bold text-[var(--color-brand-primary-text)]">
                {returnContext.actionLabel}
              </p>
            ) : (
              <p className="mt-1 text-[var(--color-text-secondary)]">Choose your role</p>
            )}
            <p className="u-ui mt-3 text-sm text-[var(--color-text-secondary)]">
              With an account you can see full listing details, save homes and message landlords. To list a
              property, offer a service or run an ad, you verify first.
            </p>
            <p className="u-ui mt-3 text-sm text-[var(--color-text-secondary)]">
              Pick every role that applies. One account can be both a renter and a landlord, and you can add
              roles later.
            </p>

            <div className="mt-6 flex flex-col gap-3">
              {PRIMARY_ROLES.map((r) => (
                <RoleOption
                  key={r}
                  role={r}
                  emphasis="primary"
                  selected={selected.includes(r)}
                  onToggle={() => toggle(r)}
                />
              ))}
            </div>

            <div className="mt-6">
              <p className="u-label text-[var(--color-text-secondary)]">Also available</p>
              <div className="mt-2.5 flex flex-col gap-2.5">
                {SECONDARY_ROLES.map((r) => (
                  <RoleOption
                    key={r}
                    role={r}
                    emphasis="secondary"
                    selected={selected.includes(r)}
                    onToggle={() => toggle(r)}
                  />
                ))}
              </div>
            </div>

            <Button className="mt-6" disabled={selected.length === 0} onClick={goToBasicInfo}>
              Continue
              {selected.length > 1 ? ` with ${selected.length} roles` : ""}
            </Button>
            {selected.length === 0 && (
              <p className="u-ui mt-2 text-sm text-[var(--color-text-secondary)]">
                Choose at least one role to continue.
              </p>
            )}
          </>
        )}

        {step === "basic-info" && (
          <>
            <h1 className="u-heading text-2xl text-[var(--color-text-primary)]">Your details</h1>
            <p className="mt-1 text-[var(--color-text-secondary)]">
              This information is shared across every role on your account — you&apos;ll never re-enter it
              if you add another role later.
            </p>
            <div className="mt-6 flex flex-col gap-4">
              {needsTrustLayer && (
                <div role="radiogroup" aria-labelledby="reg-account-type-label">
                  <p id="reg-account-type-label" className="mb-1.5 text-sm font-bold text-[var(--color-text-primary)]">
                    Account type
                  </p>
                  <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
                    {(
                      [
                        { value: "individual", label: "An individual", blurb: "On your own behalf." },
                        { value: "company", label: "A company or business", blurb: "For a registered company." },
                      ] as const
                    ).map((o) => {
                      const on = accountType === o.value;
                      return (
                        <button
                          key={o.value}
                          type="button"
                          role="radio"
                          aria-checked={on}
                          onClick={() => setAccountType(o.value)}
                          className={cn(
                            "rounded-[var(--radius-card)] border p-3.5 text-left transition-[border-color,background-color,box-shadow] duration-[var(--motion-duration-short)]",
                            on
                              ? "border-[var(--color-brand-primary)] bg-[color-mix(in_srgb,var(--color-brand-primary)_8%,transparent)] shadow-[var(--elevation-xs)]"
                              : "border-[var(--color-border-hairline)] hover:border-[var(--color-brand-accent)]"
                          )}
                        >
                          <span className="block text-sm font-bold text-[var(--color-text-primary)]">{o.label}</span>
                          <span className="u-ui mt-0.5 block text-[13px] text-[var(--color-text-secondary)]">{o.blurb}</span>
                        </button>
                      );
                    })}
                  </div>
                </div>
              )}
              {needsTrustLayer && accountType === "company" && (
                <div>
                  <Label htmlFor="reg-company">Company name</Label>
                  <Input
                    id="reg-company"
                    type="text"
                    placeholder="Eze Homes Ltd"
                    value={companyName}
                    onChange={(e) => setCompanyName(e.target.value)}
                    hint="Exactly as it appears on your CAC registration certificate."
                  />
                </div>
              )}
              <div>
                <Label htmlFor="reg-name">
                  {needsTrustLayer && accountType === "company" ? "Your full name (company representative)" : "Full name"}
                </Label>
                <Input
                  id="reg-name"
                  type="text"
                  placeholder="Jane Doe"
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  hint={needsTrustLayer ? "As shown on your government-issued photo ID." : undefined}
                />
              </div>
              {needsTrustLayer && accountType === "individual" && (
                <div>
                  <Label htmlFor="reg-dob">Date of birth</Label>
                  <Input
                    id="reg-dob"
                    type="date"
                    autoComplete="bday"
                    max={latestAdultBirthDate()}
                    value={dateOfBirth}
                    onChange={(e) => setDateOfBirth(e.target.value)}
                    onBlur={() => setDateOfBirthTouched(true)}
                    error={dateOfBirthTouched && dateOfBirth ? dateOfBirthError(dateOfBirth) ?? undefined : undefined}
                    hint="As shown on your government-issued photo ID. You must be 18 or over."
                  />
                </div>
              )}
              <div onBlur={() => setPhoneTouched(true)}>
                <PhoneNumberField
                  id="phone"
                  label={`Phone number${needsTrustLayer ? "" : " (optional)"}`}
                  value={phone}
                  onChange={setPhone}
                  required={needsTrustLayer}
                  error={
                    phoneTouched && needsTrustLayer && !phone
                      ? "A phone number is required for identity verification."
                      : phone && !isValidPhoneNumber(phone)
                        ? "That doesn't look like a valid number for the selected country."
                        : undefined
                  }
                  hint={
                    !phone || isValidPhoneNumber(phone)
                      ? needsTrustLayer
                        ? "Required — we'll verify this on the next step."
                        : "Not required for your selected role(s)."
                      : undefined
                  }
                />
              </div>
              <div>
                <Label htmlFor="reg-email">Email</Label>
                <Input
                  id="reg-email"
                  type="email"
                  placeholder="you@example.com"
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                />
              </div>
              <div>
                <Label htmlFor="reg-password">Password</Label>
                <PasswordInput
                  id="reg-password"
                  autoComplete="new-password"
                  aria-describedby="reg-password-rules"
                  placeholder="Choose a password"
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                />
                <PasswordRequirements id="reg-password-rules" password={password} />
              </div>
              {needsTrustLayer && (
                <div>
                  <Label htmlFor="mmn">Mother&apos;s maiden name</Label>
                  <Input
                    id="mmn"
                    placeholder="Used for account recovery and fraud checks"
                    value={motherMaidenName}
                    onChange={(e) => setMotherMaidenName(e.target.value)}
                  />
                  <p className="u-ui mt-1 text-xs text-[var(--color-text-secondary)]">
                    Required because {reviewRoles.map((r) => ROLE_LABELS[r]).join(" and ")} accounts go
                    through identity verification.
                  </p>
                </div>
              )}
            </div>
            {error && <p className="mt-3 text-sm font-bold text-red-600">{error}</p>}
            <Button className="mt-6" loading={submitting} onClick={completeBasicInfo}>
              Continue
            </Button>
            <p className="u-ui mt-4 text-xs text-[var(--color-text-secondary)]">
              By continuing you agree to our{" "}
              <Link href="/terms" className="font-bold text-[var(--color-brand-primary)] hover:underline">
                Terms of Service
              </Link>{" "}
              and{" "}
              <Link href="/privacy" className="font-bold text-[var(--color-brand-primary)] hover:underline">
                Privacy Policy
              </Link>
              .
            </p>
          </>
        )}

        {step === "trust-layer" && (
          <TrustLayerVerification
            reviewRoles={reviewRoles}
            instantRoles={instantRoles}
            mode="pre-registration"
            accountType={accountType}
            phone={phone}
            onComplete={(result) => {
              // Always populated in "pre-registration" mode — the
              // `| undefined` in the shared prop type only covers
              // "authenticated" mode's zero-argument call.
              if (result) return completeTrustLayer(result);
            }}
          />
        )}

        {step === "pending" && (
          <>
            <h1 className="u-heading text-2xl text-[var(--color-text-primary)]">Almost there</h1>
            <div className="mt-6">
              <StatusBanner
                kind="pending"
                title={`Your ${reviewRoles.map((r) => ROLE_LABELS[r]).join(" and ")} documents are under review`}
                description={
                  instantRoles.length > 0
                    ? `Our team is checking them. Your ${instantRoles
                        .map((r) => ROLE_LABELS[r])
                        .join(" and ")} access is already active — nothing else on your account is restricted while this is pending.`
                    : "This usually takes our team a short while. Nothing else on your account is restricted while this is pending."
                }
              />
            </div>
            <Button
              className="mt-6"
              onClick={() => router.push(returnTo || roleLandingHref(instantRoles[0] ?? selected[0]))}
            >
              {returnTo ? "Continue where I left off" : "Go to my dashboard"}
            </Button>
          </>
        )}
      </div>
    </div>
  );
}

export default function RegisterPage() {
  return (
    <Suspense fallback={null}>
      <RegisterFlow />
    </Suspense>
  );
}