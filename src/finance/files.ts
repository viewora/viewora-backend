// Receipts and supporting documents. They hold personal and financial details,
// so they go to a PRIVATE bucket only (FINANCE_FILES_BUCKET), never the public
// media bucket, and are opened through short-lived signed links.
import crypto from 'node:crypto'
import { GetObjectCommand, PutObjectCommand, type S3Client } from '@aws-sdk/client-s3'
import { getSignedUrl } from '@aws-sdk/s3-request-presigner'

export const MAX_FILE_BYTES = 8 * 1024 * 1024

export const FILE_TYPES: Record<string, { ext: string; magic: (b: Buffer) => boolean }> = {
  'image/jpeg': { ext: 'jpg', magic: b => b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff },
  'image/png': { ext: 'png', magic: b => b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) },
  'image/webp': { ext: 'webp', magic: b => b.subarray(0, 4).toString('latin1') === 'RIFF' && b.subarray(8, 12).toString('latin1') === 'WEBP' },
  'application/pdf': { ext: 'pdf', magic: b => b.subarray(0, 5).toString('latin1') === '%PDF-' },
}

export interface FileStore {
  readonly ready: boolean
  put(key: string, body: Buffer, mime: string): Promise<void>
  /** A link that works for a few minutes */
  url(key: string, fileName: string, mime: string): Promise<string>
}

export class FileCheckError extends Error {}

/** Checks the type from the bytes themselves, not the name or the browser's word for it */
export function checkFile(mime: string, dataBase64: string): { body: Buffer; sha256: string; ext: string } {
  const type = FILE_TYPES[mime]
  if (!type) throw new FileCheckError('Upload a photo (JPEG, PNG, WebP) or a PDF.')
  if (dataBase64.length > Math.ceil(MAX_FILE_BYTES * 4 / 3) + 4) throw new FileCheckError('The file is larger than 8 MB.')
  const body = Buffer.from(dataBase64, 'base64')
  if (!body.length) throw new FileCheckError('The file is empty.')
  if (body.length > MAX_FILE_BYTES) throw new FileCheckError('The file is larger than 8 MB.')
  if (!type.magic(body)) throw new FileCheckError('The file does not look like the type it says it is.')
  return { body, sha256: crypto.createHash('sha256').update(body).digest('hex'), ext: type.ext }
}

export function newStorageKey(entityType: string, ext: string): string {
  const d = new Date()
  return `finance/${entityType}/${d.getUTCFullYear()}/${String(d.getUTCMonth() + 1).padStart(2, '0')}/${crypto.randomUUID()}.${ext}`
}

export function r2FileStore(s3: S3Client | undefined, bucket = process.env.FINANCE_FILES_BUCKET): FileStore {
  return {
    ready: Boolean(s3 && bucket),
    async put(key, body, mime) {
      await s3!.send(new PutObjectCommand({ Bucket: bucket!, Key: key, Body: body, ContentType: mime, CacheControl: 'private, no-store' }))
    },
    async url(key, fileName, mime) {
      const safe = fileName.replace(/[^\w.\- ]+/g, '_')
      return getSignedUrl(s3!, new GetObjectCommand({
        Bucket: bucket!, Key: key, ResponseContentType: mime, ResponseContentDisposition: `inline; filename="${safe}"`,
      }), { expiresIn: 300 })
    },
  }
}

/** Tests and local dev: files kept in memory, opened as data: links */
export function memoryFileStore(): FileStore & { files: Map<string, { body: Buffer; mime: string }> } {
  const files = new Map<string, { body: Buffer; mime: string }>()
  return {
    ready: true,
    files,
    async put(key, body, mime) { files.set(key, { body, mime }) },
    async url(key) {
      const f = files.get(key)
      if (!f) throw new Error('missing file')
      return `data:${f.mime};base64,${f.body.toString('base64')}`
    },
  }
}
