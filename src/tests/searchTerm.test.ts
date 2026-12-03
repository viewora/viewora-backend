import test from 'node:test'
import assert from 'node:assert/strict'
import { searchTerm } from '../utils/searchTerm.js'

test('search text cannot change a PostgREST filter', () => {
  assert.equal(searchTerm('Kilimani'), 'Kilimani')
  assert.equal(searchTerm('x%,is_published.eq.false'), 'x is_published.eq.false')
  assert.equal(searchTerm('a),and(b'), 'a and b')
  assert.equal(searchTerm('"quoted"\\'), 'quoted')
  assert.equal(searchTerm('john_doe@mail.com'), 'john_doe@mail.com')
  assert.equal(searchTerm(['first', 'second']), 'first')
  assert.equal(searchTerm(42), '')
  assert.equal(searchTerm('x'.repeat(300)).length, 100)
})
