import { Effect, Schema } from "effect";

// NBT, Minecraft's binary data format, as structure files (`.nbt`) and schematics (`.schem`) hold it: read and
// written in TypeScript, gzip included, so it runs the same in Bun and on the server's JavaScript engine, which has
// no zlib. Values keep their NBT type, so what is read writes back the same.

export class NbtError extends Schema.TaggedError<NbtError, { readonly brand: unique symbol }>()("NbtError", { message: Schema.String }) {}

/** An NBT value with its type. */
export type Value =
  | { readonly type: "byte" | "short" | "int" | "float" | "double"; readonly value: number }
  | { readonly type: "long"; readonly value: bigint }
  | { readonly type: "string"; readonly value: string }
  | { readonly type: "byteArray"; readonly value: Int8Array }
  | { readonly type: "intArray"; readonly value: Int32Array }
  | { readonly type: "longArray"; readonly value: BigInt64Array }
  | { readonly type: "list"; readonly element: TypeName; readonly value: ReadonlyArray<Value> }
  | Compound;

export interface Compound {
  readonly type: "compound";
  readonly value: ReadonlyMap<string, Value>;
}

export type TypeName = "end" | Value["type"];

const typeIds: ReadonlyArray<TypeName> = ["end", "byte", "short", "int", "long", "float", "double", "byteArray", "string", "list", "compound", "intArray", "longArray"];

/** Thrown inside this module only, and turned into an `NbtError` at its edge. */
class Malformed {
  constructor(readonly message: string) {}
}

// Inflate (RFC 1951), for gzip. A table of code lengths per symbol decodes Huffman codes bit by bit, as the RFC
// describes; files of a few megabytes inflate in milliseconds.

interface Huffman {
  readonly counts: Uint16Array;
  readonly symbols: Uint16Array;
}

const huffman = (lengths: Uint8Array, count: number): Huffman => {
  const counts = new Uint16Array(16);
  for (let symbol = 0; symbol < count; symbol++) counts[lengths[symbol] ?? 0]++;
  counts[0] = 0;
  const offsets = new Uint16Array(16);
  for (let length = 1; length < 16; length++) offsets[length] = offsets[length - 1] + counts[length - 1];
  const symbols = new Uint16Array(count);
  for (let symbol = 0; symbol < count; symbol++) {
    const length = lengths[symbol] ?? 0;
    if (length !== 0) symbols[offsets[length]++] = symbol;
  }
  return { counts, symbols };
};

const lengthBase = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const lengthExtra = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const distanceBase = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const distanceExtra = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];
const codeOrder = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];

const fixed = (() => {
  const lengths = new Uint8Array(288);
  lengths.fill(8, 0, 144);
  lengths.fill(9, 144, 256);
  lengths.fill(7, 256, 280);
  lengths.fill(8, 280, 288);
  const distances = new Uint8Array(30).fill(5);
  return { literals: huffman(lengths, 288), distances: huffman(distances, 30) };
})();

