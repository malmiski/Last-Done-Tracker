/**
 * Reading the capture date out of a photo.
 *
 * Three ways in, because platforms and image formats differ:
 *
 *  - `exifDateFromTags` takes the already-parsed tag object that
 *    expo-image-picker returns on native when asked for `exif: true`.
 *  - `readExifDate` parses embedded date metadata straight from the image file
 *    header (JPEG EXIF, PNG eXIf / Creation Time / tIME, WebP EXIF), which web
 *    needs because the web picker hands back a blob URL and no tag object.
 *  - `resolveCaptureDate` tries EXIF tags first, then embedded header metadata,
 *    and finally falls back to the source file's creation date when no metadata
 *    is present (such as screenshots or re-encoded images).
 *
 * Only the header is ever needed. Metadata lives near the front of the file,
 * so the caller reads the first block of bytes and nothing else — we are never
 * holding a photo in memory to find out when it was taken.
 *
 * Note on time zones: an EXIF timestamp is wall-clock time with no zone, which
 * is exactly what the entry's start and end fields are too. So it is parsed as
 * local time and the (optional, rarely present) OffsetTime tags are ignored.
 * Applying an offset would shift a photo taken at 3pm to some other hour, which
 * is not what anyone means by "when was this taken".
 */

/** ASCII, the only EXIF value type these tags use. */
const TYPE_ASCII = 2;

const TAG_DATE_TIME = 0x0132; // IFD0: last modified, the weakest signal
const TAG_EXIF_IFD_POINTER = 0x8769;
const TAG_DATE_TIME_ORIGINAL = 0x9003; // when the shutter fired
const TAG_DATE_TIME_DIGITIZED = 0x9004; // when it became a file

/** Preference order: the closest thing to "when the photo was taken" first. */
const DATE_TAGS = [TAG_DATE_TIME_ORIGINAL, TAG_DATE_TIME_DIGITIZED, TAG_DATE_TIME];

const u16 = (bytes: Uint8Array, offset: number, littleEndian: boolean): number =>
  littleEndian
    ? bytes[offset] | (bytes[offset + 1] << 8)
    : (bytes[offset] << 8) | bytes[offset + 1];

const u32 = (bytes: Uint8Array, offset: number, littleEndian: boolean): number =>
  littleEndian
    ? (bytes[offset] |
        (bytes[offset + 1] << 8) |
        (bytes[offset + 2] << 16)) +
      bytes[offset + 3] * 0x1000000
    : bytes[offset] * 0x1000000 +
      ((bytes[offset + 1] << 16) | (bytes[offset + 2] << 8) | bytes[offset + 3]);

/**
 * Parse a millisecond epoch timestamp into a valid Date, rejecting missing,
 * zero/negative, non-finite, or pre-1900 values.
 */
export const parseTimestamp = (ms?: number | null): Date | null => {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms <= 0) return null;
  const date = new Date(ms);
  if (Number.isNaN(date.getTime()) || date.getFullYear() < 1900) return null;
  return date;
};

/**
 * Parse an EXIF timestamp, "YYYY:MM:DD HH:MM:SS".
 *
 * Rejects the all-zero stamp cameras write when their clock has never been
 * set, and anything before 1900, which in practice means a corrupt field
 * rather than a genuinely old photograph.
 */
export const parseExifDateString = (value?: string | null): Date | null => {
  if (typeof value !== 'string') return null;

  const match = /^(\d{4})[:\-.](\d{2})[:\-.](\d{2})[ T](\d{2}):(\d{2}):(\d{2})/.exec(value.trim());
  if (!match) return null;

  const [, year, month, day, hour, minute, second] = match.map(Number) as unknown as number[];
  if (month < 1 || month > 12 || day < 1 || day > 31) return null;
  if (hour > 23 || minute > 59 || second > 59) return null;

  const date = new Date(year, month - 1, day, hour, minute, second);
  if (Number.isNaN(date.getTime()) || date.getFullYear() < 1900) return null;
  // Guards against dates that rolled over, e.g. February 31st.
  if (date.getMonth() !== month - 1 || date.getDate() !== day) return null;

  return date;
};

/**
 * Parse a general metadata timestamp (EXIF-style, ISO 8601, RFC 2822, etc.).
 * Requires a 4-digit year and a time component so bare numbers or ambiguous
 * date-only strings are rejected.
 */
const parseMetadataDateString = (value?: string | null): Date | null => {
  const exifParsed = parseExifDateString(value);
  if (exifParsed) return exifParsed;

  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!/\d{4}/.test(trimmed) || !/\d{1,2}:\d{2}/.test(trimmed)) return null;
  if (/\b0000\b/.test(trimmed)) return null;

  const date = new Date(trimmed);
  if (Number.isNaN(date.getTime()) || date.getFullYear() < 1900) return null;
  return date;
};

