import { AnimatePresence, motion } from 'framer-motion'
import { Check, Coins, Ticket, Trophy } from 'lucide-react'
import { useRef, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { errorMessage } from '@/api/errors'
import { staggerContainer, popIn } from '@/components/motion'
import { BouncyButton } from '@/components/ui/BouncyButton'
import { Chip } from '@/components/ui/Chip'
import { cn } from '@/components/ui/cn'
import { LogoMark } from '@/components/ui/Logo'
import { RaffsCoin } from '@/components/ui/RaffsCoin'
import { toast } from '@/components/ui/toastStore'
import { usePublicConfig } from '@/features/auth/form'
import { ContactFlow } from '@/features/phone/ContactFlow'
import { env } from '@/services/env'
import { haptics } from '@/services/haptics'
import { sound } from '@/services/sound'
import { useAppStore } from '@/store/useAppStore'
import { RULES_SECTIONS } from './rules'

const slideVariants = {
  enter: (dir: number) => ({ x: dir > 0 ? 80 : -80, opacity: 0 }),
  center: { x: 0, opacity: 1, transition: { type: 'spring' as const, stiffness: 320, damping: 30 } },
  exit: (dir: number) => ({ x: dir > 0 ? -80 : 80, opacity: 0, transition: { duration: 0.18 } }),
}

/**
 * One-time welcome after sign-up: hero, how it works, rules with an agree
 * gate, then (for an account made with an email) the phone number, typed and
 * checked with a code. The phone comes last, once the player knows what
 * Raffle Win is and why a number matters; it can be left for later, and
 * entering a raffle asks for it then. Swipe or tap.
 */
export function OnboardingPage() {
  const navigate = useNavigate()
  const profile = useAppStore((s) => s.profile)
  const completeOnboarding = useAppStore((s) => s.completeOnboarding)
  const [step, setStep] = useState(0)
  const [agreed, setAgreed] = useState(false)
  const [saving, setSaving] = useState(false)
  // Decided once: saving the number mid-flow must not make the step vanish under the player
  const [needsPhone] = useState(() => !profile?.phoneVerified)
  // While phone codes cannot be sent, an email account is not asked (its email does the job, spec 8.1.14)
  const config = usePublicConfig()
  const [phoneSaved, setPhoneSaved] = useState(false)
  const dir = useRef(1)
  const rulesStep = 2
  const phoneStep = 3
  const askPhone = needsPhone && (config?.signup.phone !== false || step === phoneStep)
  const last = askPhone ? phoneStep : rulesStep

  const go = (delta: number) => {
    // Nothing past the rules until agree() has saved the agreement (read fresh: agree() calls go right after)
    const ceiling = useAppStore.getState().onboardingComplete ? last : rulesStep
    const next = Math.max(0, Math.min(ceiling, step + delta))
    if (next === step) return
    dir.current = delta
    sound.play('whoosh')
    haptics.select()
    setStep(next)
  }

  /** Agreeing to the rules finishes onboarding; the phone step after it can be left for later. */
  const agree = async () => {
    if (!agreed) return
    setSaving(true)
    try {
      await completeOnboarding()
      sound.play('chime')
      haptics.notify('success')
      if (askPhone) go(1)
      else navigate('/home', { replace: true })
    } catch (error) {
      toast.error(errorMessage(error))
    } finally {
      setSaving(false)
    }
  }

  const home = () => navigate('/home', { replace: true })

  return (
    <div className="relative mx-auto flex min-h-dvh w-full max-w-[520px] flex-col px-5 safe-top">
      <div className="flex items-center justify-between pt-5">
        <div className="flex items-center gap-2">
          {Array.from({ length: last + 1 }, (_, i) => i).map((i) => (
            <motion.span
              key={i}
              animate={{ width: i === step ? 28 : 8, opacity: i <= step ? 1 : 0.4 }}
              transition={{ type: 'spring', stiffness: 400, damping: 28 }}
              className={cn('h-2 rounded-pill', i === step ? 'bg-brand' : 'bg-white')}
            />
          ))}
        </div>
        <span className="text-[13px] font-semibold text-mist">
          Step {step + 1} of {last + 1}
        </span>
      </div>

      <div className="relative flex flex-1 flex-col overflow-hidden">
        <AnimatePresence custom={dir.current} mode="wait" initial={false}>
          <motion.div
            key={step}
            custom={dir.current}
            variants={slideVariants}
            initial="enter"
            animate="center"
            exit="exit"
            drag={step === phoneStep ? false : 'x'}
            dragConstraints={{ left: 0, right: 0 }}
            dragElastic={0.25}
            onDragEnd={(_, info) => {
              if (info.offset.x < -70 || info.velocity.x < -500) go(1)
              else if (info.offset.x > 70 || info.velocity.x > 500) go(-1)
            }}
            className="flex flex-1 flex-col pt-6"
          >
            {step === 0 && <WelcomeSlide name={profile?.fullName.split(' ')[0] ?? 'there'} />}
            {step === 1 && <HowItWorksSlide />}
            {step === rulesStep && <RulesSlide agreed={agreed} onAgree={setAgreed} />}
            {step === phoneStep && <PhoneSlide onSaved={() => setPhoneSaved(true)} onDone={home} />}
          </motion.div>
        </AnimatePresence>
      </div>

      <div className="flex flex-col gap-2 pb-6 pt-4 safe-bottom">
        <div className="flex items-center gap-3">
          {step > 0 && step !== phoneStep && (
            <BouncyButton variant="secondary" size="lg" sfx="click" onClick={() => go(-1)}>
              Back
            </BouncyButton>
          )}
          {step < rulesStep ? (
            <BouncyButton size="lg" block onClick={() => go(1)}>
              {step === 0 ? 'Show me how it works' : 'Read the rules'}
            </BouncyButton>
          ) : step === rulesStep ? (
            <BouncyButton size="lg" block pulse={agreed} disabled={!agreed} loading={saving} onClick={() => void agree()}>
              Agree and continue
            </BouncyButton>
          ) : null}
        </div>
        {step === phoneStep && !phoneSaved && <LaterLink onLater={home} />}
      </div>
    </div>
  )
}

/**
 * "Later" is allowed but asks twice: the first tap says plainly what skipping
 * means (no way to reach a winner; entering a raffle asks again).
 */
function LaterLink({ onLater }: { onLater: () => void }) {
  const [asked, setAsked] = useState(false)
  if (!asked) {
    return (
      <button type="button" onClick={() => setAsked(true)} className="tap self-center px-3 text-[13px] font-semibold text-haze">
        Later
      </button>
    )
  }
  return (
    <motion.div initial={{ opacity: 0, y: 6 }} animate={{ opacity: 1, y: 0 }} className="flex flex-col items-center gap-1 text-center">
      <p className="max-w-[36ch] text-[12px] text-mist">
        Without a number we cannot reach you if you win, and entering a raffle will ask for it first.
      </p>
      <button type="button" onClick={onLater} className="tap px-3 text-[13px] font-semibold text-haze underline underline-offset-4">
        Skip for now
      </button>
    </motion.div>
  )
}

/* ----------------------------------------------------------------------------
 * Slides
 * -------------------------------------------------------------------------- */

function WelcomeSlide({ name }: { name: string }) {
  return (
    <div className="flex flex-1 flex-col">
      <div className="relative mx-auto mt-4 h-64 w-64">
        {/* Hero built from shapes: stacked tickets + bouncing coins */}
        <motion.div
          initial={{ rotate: -14, y: 30, opacity: 0 }}
          animate={{ rotate: -10, y: 0, opacity: 1 }}
          transition={{ type: 'spring', stiffness: 200, damping: 18, delay: 0.1 }}
          className="absolute left-6 top-14 h-32 w-52 rounded-2xl bg-sky opacity-80 shadow-float"
        />
        <motion.div
          initial={{ rotate: 8, y: 30, opacity: 0 }}
          animate={{ rotate: 5, y: 0, opacity: 1 }}
          transition={{ type: 'spring', stiffness: 200, damping: 18, delay: 0.2 }}
          className="absolute left-8 top-20 h-32 w-52 rounded-2xl bg-brand shadow-float"
        >
          <div className="absolute inset-x-5 top-[62%] perforation opacity-70" />
          <span className="absolute -left-3 top-[62%] h-6 w-6 -translate-y-1/2 rounded-full bg-ink" />
          <span className="absolute -right-3 top-[62%] h-6 w-6 -translate-y-1/2 rounded-full bg-ink" />
          <div className="absolute left-5 top-5 font-display text-lg font-extrabold text-white">Raffle Win</div>
          <div className="absolute left-5 top-11 text-[11px] font-semibold text-white/70">Entry ticket</div>
          <div className="absolute bottom-3 left-5 nums text-[11px] font-bold text-white/80">No. 000412</div>
        </motion.div>
        {[
          { x: 196, y: 26, d: 0.4, s: 34 },
          { x: 10, y: 180, d: 0.55, s: 28 },
          { x: 178, y: 170, d: 0.7, s: 24 },
        ].map((c, i) => (
          <motion.div
            key={i}
            initial={{ scale: 0, y: -20 }}
            animate={{ scale: 1, y: [0, -10, 0] }}
            transition={{
              scale: { type: 'spring', stiffness: 400, damping: 14, delay: c.d },
              y: { duration: 2.4 + i * 0.4, repeat: Infinity, ease: 'easeInOut', delay: c.d },
            }}
            className="absolute"
            style={{ left: c.x, top: c.y }}
          >
            <RaffsCoin size={c.s} />
          </motion.div>
        ))}
        <motion.div
          initial={{ scale: 0, rotate: -20 }}
          animate={{ scale: 1, rotate: 0 }}
          transition={{ type: 'spring', stiffness: 300, damping: 14, delay: 0.85 }}
          className="absolute right-2 top-[118px]"
        >
          <LogoMark size={56} className="drop-shadow-[0_14px_30px_rgba(242,53,141,0.5)]" />
        </motion.div>
      </div>
      <h1 className="mt-6 text-[32px] font-bold leading-tight">
        Welcome to Raffle Win, <span className="text-brand">{name}</span>
      </h1>
      <p className="mt-3 max-w-[34ch] text-[15px] leading-6 text-mist">
        Enter the raffles you like with Raffs, and watch the draw happen live. Every raffle shows its prizes up
        front.
      </p>
    </div>
  )
}

const steps = [
  {
    icon: Coins,
    tone: 'bg-sunny text-ink',
    title: 'Raffs are your entries',
    body: 'Raffs are the in-app currency. Add them in your wallet, redeem a voucher code, win them as prizes, or earn them by inviting friends.',
  },
  {
    icon: Ticket,
    tone: 'bg-brand text-white',
    title: 'Enter the raffles you like',
    body: 'Each raffle shows the prize, its market value, the entry price and a live countdown to the draw.',
  },
  {
    icon: Trophy,
    tone: 'bg-lagoon text-ink',
    title: 'One draw, every prize won',
    body: 'Each raffle lists its prizes. With several, 1st place takes the main prize and the next places win the others, in order.',
  },
]

function HowItWorksSlide() {
  return (
    <div className="flex flex-1 flex-col">
      <h1 className="text-[30px] font-bold leading-tight">How it works</h1>
      <p className="mt-2 text-[15px] text-mist">Three steps, start to finish.</p>
      <motion.ol variants={staggerContainer} initial="hidden" animate="show" className="mt-6 flex flex-col gap-3">
        {steps.map((s, i) => (
          <motion.li key={s.title} variants={popIn} className="surface flex items-start gap-4 rounded-card p-4">
            <span className={cn('flex h-12 w-12 shrink-0 items-center justify-center rounded-2xl', s.tone)}>
              <s.icon size={22} />
            </span>
            <div>
              <div className="flex items-center gap-2">
                <span className="nums text-[12px] font-bold text-haze">{i + 1}</span>
                <h3 className="text-[16px] font-bold">{s.title}</h3>
              </div>
              <p className="mt-1 text-[13px] leading-5 text-mist">{s.body}</p>
            </div>
          </motion.li>
        ))}
      </motion.ol>
    </div>
  )
}

/** The add-a-phone flow inline: number and password, then the code; "Start playing" once it is saved */
function PhoneSlide({ onSaved, onDone }: { onSaved: () => void; onDone: () => void }) {
  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-y-auto overscroll-contain pb-2">
      <h1 className="text-[30px] font-bold leading-tight">Add your phone number</h1>
      <p className="mt-2 text-[15px] text-mist">So we can reach you the day you win.</p>
      <div className="mt-5">
        <ContactFlow kind="phone" allowSwitch={false} onSaved={onSaved} savedLabel="Start playing" onSavedClick={onDone} />
      </div>
    </div>
  )
}

