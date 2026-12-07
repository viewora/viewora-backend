import test from 'node:test'
import assert from 'node:assert/strict'

import { price } from '../quote/engine/price.js'
import { priceBasket, MAX_BASKET_ITEMS } from '../quote/engine/basket.js'
import { modules } from '../quote/modules/index.js'
import { rateTableV1 } from '../quote/seed/rateTable.v1.js'
import type { Answers } from '../quote/engine/types.js'

const studio: Answers = { clientType: 'owner', details: { size: 'studio', purpose: 'let' }, location: { town: 'Nairobi' } }
const threeBedSale: Answers = { clientType: 'owner', details: { size: '3br', purpose: 'sale' }, addons: { video: 1 }, location: { town: 'Nairobi' } }
const hotel: Answers = { clientType: 'manager', details: { kind: 'hotel', rooms_hotel: '50' }, location: { town: 'Nairobi' } }
const totals = (r: { options: Array<{ tier: string; total: number }> }) => Object.fromEntries(r.options.map(o => [o.tier, o.total]))

test('basket: one property is exactly the single-property price', () => {
  assert.deepEqual(priceBasket([{ module: modules.homes, answers: studio }], rateTableV1), price(modules.homes, studio, rateTableV1))
})

test('basket: each property keeps its own price; tiers add up; one deposit', () => {
  const r = priceBasket([
    { module: modules.homes, answers: studio },
    { module: modules.homes, answers: threeBedSale },
    { module: modules.hotels, answers: hotel },
  ], rateTableV1)
  // rate-card examples: studio 4,500/4,500/24,500; 3-bed sale + video 11,700/19,700/31,700; hotel 50,000/50,000/70,000
  assert.deepEqual(totals(r), { essential: 4500 + 11700 + 50000, standard: 4500 + 19700 + 50000, premium: 24500 + 31700 + 70000 })
  const standard = r.options.find(o => o.tier === 'standard')!
  assert.equal(standard.deposit, Math.round(standard.total * rateTableV1.settings.depositBp / 10000))
  assert.deepEqual(r.items?.map(i => [i.item, i.moduleKey, i.total]), [[1, 'homes', 4500], [2, 'homes', 19700], [3, 'hotels', 50000]])
  assert.ok(standard.lines.every(l => l.item === 1 || l.item === 2 || l.item === 3))
  assert.equal(r.mode, 'instant')
})

test('basket: one trip per zone, two zones pay two trips', () => {
  const kitengela = { town: 'Kitengela' }   // travel_greater, 2,000
  const naivasha = { town: 'Naivasha' }     // travel_regional, 5,000
  const same = priceBasket([
    { module: modules.homes, answers: { ...studio, location: kitengela } },
    { module: modules.homes, answers: { ...studio, location: kitengela } },
  ], rateTableV1)
  const sameStd = same.options.find(o => o.tier === 'standard')!
  assert.equal(sameStd.lines.filter(l => l.kind === 'travel').length, 1)
  assert.equal(sameStd.total, 4500 * 2 + 2000)

  const two = priceBasket([
    { module: modules.homes, answers: { ...studio, location: kitengela } },
    { module: modules.homes, answers: { ...studio, location: naivasha } },
  ], rateTableV1)
  const twoStd = two.options.find(o => o.tier === 'standard')!
  assert.deepEqual(twoStd.lines.filter(l => l.kind === 'travel').map(l => [l.key, l.item]), [['travel_greater', 1], ['travel_regional', 2]])
  assert.equal(twoStd.total, 4500 * 2 + 2000 + 5000)
})

test('basket: a far property makes the whole quote an estimate, adding up both ends', () => {
  const far = { ...studio, location: { town: 'Mombasa' } }
  const alone = price(modules.homes, far, rateTableV1)
  const r = priceBasket([{ module: modules.homes, answers: studio }, { module: modules.homes, answers: far }], rateTableV1)
  assert.equal(r.mode, 'range')
  assert.equal(r.options.length, 1)
  assert.equal(r.options[0].tier, 'estimate')
  assert.equal(r.options[0].total, 4500 + alone.options[0].total)
  assert.equal(r.options[0].totalHigh, 4500 + (alone.options[0].totalHigh ?? alone.options[0].total))
  assert.ok(r.warnings.some(w => w.code === 'travel_far' && w.data?.item === 2))
})

