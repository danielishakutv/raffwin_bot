# Raffle Win web app: routes and the files behind them

Written by package W1a (the web shell). The contract is `docs/WEB-APP-SPEC.md`
(sections 5.1, 5.2 and 8.5); this file says which file each route renders, who
fills it in, and what the shell already gives you.

Every route of spec 5.1 is registered in `src/app/router.tsx`. Screens marked
PLACEHOLDER exist with the exact file and export name below and render
`ScreenPlaceholder`; replace the body, keep the file path and the export name
(the router imports them by name). Do not edit `router.tsx`; if a route must
change, ask W1.

## Route table

| Path | File | Export | Owner | Guard | Loaded |
|---|---|---|---|---|---|
| `/` | `src/app/router.tsx` (Home) | | W1a | splash while boot decides; signed out: LandingPage; signed in: `/set-password`, `/onboarding` or `/home` | first paint |
| `/` (signed out) | `src/features/landing/LandingPage.tsx` | `LandingPage` | W1b | none | first paint |
| `/signin` | `src/features/auth/SignInPage.tsx` | `SignInPage` | W1b | signed in: goes to `?next=` or `/` | first paint |
| `/signup` | `src/features/auth/SignUpPage.tsx` | `SignUpPage` | W1b | signed in: goes to `?next=` or `/` | first paint |
| `/verify` | `src/features/auth/VerifyPage.tsx` | `VerifyPage` | W1b | none | lazy |
| `/reset` | `src/features/auth/ResetPage.tsx` | `ResetPage` | W1b | none | lazy |
| `/claim` | `src/features/auth/ClaimPage.tsx` | `ClaimPage` | W1b | none | lazy |
| `/set-password` | `src/features/auth/SetPasswordPage.tsx` | `SetPasswordPage` | W1b | signed in | lazy |
| `/r/:code` | `src/app/router.tsx` (ReferralLink) | | W1a | stores the code (30 days), then `/signup`; signed in: `/` | |
| `/raffles`, `/raffles/:id` (signed out) | `src/features/landing/PublicRafflesPage.tsx` | `PublicRafflesPage` | W1b | none (public, read-only) | lazy |
| `/onboarding` | `src/features/onboarding/OnboardingPage.tsx` | `OnboardingPage` | W1b | signed in | lazy |
| `/home` | `src/features/dashboard/DashboardPage.tsx` | `DashboardPage` | W2 | signed in, password set, onboarded | lazy, in AppShell |
| `/raffles`, `/raffles/:id` (signed in) | `src/features/raffles/RafflesPage.tsx` | `RafflesPage` | W2 | same | lazy, in AppShell |
| `/wallet` | `src/features/wallet/WalletPage.tsx` | `WalletPage` | W2 | same | lazy, in AppShell |
| `/wallet/topup` | `src/features/wallet/TopupPage.tsx` | `TopupPage` | W2 (PLACEHOLDER) | same | lazy, in AppShell |
| `/wallet/topup/done` | `src/features/wallet/TopupDonePage.tsx` | `TopupDonePage` | W2 (PLACEHOLDER) | same (Paystack returns here with `?reference=`) | lazy, in AppShell |
| `/inbox` | `src/features/inbox/InboxPage.tsx` | `InboxPage` | W2 (PLACEHOLDER) | same | lazy, in AppShell |
| `/profile` | `src/features/profile/ProfilePage.tsx` | `ProfilePage` | W2 | same | lazy, in AppShell |
| `/profile/security` | `src/features/profile/SecurityPage.tsx` | `SecurityPage` | W2 (PLACEHOLDER) | same | lazy, in AppShell |
| `/profile/history` | `src/features/profile/HistoryPage.tsx` | `HistoryPage` | W2 | same | lazy, in AppShell |
| `/profile/entries` | `src/features/profile/EntriesPage.tsx` | `EntriesPage` | W2 | same | lazy, in AppShell |
| `/profile/wins` | `src/features/profile/WinsPage.tsx` | `WinsPage` | W2 | same | lazy, in AppShell |
| `/referrals` | `src/features/referrals/ReferralsPage.tsx` | `ReferralsPage` | W2 | same | lazy, in AppShell |
| `/kyc` | `src/features/kyc/KycPage.tsx` | `KycPage` | W2 | same | lazy, in AppShell |
| `/admin/*` | `src/features/admin/BrowserAdmin.tsx` | `BrowserAdmin` | W3 | its own sign-in | its own page load, lazy |
| anything else | | | | goes to `/` | |

