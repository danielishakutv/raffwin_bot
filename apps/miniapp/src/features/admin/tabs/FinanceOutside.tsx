/**
 * Two read-only additions to Finance (spec 4.3, 8.2.11):
 *  - the Paystack fees on in-app payments, beside profit and never taken
 *    from it (Paystack keeps them before settling, so they are a cost of
 *    collection the Books see, not a platform expense);
 *  - "Outside the platform": the Books totals for the same period. Sales
 *    settlements sit on their own line because Finance already counts that
 *    money as Cash received; no Books figure is added to anything here.
 */
import { BOOK_CATEGORY_LABELS, type BooksSummary, type PaymentsSummary } from '@raffwin/shared/admin-web'
import { PATHS } from '../api'
import { fmt, naira, useLoad } from '../hooks'
import { Card, Err, KeyValues, Loading } from '../ui'
import { koboNaira } from './books-money'

export function PaystackFeesLine({ from }: { from?: string }) {
  const { data, error } = useLoad<PaymentsSummary>(PATHS.paymentsSummary(from))
  if (error) return <Err message={`Paystack fees could not be loaded: ${error}`} />
  if (!data) return null
  return (
    <Card title="Paystack fees (in-app payments only)" subtitle="Shown beside profit, not taken from it: Paystack keeps them before paying out.">
      <KeyValues
        rows={[
          ['Fees', naira(data.paystackFeesNaira), 'strong'],
          ['Payments with a known fee', `${fmt(data.feesKnownFor)} of ${fmt(data.paidCount)}`],
          ['Paid in the app', naira(data.paidNaira)],
          ...(data.flaggedNaira > 0 ? ([['Flagged, not credited yet', naira(data.flaggedNaira)]] as [string, string][]) : []),
        ]}
      />
    </Card>
  )
}

export function OutsidePlatform({ from }: { from?: string }) {
  const { data, error } = useLoad<BooksSummary>(PATHS.booksSummary(from))
  return (
    <Card title="Outside the platform" subtitle="From the Books: money in bank accounts, cash and wallets. Nothing here is added to the figures above.">
      <Err message={error} />
      {!data ? (
        !error && <Loading rows={2} />
      ) : (
        <>
          <KeyValues
            rows={[
              ['Money in', koboNaira(data.inKobo)],
              ['of which sales settlements (already counted in Cash received)', koboNaira(data.salesSettlementKobo)],
              ['Money out', `- ${koboNaira(data.outKobo)}`],
              ['Net', koboNaira(data.netKobo), 'total'],
              ['Moved between accounts', koboNaira(data.transfersKobo)],
            ]}
          />
          {data.byCategory.length > 0 && (
            <ul className="mt-3 grid gap-0.5 text-[12px] text-neutral-700">
              {data.byCategory.map((c) => (
                <li key={c.category} className="flex justify-between gap-2">
                  <span>{BOOK_CATEGORY_LABELS[c.category] ?? c.category}</span>
                  <span className="tabular-nums">
                    {c.inKobo ? `+${koboNaira(c.inKobo)}` : ''} {c.outKobo ? `-${koboNaira(c.outKobo)}` : ''}
                  </span>
                </li>
              ))}
            </ul>
          )}
        </>
      )}
    </Card>
  )
}