test('basket: a property staff must price makes a staff draft; an unanswered one blocks the price', () => {
  const custom = priceBasket([
    { module: modules.homes, answers: studio },
    { module: modules.other, answers: { details: { description: 'A church hall and its grounds' }, location: { town: 'Nairobi' } } },
  ], rateTableV1)
  assert.equal(custom.mode, 'custom')
  assert.ok(custom.options.every(o => o.tier === 'draft'))
  assert.equal(custom.items?.[1].total, null)

  const blocked = priceBasket([
    { module: modules.homes, answers: studio },
    { module: modules.homes, answers: { details: {}, location: { town: 'Nairobi' } } },
  ], rateTableV1)
  assert.equal(blocked.mode, 'custom')
  assert.deepEqual(blocked.options, [])
  assert.ok(blocked.missing.includes('2:size'))
})

test('basket: hosting renewals add up and plan scenes count every property', () => {
  const r = priceBasket([{ module: modules.homes, answers: studio }, { module: modules.hotels, answers: hotel }], rateTableV1, { plan: 'creator' })
  const a = price(modules.homes, studio, rateTableV1)
  const b = price(modules.hotels, hotel, rateTableV1)
  assert.equal(r.hosting.renewal, (a.hosting.renewal ?? 0) + (b.hosting.renewal ?? 0))
  assert.equal(r.planCheck.scenes, (a.planCheck.scenes ?? 0) + (b.planCheck.scenes ?? 0))
})

test('basket: no more than the limit', () => {
  const many = Array.from({ length: MAX_BASKET_ITEMS + 1 }, () => ({ module: modules.homes, answers: studio }))
  assert.throws(() => priceBasket(many, rateTableV1), /at most/)
})

import { answersView } from '../quote/answersView.js'

test('staff see every property in the answers', () => {
  const rows = answersView({
    moduleKey: 'homes', clientType: 'agent', flags: [],
    answers: {
      details: { size: 'studio', purpose: 'let' }, addons: {}, location: { town: 'Nairobi' },
      items: [
        { moduleKey: 'hotels', details: { kind: 'hotel', rooms_hotel: '50' }, addons: { video: 1 } },
        { moduleKey: 'homes', details: { size: '1br', purpose: 'let' }, addons: {}, location: { town: 'Naivasha' } },
      ],
    },
  })
  const props = rows.filter(r => r.label.startsWith('Property'))
  assert.deepEqual(props.map(r => r.label), ['Property 2', 'Property 3'])
  assert.match(props[0].value, /^Hotels and lodges · Hotel · .*Extras: video · same place as the one before$/)
  assert.match(props[1].value, /1 bedroom.*Naivasha$/)
})

test('answers view: organisations show role, organisation and the tile name of each extra place', () => {
  const rows = Object.fromEntries(answersView({
    moduleKey: 'institutions', flags: ['industry:healthcare'], clientType: 'manager',
    contactRole: 'other', contactTitle: 'Head of Nursing', organisation: 'Mama Lucy Hospital',
    answers: {
      details: { kind: 'hospital', beds: '50' }, addons: {}, location: { town: 'Embakasi' },
      items: [{ moduleKey: 'institutions', details: { kind: 'school', school_size: 'large' }, addons: {} }],
    },
  }).map(r => [r.label, r.value]))
  assert.equal(rows['Industry'], 'Hospitals and clinics')
  assert.equal(rows['Who they are'], 'Head of Nursing')
  assert.equal(rows['Organisation'], 'Mama Lucy Hospital')
  assert.equal(rows['Property 2'], 'Schools and universities · Large primary or secondary school · same place as the one before')
})
