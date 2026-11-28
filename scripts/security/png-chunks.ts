import { crc32 } from 'node:zlib';

const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

export const pictureChunks = ['IHDR', 'PLTE', 'tRNS', 'IDAT', 'IEND'] as const;

const picture = new Set<string>(pictureChunks);

const chunkType = /^[A-Za-z]{4}$/u;

const headerLength = 13;

export type PngContents =
  | { readonly kind: 'not-png' }
  | { readonly kind: 'malformed' }
  | { readonly kind: 'other-chunks'; readonly chunks: readonly string[] }
  | { readonly kind: 'picture-only' };

interface Chunk {
  readonly type: string;
  readonly length: number;
}

function chunksOf(bytes: Buffer): readonly Chunk[] | undefined {
  const chunks: Chunk[] = [];
  let offset = signature.length;
  while (chunks.at(-1)?.type !== 'IEND') {
    if (offset + 12 > bytes.length) return undefined;
    const length = bytes.readUInt32BE(offset);
    const end = offset + 12 + length;
    if (end > bytes.length) return undefined;
    const typeAndData = bytes.subarray(offset + 4, end - 4);
    const type = typeAndData.subarray(0, 4).toString('latin1');
    if (!chunkType.test(type) || crc32(typeAndData) !== bytes.readUInt32BE(end - 4)) {
      return undefined;
    }
    chunks.push({ type, length });
    offset = end;
  }
  return offset === bytes.length ? chunks : undefined;
}

const isPlain = (chunks: readonly Chunk[]): boolean =>
  chunks[0]?.type === 'IHDR' &&
  chunks[0].length === headerLength &&
  chunks.filter((chunk) => chunk.type === 'IHDR').length === 1 &&
  chunks.at(-1)?.length === 0;

export function pngContents(bytes: Buffer): PngContents {
  if (!bytes.subarray(0, signature.length).equals(signature)) return { kind: 'not-png' };
  const chunks = chunksOf(bytes);
  if (chunks === undefined || !isPlain(chunks)) return { kind: 'malformed' };
  const other = [...new Set(chunks.map(({ type }) => type).filter((type) => !picture.has(type)))];
  return other.length === 0 ? { kind: 'picture-only' } : { kind: 'other-chunks', chunks: other };
}
