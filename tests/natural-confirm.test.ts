import { expect, it } from 'vitest'
import { addressCopy, matchesConfirmation, parseAddress, parseNaturalAddress } from '../server/address.ts'
import { brandAllows, brandConfig } from '../server/brand-config.ts'
import { responseCopy } from '../server/conversation-copy.ts'
import { explicitRequest, interpret, isNaturalConfirmation } from '../server/conversation-intent.ts'
import { deliveryConfirmation, deliveryPrompt, requestsPrepaid, requestsReturn } from '../server/delivery-copy.ts'

const monday = new Date('2026-12-21T11:00:00+05:30')
const saturday = new Date('2026-12-26T11:00:00+05:30')

it('accepts unambiguous natural confirmations and rejects ambiguous, stale, or question replies', () => {
  for (const phrase of [
    'yes', 'Yes, correct', 'yes correct!', 'yes please',
    'haan', 'Haan sahi hai', 'ha sahi hai', 'haan, sahi hai.',
    'हाँ', 'हाँ सही है', 'हाँ, सही है।',
    'ஆம்', 'ஆம் சரி', 'ஆம், சரி.',
  ]) {
    expect(isNaturalConfirmation(phrase), phrase).toBe(true)
    expect(interpret(phrase, monday), phrase).toEqual({ kind: 'confirm', choice: {} })
  }
  for (const phrase of [
    'maybe', 'ok', 'okay', 'no', 'yes?', 'yes, but evening', 'Confirm #2',
    'Confirm prepaid #1', 'Confirm return #1', 'STOP', 'yes, 2026-12-22 morning',
  ]) {
    expect(isNaturalConfirmation(phrase), phrase).toBe(false)
  }
  // Exact-command parsers remain strict.
  expect(matchesConfirmation('yes', 1)).toBe(false)
  expect(deliveryConfirmation('yes')).toBeNull()
})

it('shows both the exact command and localized natural confirmation option in read-back prompts', () => {
  expect(responseCopy('en').prompt('2026-12-22', 'morning')).toContain('“confirm 2026-12-22 morning” or “Yes, correct”')
  expect(responseCopy('hinglish').prompt('2026-12-22', 'morning')).toContain('“Haan, sahi hai”')
  expect(responseCopy('hi').prompt('2026-12-22', 'morning')).toContain('“हाँ, सही है”')
  expect(responseCopy('ta').prompt('2026-12-22', 'morning')).toContain('“ஆம், சரி”')
  expect(addressCopy('en').prompt({ line: '12 Main St', landmark: 'City Gate', city: 'Chennai', pin: '600001' }, 2))
    .toContain('Confirm #2 or reply "Yes, correct"')
  expect(deliveryPrompt('en', 'prepaid', 3)).toContain('“Confirm prepaid #3” or “Yes, correct”')
  expect(deliveryPrompt('hi', 'rto', 4)).toContain('“वापसी की पुष्टि #4” या “हाँ, सही है”')
})

it('parses natural multilingual addresses without city and preserves fields across natural PIN replacement', () => {
  expect(parseAddress('The address is wrong. It is 12 MG Road, near Metro Station, pincode 560001.', {})).toEqual({
    line: '12 MG Road', landmark: 'Metro Station', pin: '560001',
  })
  expect(parseAddress('Flat no is missing. Full address: B-4, Park Street, landmark SBI ATM, 600001', {})).toEqual({
    line: 'B-4, Park Street', landmark: 'SBI ATM', pin: '600001',
  })
  expect(parseAddress('Address galat hai. 14 Lake Road, Green Park ke paas, pin 110001', {})).toEqual({
    line: '14 Lake Road', landmark: 'Green Park', pin: '110001',
  })
  expect(parseAddress('पता गलत है। 18 मंदिर मार्ग, मेट्रो गेटके पास, पिनकोड 110001', {})).toEqual({
    line: '18 मंदिर मार्ग', landmark: 'मेट्रो गेट', pin: '110001',
  })
  expect(parseAddress('முகவரி தவறு. 9 கோவில் தெரு, பள்ளிஅருகில், பின்கோடு 600010', {})).toEqual({
    line: '9 கோவில் தெரு', landmark: 'பள்ளி', pin: '600010',
  })
  const badPin = parseNaturalAddress('Address galat hai. 14 Lake Road, Green Park ke paas, pincode 12345')
  expect(badPin).toMatchObject({ malformedPin: true, draft: { line: '14 Lake Road', landmark: 'Green Park' } })
  expect(parseAddress('Sorry, 560001 hai', badPin!.draft)).toEqual({ pin: '560001' })
  expect(parseAddress('Sorry, it is 560001', badPin!.draft)).toEqual({ pin: '560001' })
  expect(parseAddress('माफ़ कीजिए, 560001 है', badPin!.draft)).toEqual({ pin: '560001' })
  expect(parseAddress('மன்னிக்கவும், 600010', badPin!.draft)).toEqual({ pin: '600010' })
})

