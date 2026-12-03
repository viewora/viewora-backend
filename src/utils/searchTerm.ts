/**
 * A visitor's search text, safe to put in a PostgREST filter string
 * (`.or('name.ilike.%term%,…')`). Commas, brackets, quotes and backslashes
 * there change the filter itself, and % and * are wildcards, so they're
 * turned into spaces (_ is kept: it's common in emails). Repeated query keys
 * arrive as an array: the first wins.
 */
export function searchTerm(input: unknown, max = 100): string {
  const raw = Array.isArray(input) ? input[0] : input
  if (typeof raw !== 'string') return ''
  return raw.replace(/[,()"'\\%*]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max)
}
