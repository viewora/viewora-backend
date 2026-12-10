import test from 'node:test'
import assert from 'node:assert/strict'

import { appliedEdits, editIdFromPanoramaUrl, matchPrompt, matchReferences } from '../utils/aiImageEdit.js'

const SPACE = '1596c770-aa0f-4ffe-8a36-92ee4effcf73'
const SCENE = '7373c34e-bd5c-48de-b7e0-0cb2497e8ac8'
const E1 = '11111111-1111-4111-8111-111111111111'
const E2 = '22222222-2222-4222-8222-222222222222'
const ORIGINAL = `https://media.example/spaces/${SPACE}/raw/upload.jpg`
const pano = (id: string, origin = 'https://media.example') => `${origin}/spaces/${SPACE}/scenes/${SCENE}/ai-edits/${id}/panorama.jpg`
const key = (id: string, file: string) => `spaces/${SPACE}/scenes/${SCENE}/ai-edits/${id}/${file}`

/** Minimal S3 stand-in: serves the given keys, 404s the rest. */
function fakeS3(objects: Record<string, string>) {
  const asked: string[] = []
  return {
    asked,
    send: async (cmd: any) => {
      const k = cmd.input.Key as string
      asked.push(k)
      if (!(k in objects)) throw Object.assign(new Error('NoSuchKey'), { name: 'NoSuchKey' })
      return { Body: { transformToByteArray: async () => new TextEncoder().encode(objects[k]) } }
    },
  } as any
}

const meta = (id: string, rawImageUrl: string, instruction: string) =>
  JSON.stringify({ editId: id, sceneId: SCENE, rawImageUrl, instruction, createdAt: '2026-12-10T10:00:00Z' })

test('editIdFromPanoramaUrl only recognises edited panoramas', () => {
  assert.equal(editIdFromPanoramaUrl(pano(E1)), E1)
  // the worker once built a wrong origin — the id is still read from the path
  assert.equal(editIdFromPanoramaUrl(pano(E1, 'https://pub-abc.r2.dev')), E1)
  assert.equal(editIdFromPanoramaUrl(ORIGINAL), null)
  assert.equal(editIdFromPanoramaUrl(null), null)
})

test('appliedEdits walks back from the current photo to the original, newest first', async () => {
  const s3 = fakeS3({
    [key(E2, 'meta.json')]: meta(E2, pano(E1), 'remove the sand'),
    [key(E1, 'meta.json')]: meta(E1, ORIGINAL, 'add trees'),
  })
  process.env.MEDIA_DOMAIN = 'https://media.example'
  const edits = await appliedEdits(s3, SPACE, SCENE, pano(E2))
  assert.deepEqual(edits.map(e => e.editId), [E2, E1])
  assert.deepEqual(edits.map(e => e.instruction), ['remove the sand', 'add trees'])
  assert.equal(edits[1].afterUrl, `https://media.example/${key(E1, 'after.jpg')}`)
})

test('appliedEdits is empty for an unedited photo and stops at a missing meta', async () => {
  assert.deepEqual(await appliedEdits(fakeS3({}), SPACE, SCENE, ORIGINAL), [])
  const s3 = fakeS3({ [key(E2, 'meta.json')]: meta(E2, pano(E1), 'remove the sand') })
  const edits = await appliedEdits(s3, SPACE, SCENE, pano(E2))
  assert.deepEqual(edits.map(e => e.editId), [E2])
})

test('appliedEdits does not loop on a self-referencing chain', async () => {
  const s3 = fakeS3({ [key(E1, 'meta.json')]: meta(E1, pano(E1), 'loop') })
  assert.equal((await appliedEdits(s3, SPACE, SCENE, pano(E1))).length, 1)
})

test('matchReferences loads the after images of the newest edits', async () => {
  const s3 = fakeS3({
    [key(E2, 'meta.json')]: meta(E2, pano(E1), 'remove the sand'),
    [key(E1, 'meta.json')]: meta(E1, ORIGINAL, 'add trees'),
    [key(E2, 'after.jpg')]: 'AFTER2',
    [key(E1, 'after.jpg')]: 'AFTER1',
  })
  const refs = await matchReferences(s3, SPACE, SCENE, pano(E2))
  assert.deepEqual(refs.map(r => r.jpeg.toString()), ['AFTER2', 'AFTER1'])
  assert.deepEqual(refs.map(r => r.instruction), ['remove the sand', 'add trees'])
})

test('matchPrompt is empty without references and keeps this photo\'s camera with them', () => {
  assert.deepEqual(matchPrompt([]), [])
  const text = matchPrompt([{ instruction: 'add trees' }, { instruction: 'remove sand' }]).join(' ')
  assert.match(text, /2 REFERENCE images/)
  assert.match(text, /ANOTHER photo of the same place/)
  assert.match(text, /Do NOT copy the reference framing/)
})
