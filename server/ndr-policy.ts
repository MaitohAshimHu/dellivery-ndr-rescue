export const openingReasons = [
  'CUSTOMER_NOT_REACHABLE', 'FUTURE_DELIVERY_REQUESTED', 'ADDRESS_ISSUE', 'CUSTOMER_REFUSED', 'COD_NOT_READY',
] as const

export type OpeningReason = typeof openingReasons[number]

export const reattemptReasons = ['CUSTOMER_NOT_REACHABLE', 'FUTURE_DELIVERY_REQUESTED', 'COD_NOT_READY'] as const

export function supportsOpening(reason: string): reason is OpeningReason {
  return openingReasons.some(allowed => allowed === reason)
}

export function allowsReattempt(reason: string) {
  return reattemptReasons.some(allowed => allowed === reason)
}
