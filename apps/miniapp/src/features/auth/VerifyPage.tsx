import { useState } from 'react'
import { Link, Navigate, useLocation, useNavigate } from 'react-router-dom'
import type { Challenge } from '@raffwin/shared'
import { verifySignup } from '@/api/auth'
import { toast } from '@/components/ui/toastStore'
import { clearReferralCode } from '@/services/referral'
import { useAppStore } from '@/store/useAppStore'
import { CodeStep } from './CodeStep'
import { useFinishSignIn } from './form'
import { clearSignupDraft, type VerifyState } from './signupDraft'
import { AuthFrame } from './ui'

/**
 * /verify: the code that finishes a sign-up (docs/WEB-APP-SPEC.md 1.4). The
 * same code may instead attach a password to an account that already existed
 * on Telegram with this phone number (claimed: true): the player is told their
 * Raffs came with them.
 */
export function VerifyPage() {
  const location = useLocation()
  const navigate = useNavigate()
  const finish = useFinishSignIn()
  const handed = location.state as VerifyState | null
  const [challenge, setChallenge] = useState<Challenge | null>(handed?.challenge ?? null)
  // Opened again (Back) after the account was made: nothing left to verify here
  const [signedInAtOpen] = useState(() => useAppStore.getState().auth === 'signed_in')

  if (signedInAtOpen) return <Navigate to="/" replace />

  if (!challenge) {
    return (
      <AuthFrame
        title="Enter your code"
        intro="This page has no code request attached, usually because it was opened from a bookmark or another tab."
      >
        <div className="flex flex-col gap-3">
          <Link to="/signup" className="tap flex h-12 items-center justify-center rounded-field bg-brand font-display font-bold text-white shadow-glow">
            Start sign-up again
          </Link>
          <Link to="/signin" className="tap flex h-12 items-center justify-center rounded-field surface-2 font-display font-bold text-cloud">
            Sign in
          </Link>
        </div>
      </AuthFrame>
    )
  }

  const keep = (next: Challenge) => {
    setChallenge(next)
    // The history entry carries the newest challenge, so a reload keeps working
    navigate('.', { replace: true, state: { next: handed?.next ?? null, challenge: next } satisfies VerifyState })
  }

  return (
    <AuthFrame
      title="Enter your code"
      intro={challenge.channel === 'sms' ? 'Check your text messages.' : 'Check your email.'}
      footer={
        <p>
          Message says you already have an account?{' '}
          <Link to="/signin" className="font-semibold text-cloud underline underline-offset-4">
            Sign in
          </Link>{' '}
          or{' '}
          <Link to="/reset" className="font-semibold text-cloud underline underline-offset-4">
            reset your password
          </Link>
          .
        </p>
      }
    >
      <CodeStep
        challenge={challenge}
        onChallenge={keep}
        submitLabel="Create my account"
        onChangeDestination={() => navigate('/signup')}
        onSubmit={async (code) => {
          const result = await verifySignup({ challengeId: challenge.challengeId, code })
          clearSignupDraft()
          clearReferralCode()
          if (result.claimed) toast.success('Welcome back. Your Raffs and history came with you.')
          await finish(handed?.next)
        }}
      />
    </AuthFrame>
  )
}
