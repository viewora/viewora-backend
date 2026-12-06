import { test } from 'node:test'
import assert from 'node:assert/strict'
import { quoteSender } from '../email/index.js'

test('quote emails default to quotes@ with replies to sales@', () => {
  assert.deepEqual(quoteSender({}), { from: 'Viewora Quotes <quotes@viewora.software>', replyTo: 'sales@viewora.software' })
})

test('quote sender and reply-to come from the environment', () => {
  const s = quoteSender({ QUOTE_EMAIL_FROM: 'Viewora Quotes <quotes@viewora.software>', QUOTE_EMAIL_REPLY_TO: 'sales@viewora.software' })
  assert.equal(s.from, 'Viewora Quotes <quotes@viewora.software>')
  assert.equal(s.replyTo, 'sales@viewora.software')
})

test('a malformed address falls back instead of breaking every send', () => {
  const s = quoteSender({ QUOTE_EMAIL_FROM: 'quotes at viewora', QUOTE_EMAIL_REPLY_TO: 'sales' })
  assert.equal(s.from, 'Viewora Quotes <quotes@viewora.software>')
  assert.equal(s.replyTo, 'sales@viewora.software')
})

import { fastFill } from '../routes/quote.js'

test('contact sent within seconds of opening the form is flagged, slower is not', () => {
  const started = '2026-12-07T09:00:00.000Z'
  assert.equal(fastFill(started, new Date('2026-12-07T09:00:01.500Z'), 3000), true)
  assert.equal(fastFill(started, new Date('2026-12-07T09:00:12.000Z'), 3000), false)
  assert.equal(fastFill(started, new Date('2026-12-07T09:00:00.100Z'), 0), false)  // switched off
})