/** The raw DEFLATE stream `data` inflated. */
export const inflateRaw = (data: Uint8Array): Uint8Array => {
  let out = new Uint8Array(Math.max(1024, data.length * 4));
  let size = 0;
  let at = 0;
  let bitBuffer = 0;
  let bitCount = 0;
  const ensure = (more: number) => {
    if (size + more <= out.length) return;
    let next = out.length * 2;
    while (next < size + more) next *= 2;
    const grown = new Uint8Array(next);
    grown.set(out.subarray(0, size));
    out = grown;
  };
  const bits = (count: number): number => {
    while (bitCount < count) {
      if (at >= data.length) throw new Malformed("the deflated data ends early");
      bitBuffer |= data[at++] << bitCount;
      bitCount += 8;
    }
    const value = bitBuffer & ((1 << count) - 1);
    bitBuffer >>>= count;
    bitCount -= count;
    return value;
  };
  const decode = (table: Huffman): number => {
    let code = 0, first = 0, index = 0;
    for (let length = 1; length < 16; length++) {
      code |= bits(1);
      const count = table.counts[length];
      if (code - count < first) return table.symbols[index + (code - first)];
      index += count;
      first += count;
      first <<= 1;
      code <<= 1;
    }
    throw new Malformed("a Huffman code that no table has");
  };
  let last = 0;
  while (last === 0) {
    last = bits(1);
    const kind = bits(2);
    if (kind === 0) {
      bitBuffer = 0;
      bitCount = 0;
      if (at + 4 > data.length) throw new Malformed("a stored block ends early");
      const length = data[at] | (data[at + 1] << 8);
      at += 4;
      ensure(length);
      out.set(data.subarray(at, at + length), size);
      size += length;
      at += length;
      continue;
    }
    let literals = fixed.literals, distances = fixed.distances;
    if (kind === 2) {
      const literalCount = bits(5) + 257, distanceCount = bits(5) + 1, codeCount = bits(4) + 4;
      const codeLengths = new Uint8Array(19);
      for (let index = 0; index < codeCount; index++) codeLengths[codeOrder[index]] = bits(3);
      const codes = huffman(codeLengths, 19);
      const lengths = new Uint8Array(literalCount + distanceCount);
      for (let index = 0; index < literalCount + distanceCount;) {
        const symbol = decode(codes);
        if (symbol < 16) lengths[index++] = symbol;
        else {
          const [repeat, value] = symbol === 16 ? [3 + bits(2), lengths[index - 1] ?? 0] : symbol === 17 ? [3 + bits(3), 0] : [11 + bits(7), 0];
          lengths.fill(value, index, index + repeat);
          index += repeat;
        }
      }
      literals = huffman(lengths.subarray(0, literalCount), literalCount);
      distances = huffman(lengths.subarray(literalCount), distanceCount);
    } else if (kind !== 1) throw new Malformed("a block of an unknown kind");
    for (;;) {
      const symbol = decode(literals);
      if (symbol < 256) {
        ensure(1);
        out[size++] = symbol;
      } else if (symbol === 256) break;
      else {
        const lengthCode = symbol - 257;
        const length = lengthBase[lengthCode] + bits(lengthExtra[lengthCode]);
        const distanceCode = decode(distances);
        const distance = distanceBase[distanceCode] + bits(distanceExtra[distanceCode]);
        if (distance > size) throw new Malformed("a back reference before the start");
        ensure(length);
        for (let index = 0; index < length; index++, size++) out[size] = out[size - distance];
      }
    }
  }
  return out.slice(0, size);
};

const crcTable = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

