import { z } from 'zod'
import { storedLanguage, type Language } from './conversation-intent.ts'

const brandAction = z.enum(['reattempt', 'prepaid', 'address_update', 'rto'])
type BrandAction = z.infer<typeof brandAction>
type Policy = {
  tone: 'neutral' | 'warm' | 'formal'
  defaultLanguage: Language | null
  allowed: readonly BrandAction[]
}

const allActions: readonly BrandAction[] = ['reattempt', 'prepaid', 'address_update', 'rto']
const overridesSchema = z.record(z.string(), z.array(brandAction))

// Default policy enables all four core actions across every brand so live
// shipments are never blocked unexpectedly. Per-brand restrictions can be
// opted in via code overrides or BRAND_ACTION_OVERRIDES (JSON narrowing map).
const defaults: Policy = {
  tone: 'neutral', defaultLanguage: null, allowed: allActions,
}
const profiles = new Map<string, Partial<Policy>>([
  ['bewakoof', { tone: 'warm', defaultLanguage: 'hinglish' }],
  ['boat', { tone: 'warm', defaultLanguage: 'en' }],
  ['plum', { tone: 'formal', defaultLanguage: 'en' }],
  ['mamaearth', { tone: 'warm', defaultLanguage: 'hi' }],
  ['snitch', { tone: 'formal', defaultLanguage: 'en' }],
  ['wakefit', { tone: 'formal', defaultLanguage: 'en' }],
  ['lenskart lite', { defaultLanguage: 'hi' }],
])

function readActionOverrides(env: NodeJS.ProcessEnv = process.env): ReadonlyMap<string, readonly BrandAction[]> {
  const raw = env.BRAND_ACTION_OVERRIDES
  if (!raw?.trim()) return new Map()
  try {
    const parsed = overridesSchema.safeParse(JSON.parse(raw))
    if (!parsed.success) return new Map()
    return new Map(
      Object.entries(parsed.data).map(([name, allowed]) => [
        name.trim().toLowerCase(),
        allActions.filter(action => allowed.includes(action)),
      ]),
    )
  } catch {
    return new Map()
  }
}

export function brandConfig(
  brand?: string | null,
  actionOverrides?: ReadonlyMap<string, readonly BrandAction[]>,
): Policy {
  const key = brand?.trim().toLowerCase() ?? ''
  const profile = profiles.get(key)
  const overrides = actionOverrides ?? readActionOverrides()
  const restricted = overrides.get(key)
  const baseAllowed = profile?.allowed ? allActions.filter(action => profile.allowed!.includes(action)) : defaults.allowed
  return {
    ...defaults,
    ...profile,
    allowed: restricted ? baseAllowed.filter(action => restricted.includes(action)) : baseAllowed,
  }
}

export function brandAllows(
  brand: string | null | undefined,
  action: BrandAction | 'opt_out',
  actionOverrides?: ReadonlyMap<string, readonly BrandAction[]>,
) {
  return action === 'opt_out' || brandConfig(brand, actionOverrides).allowed.includes(action)
}

export function brandLanguage(brand: string | null | undefined, preferred: string | null) {
  return storedLanguage(preferred) ? preferred : brandConfig(brand).defaultLanguage ?? preferred
}

export function salutation(brand: string | null | undefined, language: Language) {
  const tone = brandConfig(brand).tone
  if (tone === 'neutral') return ''
  return {
    warm: { en: 'Hi! ', hinglish: 'Namaste! ', hi: 'नमस्ते! ', ta: 'வணக்கம்! ' },
    formal: { en: 'Hello. ', hinglish: 'Namaskar. ', hi: 'नमस्कार। ', ta: 'வணக்கம். ' },
  }[tone][language]
}