it('routes multilingual reattempt, prepaid, dispute+cancel, abuse, and off-topic requests safely', () => {
  expect(interpret('Main ghar pe nahi tha, parso subah theek hai', monday)).toEqual({
    kind: 'choice', choice: { date: '2026-12-23', slot: 'morning' },
  })
  expect(interpret('Sorry phone band tha. kal dopahar ko bhej do', monday)).toEqual({
    kind: 'choice', choice: { date: '2026-12-22', slot: 'afternoon' },
  })
  // Never substitute Sunday on Saturday replay.
  expect(interpret('Sorry phone band tha. kal dopahar ko bhej do', saturday).kind).toBe('invalid')
  expect(interpret('I did not have cash. Can I pay online instead?', monday).kind).toBe('prepaid')
  expect(requestsPrepaid(explicitRequest('I did not have cash. Can I pay online instead?'))).toBe(true)
  expect(requestsPrepaid(explicitRequest('Is prepaid available?'))).toBe(false)
  expect(interpret('I never ordered this product.', monday).kind).toBe('dispute')
  expect(interpret('I never ordered this. Cancel it.', monday).kind).toBe('refusal')
  expect(requestsReturn(explicitRequest('I never ordered this. Cancel it.'))).toBe(true)
  expect(interpret('Maine order hi nahi kiya. Cancel karo', monday).kind).toBe('refusal')
  expect(interpret('Tum log bekaar ho, dimaag mat khao', monday).kind).toBe('abuse')
  expect(interpret('Can you recommend a good phone?', monday).kind).toBe('off_topic')
  expect(interpret('Aaj match kaun jeeta?', monday).kind).toBe('off_topic')
  expect(interpret('இன்று மேட்ச் யார் ஜெயித்தார்?', monday).kind).toBe('off_topic')
})

it('enables all core actions by default for every brand and supports env-based narrowing overrides', () => {
  for (const brand of ['Wakefit', 'Lenskart Lite', 'boAt', 'Unknown']) {
    for (const action of ['reattempt', 'address_update', 'prepaid', 'rto', 'opt_out'] as const) {
      expect(brandAllows(brand, action), `${brand}:${action}`).toBe(true)
    }
  }
  const previous = process.env.BRAND_ACTION_OVERRIDES
  try {
    process.env.BRAND_ACTION_OVERRIDES = JSON.stringify({ wakefit: ['reattempt', 'rto'] })
    expect(brandConfig('Wakefit').allowed).toEqual(['reattempt', 'rto'])
    expect(brandAllows('Wakefit', 'address_update')).toBe(false)
    expect(brandAllows('Wakefit', 'opt_out')).toBe(true)
    process.env.BRAND_ACTION_OVERRIDES = '{invalid json'
    expect(brandAllows('Wakefit', 'address_update')).toBe(true)
  } finally {
    if (previous === undefined) delete process.env.BRAND_ACTION_OVERRIDES
    else process.env.BRAND_ACTION_OVERRIDES = previous
  }
})
