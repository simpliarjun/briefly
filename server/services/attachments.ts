import { ApiError } from '../middleware/errorHandler.js'
import type { GeminiClientLike, GeminiUploadedFileRef } from './gemini.js'

export const MAX_ATTACHMENT_COUNT = 5
export const MAX_FILE_BYTES = 10 * 1024 * 1024

export type VerifiedAttachmentMime =
  | 'application/pdf'
  | 'image/jpeg'
  | 'image/png'
  | 'image/webp'

export function detectVerifiedFileType(buffer: Buffer): VerifiedAttachmentMime {
  if (!buffer || buffer.length === 0) {
    throw new ApiError('INVALID_FILE_TYPE', 400, 'Attached file is empty.')
  }

  // PDF: %PDF-
  if (
    buffer.length >= 5 &&
    buffer[0] === 0x25 &&
    buffer[1] === 0x50 &&
    buffer[2] === 0x44 &&
    buffer[3] === 0x46 &&
    buffer[4] === 0x2d
  ) {
    return 'application/pdf'
  }

  // JPEG: FF D8 FF
  if (buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    return 'image/jpeg'
  }

  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    buffer.length >= 8 &&
    buffer[0] === 0x89 &&
    buffer[1] === 0x50 &&
    buffer[2] === 0x4e &&
    buffer[3] === 0x47 &&
    buffer[4] === 0x0d &&
    buffer[5] === 0x0a &&
    buffer[6] === 0x1a &&
    buffer[7] === 0x0a
  ) {
    return 'image/png'
  }

  // WebP: RIFF....WEBP
  if (
    buffer.length >= 12 &&
    buffer.toString('ascii', 0, 4) === 'RIFF' &&
    buffer.toString('ascii', 8, 12) === 'WEBP'
  ) {
    return 'image/webp'
  }

  throw new ApiError(
    'INVALID_FILE_TYPE',
    400,
    'Unsupported file format. Only PDF, JPG, PNG, and WebP files are supported.',
  )
}

export async function deleteGeminiFiles(
  client: GeminiClientLike | undefined,
  files: GeminiUploadedFileRef[],
): Promise<void> {
  if (!client?.files || files.length === 0) return
  await Promise.allSettled(files.map((f) => client.files!.delete({ name: f.name })))
}

export async function uploadFilesToGemini(
  client: GeminiClientLike,
  rawFiles: Array<{ buffer: Buffer; originalname: string }>,
  signal?: AbortSignal,
  maxFileBytes = MAX_FILE_BYTES,
): Promise<GeminiUploadedFileRef[]> {
  if (rawFiles.length === 0) return []
  if (!client.files) {
    throw new ApiError('UPSTREAM_ERROR', 502, 'File upload is unavailable for this Gemini client.')
  }

  // Validate all files up front before uploading any
  const validated = rawFiles.map((f) => {
    if (f.buffer.length > maxFileBytes) {
      const limitMb = Math.round((maxFileBytes / (1024 * 1024)) * 10) / 10
      throw new ApiError(
        'FILE_TOO_LARGE',
        413,
        `${f.originalname} exceeds the ${limitMb} MB file limit.`,
      )
    }
    return {
      buffer: f.buffer,
      originalname: f.originalname.slice(0, 200) || 'attachment',
      mimeType: detectVerifiedFileType(f.buffer),
    }
  })

  const uploaded: GeminiUploadedFileRef[] = []
  try {
    for (const item of validated) {
      if (signal?.aborted) {
        const abortErr = new Error('Aborted')
        abortErr.name = 'AbortError'
        throw abortErr
      }
      const res = await client.files.upload({
        file: new Blob([new Uint8Array(item.buffer)], { type: item.mimeType }),
        config: { mimeType: item.mimeType, displayName: item.originalname },
      })
      if (!res.name || !res.uri) {
        throw new ApiError('UPSTREAM_ERROR', 502, 'Failed to upload attachment to Gemini.')
      }
      uploaded.push({
        name: res.name,
        uri: res.uri,
        mimeType: res.mimeType || item.mimeType,
        originalName: item.originalname,
      })
    }
    return uploaded
  } catch (err) {
    await deleteGeminiFiles(client, uploaded)
    throw err
  }
}
