import type { FastifyInstance } from 'fastify'

/**
 * Save a tour's scene order. Shared by the owner's editor and the admin.
 *
 * Requested ids come first (ids from other tours are ignored), then any scene
 * the caller didn't know about, in its current order. (space_id, order_index)
 * is unique, so moved scenes first go to free indexes above every current one,
 * then to their final places: two scenes can swap without a collision.
 *
 * Returns how many scenes changed place, or throws the database error.
 */
export async function saveSceneOrder(fastify: FastifyInstance, spaceId: string, sceneIds: string[]): Promise<number> {
  const { data: current, error: listError } = await fastify.supabase
    .from('scenes').select('id, order_index').eq('space_id', spaceId).order('order_index', { ascending: true })
  if (listError || !current) throw listError ?? new Error('Failed to load scenes')

  const inSpace = new Set(current.map((s: any) => s.id))
  const requested = [...new Set(sceneIds)].filter(id => inSpace.has(id))
  const requestedSet = new Set(requested)
  const finalIds = [...requested, ...current.filter((s: any) => !requestedSet.has(s.id)).map((s: any) => s.id)]

  const was = new Map(current.map((s: any) => [s.id, s.order_index as number]))
  const moves = finalIds.map((id, index) => ({ id, index })).filter(m => was.get(m.id) !== m.index)
  if (!moves.length) return 0

  const base = Math.max(-1, ...current.map((s: any) => s.order_index as number)) + 1
  const runPhase = async (indexOf: (m: { id: string; index: number }, i: number) => number) => {
    for (let i = 0; i < moves.length; i += 25) {
      const chunk = moves.slice(i, i + 25)
      const results = await Promise.all(chunk.map((m, j) =>
        fastify.supabase.from('scenes').update({ order_index: indexOf(m, i + j) }).eq('id', m.id).eq('space_id', spaceId),
      ))
      const failed = results.find((r: any) => r.error)
      if (failed) throw (failed as any).error
    }
  }
  await runPhase((_m, i) => base + i)
  await runPhase(m => m.index)
  return moves.length
}
