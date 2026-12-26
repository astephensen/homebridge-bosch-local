'use strict';

const zlib = require('zlib');

const MAX_FILE = 64 * 1024 * 1024;

/** The files in a zip, as a Map of name to Buffer. */
function readZip(zip) {
  const damaged = () => new Error('the zip file is damaged or is not a zip');
  // The directory at the end is the reliable list: a zip written as a stream
  // leaves the sizes out of the header in front of each file.
  let end = zip.length - 22;
  while (end >= 0 && zip.readUInt32LE(end) !== 0x06054b50) end -= 1;
  if (end < 0) throw damaged();
  const files = new Map();
  let at = zip.readUInt32LE(end + 16);
  try {
    for (let count = zip.readUInt16LE(end + 10); count > 0; count -= 1) {
      if (zip.readUInt32LE(at) !== 0x02014b50) throw damaged();
      const method = zip.readUInt16LE(at + 10);
      const size = zip.readUInt32LE(at + 20);
      const nameLength = zip.readUInt16LE(at + 28);
      const local = zip.readUInt32LE(at + 42);
      const name = zip.toString('utf8', at + 46, at + 46 + nameLength);
      const start = local + 30 + zip.readUInt16LE(local + 26) + zip.readUInt16LE(local + 28);
      const data = zip.subarray(start, start + size);
      if (!name.endsWith('/')) {
        if (method !== 0 && method !== 8) throw new Error(`"${name}" is packed in a way this plugin can't read`);
        files.set(name, method === 0 ? Buffer.from(data) : zlib.inflateRawSync(data, { maxOutputLength: MAX_FILE }));
      }
      at += 46 + nameLength + zip.readUInt16LE(at + 30) + zip.readUInt16LE(at + 32);
    }
  } catch (error) {
    if (error instanceof RangeError || String(error.code).startsWith('Z_')) throw damaged();
    throw error;
  }
  return files;
}

module.exports = { readZip };