/**
 * Pull a date out of a parsed tag object.
 *
 * Shapes differ by platform and picker version: iOS tends to give a flat
 * object, Android nests the EXIF sub-IFD under its own key. Both are checked
 * rather than guessing which one this build produces.
 */
export const exifDateFromTags = (exif?: Record<string, any> | null): Date | null => {
  if (!exif || typeof exif !== 'object') return null;

  const nested = [
    exif,
    exif['{Exif}'],
    exif['{TIFF}'],
    exif['{PNG}'],
    exif.Exif,
    exif.exif,
  ].filter(
    (candidate): candidate is Record<string, any> =>
      !!candidate && typeof candidate === 'object',
  );

  for (const name of ['DateTimeOriginal', 'DateTimeDigitized', 'DateTime']) {
    for (const source of nested) {
      const parsed = parseExifDateString(source[name]);
      if (parsed) return parsed;
    }
  }

  for (const name of ['CreateDate', 'CreationTime']) {
    for (const source of nested) {
      const parsed = parseMetadataDateString(source[name]);
      if (parsed) return parsed;
    }
  }

  return null;
};

/**
 * Locate the TIFF block inside a JPEG's APP1 segment.
 *
 * Walks the marker chain rather than searching for the "Exif" string, so a
 * file whose pixel data happens to contain those bytes cannot be misread.
 * Stops at the start of scan: everything after that is compressed image data.
 */
const findTiffBlock = (bytes: Uint8Array): Uint8Array | null => {
  if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) return null;

  let offset = 2;
  while (offset + 4 <= bytes.length) {
    if (bytes[offset] !== 0xff) return null; // Lost the marker chain.

    const marker = bytes[offset + 1];
    // Standalone markers carry no payload.
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd9)) {
      offset += 2;
      continue;
    }
    if (marker === 0xda) return null; // Start of scan — no metadata beyond here.

    const length = u16(bytes, offset + 2, false);
    if (length < 2) return null;

    const payload = offset + 4;
    const next = offset + 2 + length;

    if (
      marker === 0xe1 &&
      payload + 6 <= bytes.length &&
      bytes[payload] === 0x45 && // E
      bytes[payload + 1] === 0x78 && // x
      bytes[payload + 2] === 0x69 && // i
      bytes[payload + 3] === 0x66 && // f
      bytes[payload + 4] === 0x00
    ) {
      // A header-only read can truncate the segment; take what is there.
      return bytes.subarray(payload + 6, Math.min(next, bytes.length));
    }

    offset = next;
  }

  return null;
};

const readAscii = (
  tiff: Uint8Array,
  entryOffset: number,
  littleEndian: boolean,
): string | null => {
  if (u16(tiff, entryOffset + 2, littleEndian) !== TYPE_ASCII) return null;

  const count = u32(tiff, entryOffset + 4, littleEndian);
  // A timestamp is 20 bytes. Anything much larger is not one of our tags.
  if (count === 0 || count > 64) return null;

  // Values of four bytes or fewer are stored inline in the entry itself.
  const valueOffset =
    count <= 4 ? entryOffset + 8 : u32(tiff, entryOffset + 8, littleEndian);
  if (valueOffset < 0 || valueOffset + count > tiff.length) return null;

  let out = '';
  for (let i = 0; i < count; i++) {
    const code = tiff[valueOffset + i];
    if (code === 0) break;
    out += String.fromCharCode(code);
  }
  return out;
};

/** Cap on IFD entries and on how deep sub-IFD pointers are followed. */
const MAX_IFD_ENTRIES = 512;
const MAX_IFD_DEPTH = 2;

const scanIfd = (
  tiff: Uint8Array,
  ifdOffset: number,
  littleEndian: boolean,
  found: Map<number, string>,
  depth: number,
): void => {
  if (depth > MAX_IFD_DEPTH) return;
  if (ifdOffset < 0 || ifdOffset + 2 > tiff.length) return;

  const entries = u16(tiff, ifdOffset, littleEndian);
  if (entries > MAX_IFD_ENTRIES) return; // Corrupt rather than enormous.

  for (let i = 0; i < entries; i++) {
    const entry = ifdOffset + 2 + i * 12;
    if (entry + 12 > tiff.length) return;

    const tag = u16(tiff, entry, littleEndian);

    if (tag === TAG_EXIF_IFD_POINTER) {
      const sub = u32(tiff, entry + 8, littleEndian);
      if (sub > 0 && sub < tiff.length) scanIfd(tiff, sub, littleEndian, found, depth + 1);
      continue;
    }

    if (DATE_TAGS.includes(tag) && !found.has(tag)) {
      const value = readAscii(tiff, entry, littleEndian);
      if (value) found.set(tag, value);
    }
  }
};

