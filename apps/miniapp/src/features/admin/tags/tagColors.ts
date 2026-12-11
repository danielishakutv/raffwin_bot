import type { TagColor } from '@raffwin/shared'

export const TAG_CLASS: Record<TagColor, string> = {
  slate: 'bg-neutral-100 text-neutral-800 ring-neutral-300',
  red: 'bg-red-50 text-red-800 ring-red-200',
  orange: 'bg-orange-50 text-orange-800 ring-orange-200',
  amber: 'bg-amber-50 text-amber-900 ring-amber-200',
  green: 'bg-green-50 text-green-800 ring-green-200',
  teal: 'bg-teal-50 text-teal-800 ring-teal-200',
  blue: 'bg-blue-50 text-blue-800 ring-blue-200',
  violet: 'bg-violet-50 text-violet-800 ring-violet-200',
  pink: 'bg-pink-50 text-pink-800 ring-pink-200',
}
export const SWATCH: Record<TagColor, string> = {
  slate: 'bg-neutral-400',
  red: 'bg-red-500',
  orange: 'bg-orange-500',
  amber: 'bg-amber-400',
  green: 'bg-green-500',
  teal: 'bg-teal-500',
  blue: 'bg-blue-500',
  violet: 'bg-violet-500',
  pink: 'bg-pink-500',
}