`/set-password` is not in spec 5.1: it is where an account that came from
Telegram without a password lands (spec 1.5.3, `Profile.hasPassword === false`;
the guards send it there before any other signed-in screen).

Signed-out visitors who open a signed-in route go to `/signin?next=<path>`.
After a sign-out the player pressed, they go to `/` instead.

## Sign-in pieces other screens may use (W1b)

- **Add or change a phone or email**: `src/features/phone/PhoneShare.tsx`
  exports `PhoneSheet` (props `open`, `onClose`, `onSaved(profile)`,
  `reason`, `continueLabel`; same as before) and `ContactSheet` (the same plus
  `kind: 'phone' | 'email'`, for Profile > Security). Inside is
  `ContactFlow` (`src/features/phone/ContactFlow.tsx`): the number or address
  plus the current password (`/account/contact/start`), then the code
  (`/account/contact/verify`), then `store.setProfile`. While phone codes
  are off (`GET /v1/public/config` `signup.phone` false) `PhoneSheet` offers
  the email instead, which satisfies PHONE_REQUIRED then (spec 8.1.14). On
  PHONE_REQUIRED open `PhoneSheet` in place and retry from `onSaved`.
- **The code screen**: `CodeStep` (`src/features/auth/CodeStep.tsx`) takes a
  `Challenge` and an `onSubmit(code)`; six boxes, paste, submits by itself,
  resend countdown, expiry, and the test-build `devCode` banner.
- **Form helpers**: `src/features/auth/ui.tsx` (`AuthFrame`, `FormNotice`,
  `PasswordField` with show/hide and strength, `ContactInput`,
  `ContactKindPicker`), `form.ts` (`useBusy` against double presses,
  `usePublicConfig`, `useFinishSignIn`) and `problems.ts` (`readProblem`:
  field errors under fields, the rest in one sentence).
- **Photos without zod**: `imageSrc` now lives in `src/services/mediaUrl.ts`
  (re-exported from `services/media.ts`), so `PrizeVisual` no longer pulls
  zod in; the landing page shows raffle photos in the first paint.
- **Dev proxy**: `RAFFWIN_DEV_API=http://127.0.0.1:<port> pnpm dev` points the
  `/api` proxy at an API on another port when 3100 is taken.

## Rules for the screens

- **First paint.** `LandingPage`, `SignInPage`, `SignUpPage` and `SplashPage`
  are in the first download. They must not import `framer-motion` (directly or
  through `components/motion.ts`, `Sheet`, `TabBar`, `AnimatedNumber`,
  `ProgressBar`, `TiltCard`, `PrizeGallery`), the live draw show, or
  `services/soundEngine.ts`. `BouncyButton`, `Field`/`Input`, `Toast`,
  `PageHeader`, `Logo`, `Spinner` and `sound.play()` are safe (CSS motion, and
  `services/sound.ts` loads the engine on demand). Check with
  `pnpm --filter @raffwin/miniapp build && pnpm --filter @raffwin/miniapp size`:
  it fails over 150 KB gzip of first-paint JavaScript, or when that JavaScript
  carries framer-motion, the sound engine or the draw show. At the time of
  writing the first paint is about 100 KB gzip.