function RulesSlide({ agreed, onAgree }: { agreed: boolean; onAgree: (next: boolean) => void }) {
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex items-center justify-between gap-3">
        <h1 className="text-[30px] font-bold leading-tight">Rules and regulations</h1>
      </div>
      {/* The rules text still waits for the owner's sign-off (rules.ts). Test builds say so; players on the
          live build are not asked to agree to terms that call themselves a demo. */}
      {!env.isProduction && (
        <Chip tone="sun" className="mt-3 self-start">
          Demo terms. Final terms to be provided.
        </Chip>
      )}
      <div className="surface mt-4 min-h-0 flex-1 overflow-y-auto overscroll-contain rounded-card p-4" style={{ maxHeight: '46dvh' }}>
        {RULES_SECTIONS.map((section) => (
          <section key={section.title} className="mb-4 last:mb-0">
            <h3 className="text-[15px] font-bold">{section.title}</h3>
            <ul className="mt-1.5 flex list-disc flex-col gap-1 pl-5 text-[13px] leading-5 text-mist">
              {section.items.map((item) => (
                <li key={item}>{item}</li>
              ))}
            </ul>
          </section>
        ))}
      </div>
      <button
        type="button"
        role="checkbox"
        aria-checked={agreed}
        onClick={() => {
          sound.play(agreed ? 'click' : 'pop')
          haptics.select()
          onAgree(!agreed)
        }}
        className="tap mt-4 flex items-center gap-3 rounded-2xl p-2 text-left"
      >
        <motion.span
          animate={agreed ? { scale: [1, 1.25, 1] } : { scale: 1 }}
          transition={{ duration: 0.3 }}
          className={cn(
            'flex h-7 w-7 shrink-0 items-center justify-center rounded-lg border-2 transition-colors',
            agreed ? 'border-mint bg-mint text-ink' : 'border-white/30 bg-transparent',
          )}
        >
          {agreed && <Check size={18} strokeWidth={3} />}
        </motion.span>
        <span className="text-[14px] font-semibold">I have read and agree to the Rules and Regulations</span>
      </button>
    </div>
  )
}
