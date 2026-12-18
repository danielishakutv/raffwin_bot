import { Send } from 'lucide-react'
import { useState } from 'react'
import { Link } from 'react-router-dom'
import { BouncyButton } from '@/components/ui/BouncyButton'
import { useAppStore } from '@/store/useAppStore'
import { useBusy } from './form'
import { readProblem } from './problems'
import { AuthFrame, FormNotice } from './ui'

/**
 * "Continue as <name>?" (docs/WEB-APP-SPEC.md 1.5.3, carry-forward 7): the
 * page was opened inside Telegram and this browser has no session of its own.
 * Telegram's launch data is never used without this answer, because a link
 * carrying someone else's launch data can be made and sent to anyone; the
 * name shown comes from that signed data, so it is the account the player
 * would land in. Covers the whole page until answered. When the server says
 * no (no account for this Telegram user, or the account already has a
 * password), the reason stays here with the way forward.
 */
export function TelegramOfferScreen() {
  const offer = useAppStore((s) => s.telegramOffer)
  const accept = useAppStore((s) => s.acceptTelegramSignIn)
  const decline = useAppStore((s) => s.declineTelegramSignIn)
  const [problem, setProblem] = useState<string | null>(null)
  const { busy, run } = useBusy()
  if (!offer) return null

  const who = offer.name ?? 'your Telegram account'

  const cont = () =>
    run(async () => {
      setProblem(null)
      try {
        await accept()
      } catch (e) {
        setProblem(readProblem(e).message ?? 'Could not sign you in. Please try again.')
      }
    })

  return (
    <div className="fixed inset-0 z-50 overflow-y-auto bg-ink" role="dialog" aria-modal="true" aria-label="Sign in from Telegram">
      {offer.refused ? (
        <AuthFrame title="Your Raffle Win account" intro={<span>You opened Raffle Win from Telegram as {who}.</span>}>
          <div className="flex flex-col gap-4">
            <FormNotice tone="info">{offer.refused}</FormNotice>
            <Link
              to="/signin"
              onClick={decline}
              className="tap flex h-12 items-center justify-center rounded-field bg-brand font-display font-bold text-white shadow-glow"
            >
              Sign in
            </Link>
            <Link
              to="/signup"
              onClick={decline}
              className="tap flex h-12 items-center justify-center rounded-field surface-2 font-display font-bold text-cloud"
            >
              Create my account
            </Link>
            <BouncyButton variant="ghost" size="md" block onClick={decline}>
              Close
            </BouncyButton>
          </div>
        </AuthFrame>
      ) : (
        <AuthFrame
          title={offer.name ? `Continue as ${offer.name}?` : 'Continue with Telegram?'}
          intro={
            <span>
              You opened Raffle Win from Telegram. Continue to sign in to the Raffle Win account of {who}. If that is not you, choose Not me.
            </span>
          }
        >
          <div className="flex flex-col gap-4">
            {problem && <FormNotice>{problem}</FormNotice>}
            <BouncyButton size="lg" block loading={busy} icon={<Send size={18} aria-hidden />} onClick={() => void cont()}>
              {offer.name ? `Continue as ${offer.name}` : 'Continue'}
            </BouncyButton>
            <BouncyButton variant="secondary" size="lg" block disabled={busy} onClick={decline}>
              Not me
            </BouncyButton>
          </div>
        </AuthFrame>
      )}
    </div>
  )
}
