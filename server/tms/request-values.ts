// Local request size limits. The provider's maximum identifier and key lengths are unverified.
export function isValidApiKey(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 4096 && !/[^\x21-\x7e]/.test(value)
}

export function isValidAwb(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 128
    && value.trim() === value && !/[\x00-\x1f\x7f-\x9f]/.test(value)
    // URLSearchParams replaces lone surrogates. Require the original identity to survive encoding.
    && new URLSearchParams({ awb: value }).get('awb') === value
}

// Shipment reads put the AWB in one path segment. Keep query lookup validation separate.
export function isValidShipmentAwb(value: unknown): value is string {
  return isValidAwb(value) && /^[A-Za-z0-9._~-]+$/.test(value) && value !== '.' && value !== '..'
}

// Preserve validated intervals, including large ones. Callers must compare seconds
// against their remaining budget before scheduling any retry.
export function retryAfterSeconds(value: string | null): number | undefined {
  if (!value) return
  if (!/\D/.test(value)) {
    const seconds = Number(value)
    return Number.isSafeInteger(seconds) ? seconds : undefined
  }

  const date = Date.parse(value)
  if (Number.isFinite(date) && new Date(date).toUTCString() === value) {
    return Math.max(0, Math.ceil((date - Date.now()) / 1000))
  }
}