const decodeLatin1 = (bytes: Uint8Array): string => {
  let out = '';
  for (let i = 0; i < bytes.length; i++) {
    out += String.fromCharCode(bytes[i]);
  }
  return out;
};

const decodeUtf8 = (bytes: Uint8Array): string => {
  if (typeof TextDecoder !== 'undefined') {
    try {
      return new TextDecoder('utf-8', { fatal: false }).decode(bytes);
    } catch {
      // Fall back to byte-by-byte decoding if TextDecoder rejects options.
    }
  }
  return decodeLatin1(bytes);
};

const findZero = (bytes: Uint8Array, start: number, end: number): number => {
  for (let i = start; i < end; i++) {
    if (bytes[i] === 0) return i;
  }
  return -1;
};

const readTiffDate = (tiff?: Uint8Array | null): Date | null => {
  if (!tiff || tiff.length < 8) return null;

  const littleEndian = tiff[0] === 0x49 && tiff[1] === 0x49;
  const bigEndian = tiff[0] === 0x4d && tiff[1] === 0x4d;
  if (!littleEndian && !bigEndian) return null;
  if (u16(tiff, 2, littleEndian) !== 0x2a) return null;

  const ifd0 = u32(tiff, 4, littleEndian);
  if (ifd0 < 8 || ifd0 >= tiff.length) return null;

  const found = new Map<number, string>();
  try {
    scanIfd(tiff, ifd0, littleEndian, found, 0);
  } catch {
    // A malformed file must not take the import down with it.
    return null;
  }

  for (const tag of DATE_TAGS) {
    const parsed = parseExifDateString(found.get(tag));
    if (parsed) return parsed;
  }
  return null;
};

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

const readPngDate = (bytes: Uint8Array): Date | null => {
  if (bytes.length < 8) return null;
  for (let i = 0; i < PNG_SIGNATURE.length; i++) {
    if (bytes[i] !== PNG_SIGNATURE[i]) return null;
  }

  let creationTimeDate: Date | null = null;
  let timeChunkDate: Date | null = null;
  let offset = 8;

  while (offset + 12 <= bytes.length) {
    const length = u32(bytes, offset, false);
    if (length > 0x7fffffff) break;

    const type = String.fromCharCode(
      bytes[offset + 4],
      bytes[offset + 5],
      bytes[offset + 6],
      bytes[offset + 7],
    );
    const dataStart = offset + 8;
    const dataEnd = dataStart + length;

    if (type === 'IDAT' || type === 'IEND') break;

    if (type === 'eXIf') {
      const exifDate = readTiffDate(bytes.subarray(dataStart, Math.min(dataEnd, bytes.length)));
      if (exifDate) return exifDate;
    } else if (type === 'tEXt' && dataEnd <= bytes.length && !creationTimeDate) {
      const sep = findZero(bytes, dataStart, dataEnd);
      if (sep > dataStart) {
        const keyword = decodeLatin1(bytes.subarray(dataStart, sep)).toLowerCase();
        if (keyword === 'creation time') {
          const parsed = parseMetadataDateString(decodeLatin1(bytes.subarray(sep + 1, dataEnd)));
          if (parsed) creationTimeDate = parsed;
        }
      }
    } else if (type === 'iTXt' && dataEnd <= bytes.length && !creationTimeDate) {
      const sep = findZero(bytes, dataStart, dataEnd);
      if (sep > dataStart && sep + 2 < dataEnd) {
        const keyword = decodeLatin1(bytes.subarray(dataStart, sep)).toLowerCase();
        const compressionFlag = bytes[sep + 1];
        if (keyword === 'creation time' && compressionFlag === 0) {
          const langEnd = findZero(bytes, sep + 3, dataEnd);
          if (langEnd !== -1) {
            const transEnd = findZero(bytes, langEnd + 1, dataEnd);
            if (transEnd !== -1) {
              const text = decodeUtf8(bytes.subarray(transEnd + 1, dataEnd));
              const parsed = parseMetadataDateString(text);
              if (parsed) creationTimeDate = parsed;
            }
          }
        }
      }
    } else if (type === 'tIME' && length === 7 && dataEnd <= bytes.length && !timeChunkDate) {
      const year = u16(bytes, dataStart, false);
      const month = bytes[dataStart + 2];
      const day = bytes[dataStart + 3];
      const hour = bytes[dataStart + 4];
      const minute = bytes[dataStart + 5];
      const rawSecond = bytes[dataStart + 6];
      if (
        year >= 1900 &&
        month >= 1 &&
        month <= 12 &&
        day >= 1 &&
        day <= 31 &&
        hour <= 23 &&
        minute <= 59 &&
        rawSecond <= 60
      ) {
        const second = Math.min(rawSecond, 59);
        const date = new Date(Date.UTC(year, month - 1, day, hour, minute, second));
        if (
          !Number.isNaN(date.getTime()) &&
          date.getUTCMonth() === month - 1 &&
          date.getUTCDate() === day
        ) {
          timeChunkDate = date;
        }
      }
    }

    if (dataEnd > bytes.length) break;
    offset = dataEnd + 4;
  }

  return creationTimeDate ?? timeChunkDate ?? null;
};

