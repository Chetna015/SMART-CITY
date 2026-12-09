/**
 * Lightweight zero-dependency JPEG EXIF GPS extractor.
 * Returns { lat, lng } in decimal degrees if embedded EXIF GPS tags exist, else null.
 */

function readUInt16(buf, offset, littleEndian) {
  return littleEndian ? buf.readUInt16LE(offset) : buf.readUInt16BE(offset);
}

function readUInt32(buf, offset, littleEndian) {
  return littleEndian ? buf.readUInt32LE(offset) : buf.readUInt32BE(offset);
}

function readRational(buf, offset, littleEndian) {
  if (offset + 8 > buf.length) return 0;
  const num = readUInt32(buf, offset, littleEndian);
  const den = readUInt32(buf, offset + 4, littleEndian);
  return den === 0 ? 0 : num / den;
}

function dmsToDecimal(dms, ref) {
  if (!Array.isArray(dms) || dms.length < 3) return null;
  let dec = dms[0] + dms[1] / 60 + dms[2] / 3600;
  if (!Number.isFinite(dec)) return null;
  if (ref === 'S' || ref === 'W') dec = -dec;
  return dec;
}

export function extractExifGps(buffer) {
  try {
    if (!Buffer.isBuffer(buffer) || buffer.length < 12) return null;
    // Check JPEG SOI marker 0xFFD8
    if (buffer[0] !== 0xff || buffer[1] !== 0xd8) return null;

    let offset = 2;
    while (offset + 4 <= buffer.length) {
      if (buffer[offset] !== 0xff) break;
      const marker = buffer[offset + 1];
      if (marker === 0xda || marker === 0xd9) break; // SOS / EOI
      const segLength = buffer.readUInt16BE(offset + 2);
      if (segLength < 2 || offset + 2 + segLength > buffer.length) break;

      // APP1 (0xE1) starting with "Exif\0\0"
      if (
        marker === 0xe1 &&
        segLength >= 14 &&
        buffer.toString('ascii', offset + 4, offset + 10) === 'Exif\0\0'
      ) {
        const tiffStart = offset + 10;
        const endianMark = buffer.toString('ascii', tiffStart, tiffStart + 2);
        const littleEndian = endianMark === 'II';
        if (!littleEndian && endianMark !== 'MM') return null;

        const firstIfdOffset = readUInt32(buffer, tiffStart + 4, littleEndian);
        const ifd0 = tiffStart + firstIfdOffset;
        if (ifd0 + 2 > buffer.length) return null;

        const numEntries = readUInt16(buffer, ifd0, littleEndian);
        let gpsIfdOffset = null;

        for (let i = 0; i < numEntries; i++) {
          const entryOffset = ifd0 + 2 + i * 12;
          if (entryOffset + 12 > buffer.length) break;
          const tag = readUInt16(buffer, entryOffset, littleEndian);
          if (tag === 0x8825) {
            gpsIfdOffset = tiffStart + readUInt32(buffer, entryOffset + 8, littleEndian);
            break;
          }
        }

        if (!gpsIfdOffset || gpsIfdOffset + 2 > buffer.length) return null;

        const gpsEntries = readUInt16(buffer, gpsIfdOffset, littleEndian);
        let latRef = 'N';
        let lngRef = 'E';
        let latDms = null;
        let lngDms = null;

        for (let i = 0; i < gpsEntries; i++) {
          const entry = gpsIfdOffset + 2 + i * 12;
          if (entry + 12 > buffer.length) break;
          const tag = readUInt16(buffer, entry, littleEndian);
          const count = readUInt32(buffer, entry + 4, littleEndian);
          const valOffset = tiffStart + readUInt32(buffer, entry + 8, littleEndian);

          if (tag === 0x0001) {
            latRef = String.fromCharCode(buffer[entry + 8] || 78);
          } else if (tag === 0x0003) {
            lngRef = String.fromCharCode(buffer[entry + 8] || 69);
          } else if (tag === 0x0002 && count >= 3) {
            latDms = [
              readRational(buffer, valOffset, littleEndian),
              readRational(buffer, valOffset + 8, littleEndian),
              readRational(buffer, valOffset + 16, littleEndian)
            ];
          } else if (tag === 0x0004 && count >= 3) {
            lngDms = [
              readRational(buffer, valOffset, littleEndian),
              readRational(buffer, valOffset + 8, littleEndian),
              readRational(buffer, valOffset + 16, littleEndian)
            ];
          }
        }

        const lat = dmsToDecimal(latDms, latRef);
        const lng = dmsToDecimal(lngDms, lngRef);
        if (lat !== null && lng !== null && (Math.abs(lat) > 0.001 || Math.abs(lng) > 0.001)) {
          return { lat, lng };
        }
        return null;
      }

      offset += 2 + segLength;
    }
    return null;
  } catch {
    return null;
  }
}
