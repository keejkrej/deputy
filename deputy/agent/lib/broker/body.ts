import { EnvelopeError } from "./envelope";

const MAX_BODY_BYTES = 256 * 1024;

/** Limit the actual bytes read, including chunked uploads, and preserve the signed wire payload. */
export async function readBody(request: Request): Promise<Buffer> {
  const reader = request.body?.getReader();
  if (!reader) throw new EnvelopeError("Body is empty");
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    bytes += value.byteLength;
    if (bytes > MAX_BODY_BYTES) {
      await reader.cancel();
      throw new EnvelopeError("Body exceeds 256 KiB");
    }
    chunks.push(value);
  }
  if (bytes === 0) throw new EnvelopeError("Body is empty");
  return Buffer.concat(chunks, bytes);
}
