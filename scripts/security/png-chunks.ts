import { crc32 } from 'node:zlib';

const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

export const pictureChunks = ['IHDR', 'PLTE', 'tRNS', 'IDAT', 'IEND'] as const;

const picture = new Set<string>(pictureChunks);

const chunkType = /^[A-Za-z]{4}$/u;

export type PngContents =
  | { readonly kind: 'not-png' }
  | { readonly kind: 'malformed' }
  | { readonly kind: 'png'; readonly otherChunks: readonly string[] };

function chunkTypes(bytes: Buffer): readonly string[] | undefined {
  const types: string[] = [];
  let offset = signature.length;
  while (types.at(-1) !== 'IEND') {
    if (offset + 12 > bytes.length) return undefined;
    const length = bytes.readUInt32BE(offset);
    const end = offset + 12 + length;
    if (end > bytes.length) return undefined;
    const typeAndData = bytes.subarray(offset + 4, end - 4);
    const type = typeAndData.subarray(0, 4).toString('latin1');
    if (!chunkType.test(type) || crc32(typeAndData) !== bytes.readUInt32BE(end - 4)) {
      return undefined;
    }
    types.push(type);
    offset = end;
  }
  return offset === bytes.length && types[0] === 'IHDR' ? types : undefined;
}

export function pngContents(bytes: Buffer): PngContents {
  if (!bytes.subarray(0, signature.length).equals(signature)) return { kind: 'not-png' };
  const types = chunkTypes(bytes);
  if (types === undefined) return { kind: 'malformed' };
  return { kind: 'png', otherChunks: [...new Set(types.filter((type) => !picture.has(type)))] };
}
