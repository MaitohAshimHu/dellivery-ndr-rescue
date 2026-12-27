import { expect, it } from 'vitest'
import { isStop } from '../shared/withdrawal.ts'

it.each(['STOP bhejna band karo', 'Please stop ab bhejna band kijiye!', 'stop send karna band kar.'])(
  'recognizes an explicit STOP repeated in Hinglish (%s)', text => expect(isStop(text)).toBe(true))

it.each(['stop wasting my time', 'stop parcel bhejna band karo', 'stop delivery', 'do not stop delivery'])(
  'does not turn an unrelated delivery or abuse phrase into suppression (%s)', text => expect(isStop(text)).toBe(false))
