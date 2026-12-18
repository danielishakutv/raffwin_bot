import { useParams } from 'react-router-dom'
import { ScreenPlaceholder } from '@/components/ui/ScreenPlaceholder'

/**
 * PLACEHOLDER (package W1b fills it in; see apps/miniapp/ROUTES.md).
 * /raffles and /raffles/:id for a signed-out visitor: the read-only raffle
 * cards from api.getPublicRaffles / api.getPublicRaffle, with "Create account
 * to enter". Signed-in players get features/raffles/RafflesPage instead.
 */
export function PublicRafflesPage() {
  const { id } = useParams()
  return <ScreenPlaceholder title={id ? 'Raffle' : 'Open raffles'} />
}
