import { Ban, Eye } from 'lucide-react'
import type { AdminTag } from '@raffwin/shared/admin-types'
import { cn } from '@/components/ui/cn'
import { TAG_CLASS } from './tagColors'

/** A tag as a small coloured label; blocking and public tags carry an icon */
export function TagChip({ tag, className, muted }: { tag: Pick<AdminTag, 'name' | 'color' | 'blocksEntries' | 'public' | 'archivedAt'>; className?: string; muted?: boolean }) {
  return (
    <span
      className={cn(
        'inline-flex max-w-full items-center gap-1 rounded-full px-2 py-0.5 text-[11.5px] font-semibold ring-1 ring-inset',
        TAG_CLASS[tag.color] ?? TAG_CLASS.slate,
        (muted || tag.archivedAt) && 'opacity-55',
        className,
      )}
    >
      {tag.blocksEntries && <Ban size={11} aria-label="Blocks raffle entries" />}
      {tag.public && <Eye size={11} aria-label="Players can see it" />}
      <span className="truncate">{tag.name}</span>
    </span>
  )
}