const readWebpDate = (bytes: Uint8Array): Date | null => {
  if (
    bytes.length < 12 ||
    bytes[0] !== 0x52 || // R
    bytes[1] !== 0x49 || // I
    bytes[2] !== 0x46 || // F
    bytes[3] !== 0x46 || // F
    bytes[8] !== 0x57 || // W
    bytes[9] !== 0x45 || // E
    bytes[10] !== 0x42 || // B
    bytes[11] !== 0x50 // P
  ) {
    return null;
  }

  let offset = 12;
  while (offset + 8 <= bytes.length) {
    const fourcc = String.fromCharCode(
      bytes[offset],
      bytes[offset + 1],
      bytes[offset + 2],
      bytes[offset + 3],
    );
    const size = u32(bytes, offset + 4, true);
    const dataStart = offset + 8;
    const dataEnd = dataStart + size;

    if (fourcc === 'EXIF') {
      let payload = bytes.subarray(dataStart, Math.min(dataEnd, bytes.length));
      if (
        payload.length >= 6 &&
        payload[0] === 0x45 &&
        payload[1] === 0x78 &&
        payload[2] === 0x69 &&
        payload[3] === 0x66 &&
        payload[4] === 0x00 &&
        payload[5] === 0x00
      ) {
        payload = payload.subarray(6);
      }
      const parsed = readTiffDate(payload);
      if (parsed) return parsed;
    }

    const next = dataEnd + (size % 2);
    if (next <= offset || dataEnd > bytes.length) break;
    offset = next;
  }

  return null;
};

/**
 * Read the capture date straight from image header bytes (JPEG EXIF, PNG
 * eXIf / Creation Time / tIME, or WebP EXIF).
 *
 * Returns null when the image has no embedded date metadata (common for
 * screenshots and re-encoded images), allowing callers to decide whether to
 * fall back to a file creation timestamp.
 */
export const readExifDate = (bytes?: Uint8Array | null): Date | null => {
  if (!bytes || bytes.length < 12) return null;

  if (bytes[0] === 0xff && bytes[1] === 0xd8) {
    return readTiffDate(findTiffBlock(bytes));
  }

  return readPngDate(bytes) ?? readWebpDate(bytes);
};

export interface CaptureDateSources {
  exif?: Record<string, any> | null;
  readHeader?: () => Promise<Uint8Array | null>;
  readCreationDate?: () => Promise<Date | null>;
}

/**
 * Resolve an image's date in priority order:
 *  1. Parsed EXIF / metadata tags from the picker.
 *  2. Embedded header metadata (JPEG EXIF, PNG eXIf / Creation Time / tIME, WebP EXIF).
 *  3. Source file creation date fallback when no metadata is present.
 */
export const resolveCaptureDate = async (
  sources: CaptureDateSources,
): Promise<Date | null> => {
  try {
    const fromTags = exifDateFromTags(sources.exif);
    if (fromTags) return fromTags;
  } catch {
    // Ignore malformed EXIF objects and continue to fallbacks.
  }

  try {
    const header = sources.readHeader ? await sources.readHeader() : null;
    const fromHeader = readExifDate(header);
    if (fromHeader) return fromHeader;
  } catch {
    // Ignore header read failures and continue to file creation date fallback.
  }

  try {
    return sources.readCreationDate ? await sources.readCreationDate() : null;
  } catch {
    return null;
  }
};

export interface CaptureRange {
  start: Date;
  end: Date;
}

/**
 * Collapse a batch of capture dates into the span they cover.
 *
 * Earliest becomes the start and latest the end, which for a series of photos
 * of one activity is the closest thing to when it began and ended. A single
 * photo gives a zero-length span, and that is the honest answer.
 */
export const captureRange = (dates: (Date | null | undefined)[]): CaptureRange | null => {
  const times = dates
    .filter((date): date is Date => date instanceof Date && !Number.isNaN(date.getTime()))
    .map(date => date.getTime());

  if (times.length === 0) return null;

  return {
    start: new Date(Math.min(...times)),
    end: new Date(Math.max(...times)),
  };
};
