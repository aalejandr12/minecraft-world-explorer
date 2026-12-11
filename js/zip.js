// Minimal random-access ZIP reader for a local File: only the entries that are asked for
// are read and inflated, so a large server ZIP never has to fit in memory.

export class ZipReader {
  constructor(file, entries) {
    this.file = file;
    this.entries = entries;
  }

  static async open(file) {
    const tailSize = Math.min(file.size, 65557);
    const tail = new DataView(await file.slice(file.size - tailSize).arrayBuffer());
    let eocd = -1;
    for (let offset = tailSize - 22; offset >= 0; offset -= 1) {
      if (tail.getUint32(offset, true) === 0x06054b50) { eocd = offset; break; }
    }
    if (eocd < 0) throw new Error("El archivo no parece un ZIP válido.");
    let count = tail.getUint16(eocd + 10, true);
    let size = tail.getUint32(eocd + 12, true);
    let start = tail.getUint32(eocd + 16, true);
    if (count === 0xffff || size === 0xffffffff || start === 0xffffffff) {
      const locator = eocd - 20;
      if (locator >= 0 && tail.getUint32(locator, true) === 0x07064b50) {
        const recordOffset = Number(tail.getBigUint64(locator + 8, true));
        const record = new DataView(await file.slice(recordOffset, recordOffset + 56).arrayBuffer());
        count = Number(record.getBigUint64(32, true));
        size = Number(record.getBigUint64(40, true));
        start = Number(record.getBigUint64(48, true));
      }
    }
    const directory = new DataView(await file.slice(start, start + size).arrayBuffer());
    const decoder = new TextDecoder();
    const entries = new Map();
    let offset = 0;
    for (let index = 0; index < count && offset + 46 <= directory.byteLength; index += 1) {
      if (directory.getUint32(offset, true) !== 0x02014b50) break;
      const method = directory.getUint16(offset + 10, true);
      let compressed = directory.getUint32(offset + 20, true);
      let uncompressed = directory.getUint32(offset + 24, true);
      const nameLength = directory.getUint16(offset + 28, true);
      const extraLength = directory.getUint16(offset + 30, true);
      const commentLength = directory.getUint16(offset + 32, true);
      let local = directory.getUint32(offset + 42, true);
      const name = decoder.decode(new Uint8Array(directory.buffer, directory.byteOffset + offset + 46, nameLength));
      let extra = offset + 46 + nameLength;
      const extraEnd = extra + extraLength;
      while (extra + 4 <= extraEnd) {
        const id = directory.getUint16(extra, true);
        const length = directory.getUint16(extra + 2, true);
        if (id === 0x0001) {
          let field = extra + 4;
          if (uncompressed === 0xffffffff) { uncompressed = Number(directory.getBigUint64(field, true)); field += 8; }
          if (compressed === 0xffffffff) { compressed = Number(directory.getBigUint64(field, true)); field += 8; }
          if (local === 0xffffffff) { local = Number(directory.getBigUint64(field, true)); }
        }
        extra += 4 + length;
      }
      entries.set(name, { method, compressed, uncompressed, local });
      offset += 46 + nameLength + extraLength + commentLength;
    }
    return new ZipReader(file, entries);
  }

  has(name) {
    return this.entries.has(name);
  }

  async read(name) {
    const entry = this.entries.get(name);
    if (!entry) return null;
    const header = new DataView(await this.file.slice(entry.local, entry.local + 30).arrayBuffer());
    if (header.getUint32(0, true) !== 0x04034b50) return null;
    const dataStart = entry.local + 30 + header.getUint16(26, true) + header.getUint16(28, true);
    const raw = this.file.slice(dataStart, dataStart + entry.compressed);
    if (entry.method === 0) return raw;
    if (entry.method !== 8) return null;
    const stream = raw.stream().pipeThrough(new DecompressionStream("deflate-raw"));
    return new Response(stream).blob();
  }
}
