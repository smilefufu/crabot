import { createHash } from 'node:crypto'

/** P6-A §11.1：WS 与 multipart 共用的入站指纹（exact text 不 normalize；附件按请求顺序）。 */
export function computeInboundFingerprintV1(input: {
  text: string
  files: Array<{ buffer: Buffer; filename: string; mime_type: string }>
}): string {
  return createHash('sha256').update(JSON.stringify({
    v: 1,
    text: input.text,
    attachments: input.files.map((file) => ({
      sha256: createHash('sha256').update(file.buffer).digest('hex'),
      size: file.buffer.length,
      filename: file.filename,
      mime_type: file.mime_type ? file.mime_type.toLowerCase() : null,
    })),
  })).digest('hex')
}
