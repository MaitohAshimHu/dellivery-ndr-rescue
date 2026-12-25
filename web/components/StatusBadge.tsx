import type { StatusBadgeTone } from '../format.ts'

export type BadgeTone = StatusBadgeTone

export function StatusBadge({ label, tone = 'neutral' }: { label: string; tone?: BadgeTone }) {
  return <span className={`badge badge-${tone}`}>{label}</span>
}
