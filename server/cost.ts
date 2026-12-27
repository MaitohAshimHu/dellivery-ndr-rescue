// Model and channel costs belong to the same cohort as the rescue count.
// Use a configured per-contact estimate, never another tenant's process totals.
export function estimatedCost(contacts: number, rescued: number, env = process.env) {
  const amount = env.ESTIMATED_COST_PER_CONTACT_INR
  if (!rescued || !amount || !/^\d{1,8}(?:\.\d{1,8})?$/.test(amount)) return null
  return Math.round(Number(amount) * contacts * 100 / rescued) / 100 // INR
}