- **API.** Call the functions exported by `@/api` (or a store action built on
  them); never `fetch` player data yourself. Every route of the shared contract
  has one:
  - sign-in (`api/auth.ts`): `startSignup`, `verifySignup`, `resendCode`,
    `signIn`, `startReset`, `verifyReset`, `checkClaim`, `completeClaim`,
    `signInWithTelegram`. The ones that open a session adopt it themselves; the
    screen then awaits `useAppStore.getState().afterSignIn()` and navigates
    (to `safeNext(params.get('next'))` from `src/app/navigation.ts`, or `/`).
  - account (`api/account.ts`): `startContactChange`, `verifyContactChange`
    (then `store.setProfile(profile)`), `changePassword`, `setFirstPassword`,
    `listSessions`, `revokeSession`.
  - public (`api/public.ts`): `getPublicConfig`, `getPublicRaffles`,
    `getPublicRaffle`.
  - top-up (`api/topup.ts`): `getTopupOptions`, `startTopup`, `getTopupStatus`.
  - inbox (`api/inbox.ts`): `getInbox`, `markInboxRead` (then
    `store.setUnreadInbox(result.unread)`).
  Request and response types come from `@raffwin/shared/web-auth`, `/topup`
  and `/messaging`; import them with `import type` on first-paint screens so
  zod stays out of the bundle. Constants and zod-free helpers (`isChallenge`,
  `validatePassword`, `parseIdentifier`, `topupQuote`, `CODE_*`) come from the
  package root `@raffwin/shared`.
- **Store.** `useAppStore`: `auth` (`'unknown' | 'signed_in' | 'signed_out'`),
  `signOutReason`, `authNotice` + `clearAuthNotice()` (a sentence from a
  refused Telegram sign-in, for the sign-in or sign-up screen to show once),
  `afterSignIn()`, `signOut()`, `setProfile()`, `refreshProfile()`,
  `unreadInbox` + `setUnreadInbox()`, and everything that was there before.
  `updateProfile` takes `fullName` and `username` only.
- **One-time links.** `takeLinkToken()` from `src/services/launch.ts` gives the
  `#t=` token of a claim link (or the admin's reset link) once; it was already
  removed from the address before the first render.
- **Referrals.** `readReferralCode()` / `clearReferralCode()` from
  `src/services/referral.ts` (the sign-up sends it as `ref`).
- **Device.** `src/services/platform.ts`: `haptic`, `share` (share sheet, else
  copy; tells you which), `openExternal`, `copy`, `isStandalone`.
- **Install card.** `src/components/pwa/InstallCard.tsx` (`InstallCard`) is for
  the Profile screen; it hides itself when the app is installed or the browser
  cannot install.
- **Connection problems** show in the app-wide offline banner; screens do not
  need their own "you are offline" line.

## Retiring shims (convert, then stop using)

These exist only so the screens that were written for Telegram still compile.
New code must not use them.

- `src/services/telegram.ts`: `getWebApp()` is always null,
  `isInsideTelegram()` false, `requestContact()` always `'unsupported'`,
  `openExternal` forwards to `platform.ts`. Users today: `features/admin/*`
  (W3), `features/kyc/KycPage.tsx`, `features/profile/ProfilePage.tsx`,
  `features/referrals/ReferralsPage.tsx`, `features/community/WhatsAppChannel.tsx`
  (W2). KYC should use `PhoneSheet` instead of `requestContact`.
- `usingRealApi` from `@/api` (always true): `KycPage`, `ProfilePage`,
  `DrawReveal` (W2).
- `useBackButton` (a no-op): `KycPage`, `EntriesPage`, `HistoryPage`,
  `WinsPage`, `RafflesPage`, `ReferralsPage` (W2).
- Store and API demo actions that now refuse with NOT_READY: `resetDemo`,
  `setDemoFeature`, `submitVerification`, `setVerificationStatus`,
  `drawRaffle`. `expireRateNow` only fetches the rate again. `startAdminSignIn` still
  calls its old route (the bot admin sign-in) and has no place in the web
  app. The store's `savePhone` is gone (W1b): phones are added with
  `PhoneSheet`. Profile's
  DemoControls (`features/profile/sections.tsx`) and AdminEntry use them (W2).
- `botLink` from `src/services/env.ts` is gone (its last user, the Telegram
  phone share, retired as `features/phone/usePhoneShare.ts.retired`).