/** The CRC-32 of `data`, as gzip and PNG use it. */
export const crc32 = (data: Uint8Array): number => {
  let crc = 0xffffffff;
  for (let index = 0; index < data.length; index++) crc = crcTable[(crc ^ data[index]) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
};

/** `data` as gzip with stored blocks: valid for every reader, written without a compressor. */
export const gzipStored = (data: Uint8Array): Uint8Array => {
  const blocks = Math.max(1, Math.ceil(data.length / 65535));
  const out = new Uint8Array(10 + data.length + blocks * 5 + 8);
  out.set([0x1f, 0x8b, 8, 0, 0, 0, 0, 0, 0, 255]);
  let at = 10;
  for (let block = 0; block < blocks; block++) {
    const chunk = data.subarray(block * 65535, Math.min(data.length, (block + 1) * 65535));
    out[at] = block === blocks - 1 ? 1 : 0;
    out[at + 1] = chunk.length & 0xff;
    out[at + 2] = chunk.length >>> 8;
    out[at + 3] = ~chunk.length & 0xff;
    out[at + 4] = (~chunk.length >>> 8) & 0xff;
    out.set(chunk, at + 5);
    at += 5 + chunk.length;
  }
  const view = new DataView(out.buffer);
  view.setUint32(at, crc32(data), true);
  view.setUint32(at + 4, data.length, true);
  return out;
};

/** `data` gunzipped when it is gzip, else as it is (structure files may be either). */
export const gunzip = (data: Uint8Array): Uint8Array => {
  if (data.length < 18 || data[0] !== 0x1f || data[1] !== 0x8b) return data;
  const flags = data[3];
  let at = 10;
  if ((flags & 4) !== 0) at += 2 + (data[at] | (data[at + 1] << 8));
  if ((flags & 8) !== 0) while (data[at++] !== 0 && at < data.length);
  if ((flags & 16) !== 0) while (data[at++] !== 0 && at < data.length);
  if ((flags & 2) !== 0) at += 2;
  return inflateRaw(data.subarray(at, data.length - 8));
};

const utf8 = new TextDecoder();
const encoder = new TextEncoder();

/** Reads the root compound of the (possibly gzipped) NBT in `bytes`, with its name. */
const readSync = (bytes: Uint8Array): { readonly name: string; readonly root: Compound } => {
  const data = gunzip(bytes);
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  let at = 0;
  const need = (count: number) => {
    if (at + count > data.length) throw new Malformed("the NBT ends early");
  };
  const string = (): string => {
    need(2);
    const length = view.getUint16(at);
    at += 2;
    need(length);
    const out = utf8.decode(data.subarray(at, at + length));
    at += length;
    return out;
  };
  const count = (): number => {
    need(4);
    const length = view.getInt32(at);
    at += 4;
    if (length < 0) throw new Malformed("a negative length");
    return length;
  };
  const payload = (type: number): Value => {
    switch (type) {
      case 1:
        need(1);
        return { type: "byte", value: view.getInt8(at++) };
      case 2: {
        need(2);
        const value = view.getInt16(at);
        at += 2;
        return { type: "short", value };
      }
      case 3: {
        need(4);
        const value = view.getInt32(at);
        at += 4;
        return { type: "int", value };
      }
      case 4: {
        need(8);
        const value = view.getBigInt64(at);
        at += 8;
        return { type: "long", value };
      }
      case 5: {
        need(4);
        const value = view.getFloat32(at);
        at += 4;
        return { type: "float", value };
      }
      case 6: {
        need(8);
        const value = view.getFloat64(at);
        at += 8;
        return { type: "double", value };
      }
      case 7: {
        const length = count();
        need(length);
        const value = new Int8Array(data.slice(at, at + length).buffer);
        at += length;
        return { type: "byteArray", value };
      }
      case 8:
        return { type: "string", value: string() };
      case 9: {
        need(1);
        const element = data[at++];
        const length = count();
        const items: Array<Value> = [];
        for (let index = 0; index < length; index++) items.push(payload(element));
        return { type: "list", element: typeIds[element] ?? "end", value: items };
      }
      case 10: {
        const entries = new Map<string, Value>();
        for (;;) {
          need(1);
          const inner = data[at++];
          if (inner === 0) break;
          const name = string();
          entries.set(name, payload(inner));
        }
        return { type: "compound", value: entries };
      }
      case 11: {
        const length = count();
        need(length * 4);
        const value = new Int32Array(length);
        for (let index = 0; index < length; index++, at += 4) value[index] = view.getInt32(at);
        return { type: "intArray", value };
      }
      case 12: {
        const length = count();
        need(length * 8);
        const value = new BigInt64Array(length);
        for (let index = 0; index < length; index++, at += 8) value[index] = view.getBigInt64(at);
        return { type: "longArray", value };
      }
      default:
        throw new Malformed(`an unknown tag type ${type}`);
    }
  };
  need(1);
  if (data[at++] !== 10) throw new Malformed("the root is not a compound");
  const name = string();
  const root = payload(10);
  if (root.type !== "compound") throw new Malformed("the root is not a compound");
  return { name, root };
};

/** The root compound of the NBT in `bytes`, gzipped or not, and its name. */
export const read = (bytes: Uint8Array): Effect.Effect<{ readonly name: string; readonly root: Compound }, NbtError> =>
  Effect.try({
    try: () => readSync(bytes),
    catch: (error) => NbtError.make({ message: error instanceof Malformed ? error.message : String(error) }),
  });

/** `root` named `name` as NBT, uncompressed; `gzipStored` makes it a file Minecraft and WorldEdit read. */
export const write = (root: Compound, name = ""): Uint8Array => {
  const parts: Array<Uint8Array> = [];
  let size = 0;
  const push = (part: Uint8Array) => {
    parts.push(part);
    size += part.length;
  };
  const fixedSize = (length: number, fill: (view: DataView) => void) => {
    const part = new Uint8Array(length);
    fill(new DataView(part.buffer));
    push(part);
  };
  const string = (value: string) => {
    const encoded = encoder.encode(value);
    fixedSize(2, (view) => view.setUint16(0, encoded.length));
    push(encoded);
  };
  const payload = (value: Value): void => {
    switch (value.type) {
      case "byte":
        return fixedSize(1, (view) => view.setInt8(0, value.value));
      case "short":
        return fixedSize(2, (view) => view.setInt16(0, value.value));
      case "int":
        return fixedSize(4, (view) => view.setInt32(0, value.value));
      case "long":
        return fixedSize(8, (view) => view.setBigInt64(0, value.value));
      case "float":
        return fixedSize(4, (view) => view.setFloat32(0, value.value));
      case "double":
        return fixedSize(8, (view) => view.setFloat64(0, value.value));
      case "byteArray":
        fixedSize(4, (view) => view.setInt32(0, value.value.length));
        return push(new Uint8Array(value.value.buffer, value.value.byteOffset, value.value.length));
      case "string":
        return string(value.value);
      case "list":
        fixedSize(5, (view) => {
          view.setUint8(0, typeIds.indexOf(value.value.length === 0 ? "end" : value.element));
          view.setInt32(1, value.value.length);
        });
        for (const item of value.value) payload(item);
        return;
      case "compound":
        for (const [name, inner] of value.value) {
          fixedSize(1, (view) => view.setUint8(0, typeIds.indexOf(inner.type)));
          string(name);
          payload(inner);
        }
        return fixedSize(1, () => {});
      case "intArray":
        return fixedSize(4 + value.value.length * 4, (view) => {
          view.setInt32(0, value.value.length);
          for (let index = 0; index < value.value.length; index++) view.setInt32(4 + index * 4, value.value[index]);
        });
      case "longArray":
        return fixedSize(4 + value.value.length * 8, (view) => {
          view.setInt32(0, value.value.length);
          for (let index = 0; index < value.value.length; index++) view.setBigInt64(4 + index * 8, value.value[index]);
        });
    }
  };
  fixedSize(1, (view) => view.setUint8(0, 10));
  string(name);
  payload(root);
  const out = new Uint8Array(size);
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
};

// Builders and readers for the values structure files use.

export const compound = (entries: ReadonlyArray<readonly [string, Value]>): Compound => ({ type: "compound", value: new Map(entries) });
export const int = (value: number): Value => ({ type: "int", value });
export const short = (value: number): Value => ({ type: "short", value });
export const string = (value: string): Value => ({ type: "string", value });

/** The entry `name` of `compound` when it is a compound. */
export const getCompound = (compound: Compound, name: string): Compound | undefined => {
  const value = compound.value.get(name);
  return value?.type === "compound" ? value : undefined;
};

/** The entry `name` as a number, whatever its numeric type. */
export const getNumber = (compound: Compound, name: string): number | undefined => {
  const value = compound.value.get(name);
  if (value === undefined) return undefined;
  if (value.type === "byte" || value.type === "short" || value.type === "int" || value.type === "float" || value.type === "double") return value.value;
  if (value.type === "long") return Number(value.value);
  return undefined;
};

export const getString = (compound: Compound, name: string): string | undefined => {
  const value = compound.value.get(name);
  return value?.type === "string" ? value.value : undefined;
};

export const getList = (compound: Compound, name: string): ReadonlyArray<Value> | undefined => {
  const value = compound.value.get(name);
  return value?.type === "list" ? value.value : undefined;
};

/** A list or an int array of numbers, as positions and sizes come. */
export const getNumbers = (compound: Compound, name: string): ReadonlyArray<number> | undefined => {
  const value = compound.value.get(name);
  if (value?.type === "intArray") return globalThis.Array.from(value.value);
  if (value?.type !== "list") return undefined;
  const out: Array<number> = [];
  for (const item of value.value) if (item.type === "int" || item.type === "short" || item.type === "byte" || item.type === "double" || item.type === "float") out.push(item.value);
  return out;
};
