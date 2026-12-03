import {
  captureRange,
  exifDateFromTags,
  parseExifDateString,
  parseTimestamp,
  readExifDate,
  resolveCaptureDate,
} from './exifDate';

/**
 * Build a real EXIF-carrying JPEG rather than a convenient stand-in, so the
 * parser is tested against the layout it will actually meet: offsets relative
 * to the TIFF header, values stored out of line, and a sub-IFD pointer.
 */
const asciiBytes = (value: string): number[] => [...value].map(c => c.charCodeAt(0)).concat(0);

const buildTiff = ({
  original,
  digitized,
  modified,
  littleEndian = true,
}: {
  original?: string;
  digitized?: string;
  modified?: string;
  littleEndian?: boolean;
}): number[] => {
  const ifd0 = modified ? [{ tag: 0x0132, value: modified }] : [];
  const exif = [
    ...(original ? [{ tag: 0x9003, value: original }] : []),
    ...(digitized ? [{ tag: 0x9004, value: digitized }] : []),
  ];
  const hasExifIfd = exif.length > 0;

  const ifd0Count = ifd0.length + (hasExifIfd ? 1 : 0);
  const ifd0Size = 2 + ifd0Count * 12 + 4;
  const exifIfdOffset = 8 + ifd0Size;
  const exifIfdSize = hasExifIfd ? 2 + exif.length * 12 + 4 : 0;

  // Strings live after both directories.
  let cursor = exifIfdOffset + exifIfdSize;
  const data: number[] = [];
  const place = (value: string) => {
    const bytes = asciiBytes(value);
    const offset = cursor;
    data.push(...bytes);
    cursor += bytes.length;
    return { offset, count: bytes.length };
  };

  const ifd0Placed = ifd0.map(entry => ({ ...entry, ...place(entry.value) }));
  const exifPlaced = exif.map(entry => ({ ...entry, ...place(entry.value) }));

  const out: number[] = [];
  const put16 = (n: number) =>
    out.push(...(littleEndian ? [n & 0xff, (n >> 8) & 0xff] : [(n >> 8) & 0xff, n & 0xff]));
  const put32 = (n: number) => {
    const bytes = [n & 0xff, (n >>> 8) & 0xff, (n >>> 16) & 0xff, (n >>> 24) & 0xff];
    out.push(...(littleEndian ? bytes : bytes.reverse()));
  };

  // TIFF header.
  out.push(littleEndian ? 0x49 : 0x4d, littleEndian ? 0x49 : 0x4d);
  put16(0x2a);
  put32(8);

  const putEntry = (tag: number, count: number, offset: number) => {
    put16(tag);
    put16(2); // ASCII
    put32(count);
    put32(offset);
  };

  put16(ifd0Count);
  ifd0Placed.forEach(entry => putEntry(entry.tag, entry.count, entry.offset));
  if (hasExifIfd) {
    put16(0x8769);
    put16(4); // LONG
    put32(1);
    put32(exifIfdOffset);
  }
  put32(0); // No next IFD.

  if (hasExifIfd) {
    put16(exif.length);
    exifPlaced.forEach(entry => putEntry(entry.tag, entry.count, entry.offset));
    put32(0);
  }

  out.push(...data);
  return out;
};

const buildJpeg = (
  tiff: number[] | null,
  { withJfif = true }: { withJfif?: boolean } = {},
): Uint8Array => {
  const out: number[] = [0xff, 0xd8];

  // A JFIF segment ahead of the EXIF one, because real files have several
  // segments and the parser has to walk past them rather than search.
  if (withJfif) {
    const jfif = [...asciiBytes('JFIF'), 1, 2, 0, 0, 1, 0, 1, 0, 0];
    out.push(0xff, 0xe0, ((jfif.length + 2) >> 8) & 0xff, (jfif.length + 2) & 0xff, ...jfif);
  }

  if (tiff) {
    const payload = [...asciiBytes('Exif').slice(0, 4), 0x00, 0x00, ...tiff];
    out.push(0xff, 0xe1, ((payload.length + 2) >> 8) & 0xff, (payload.length + 2) & 0xff, ...payload);
  }

  // Start of scan, then a little "image data".
  out.push(0xff, 0xda, 0x00, 0x08, 0, 1, 0, 0, 0, 0, 0x12, 0x34);
  return new Uint8Array(out);
};

describe('parseExifDateString', () => {
  it('parses the standard EXIF format as local time', () => {
    const parsed = parseExifDateString('2026:07:26 17:30:19')!;
    expect(parsed.getFullYear()).toBe(2026);
    expect(parsed.getMonth()).toBe(6);
    expect(parsed.getDate()).toBe(26);
    expect(parsed.getHours()).toBe(17);
    expect(parsed.getMinutes()).toBe(30);
    expect(parsed.getSeconds()).toBe(19);
  });

  it('rejects the unset-clock stamp cameras write', () => {
    expect(parseExifDateString('0000:00:00 00:00:00')).toBeNull();
  });

  it('rejects a date that does not exist rather than rolling it over', () => {
    // Date() would happily turn this into March 3rd.
    expect(parseExifDateString('2026:02:31 10:00:00')).toBeNull();
  });

  it('rejects nonsense without throwing', () => {
    expect(parseExifDateString(undefined)).toBeNull();
    expect(parseExifDateString('')).toBeNull();
    expect(parseExifDateString('yesterday')).toBeNull();
    expect(parseExifDateString('2026:07:26')).toBeNull();
    expect(parseExifDateString('2026:07:26 99:00:00')).toBeNull();
  });
});

describe('readExifDate', () => {
  it('reads DateTimeOriginal from a little-endian file', () => {
    const jpeg = buildJpeg(buildTiff({ original: '2026:07:26 17:30:19' }));
    expect(readExifDate(jpeg)).toEqual(new Date(2026, 6, 26, 17, 30, 19));
  });

  it('reads DateTimeOriginal from a big-endian file', () => {
    const jpeg = buildJpeg(buildTiff({ original: '2026:07:26 17:30:19', littleEndian: false }));
    expect(readExifDate(jpeg)).toEqual(new Date(2026, 6, 26, 17, 30, 19));
  });

  it('prefers when the shutter fired over when the file was written', () => {
    const jpeg = buildJpeg(
      buildTiff({
        original: '2026:07:26 17:30:19',
        digitized: '2026:07:27 09:00:00',
        modified: '2026:08:01 12:00:00',
      }),
    );
    expect(readExifDate(jpeg)).toEqual(new Date(2026, 6, 26, 17, 30, 19));
  });

  it('falls back through digitized to modified', () => {
    expect(readExifDate(buildJpeg(buildTiff({ digitized: '2026:07:27 09:00:00' })))).toEqual(
      new Date(2026, 6, 27, 9, 0, 0),
    );
    expect(readExifDate(buildJpeg(buildTiff({ modified: '2026:08:01 12:00:00' })))).toEqual(
      new Date(2026, 7, 1, 12, 0, 0),
    );
  });

  it('returns null for a JPEG with no EXIF, which is most screenshots', () => {
    expect(readExifDate(buildJpeg(null))).toBeNull();
  });

  it('returns null for formats that are not JPEG', () => {
    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, ...new Array(40).fill(0)]);
    expect(readExifDate(png)).toBeNull();
    expect(readExifDate(new Uint8Array([1, 2, 3]))).toBeNull();
    expect(readExifDate(null)).toBeNull();
  });

  it('does not mistake pixel data that spells Exif for a real segment', () => {
    // The marker walk stops at start-of-scan, so this is never even examined.
    const jpeg = buildJpeg(null);
    const withDecoy = new Uint8Array([...jpeg, ...asciiBytes('Exif'), 0, 0, ...buildTiff({ original: '1999:01:01 00:00:00' })]);
    expect(readExifDate(withDecoy)).toBeNull();
  });

  it('survives a truncated header read instead of throwing', () => {
    const jpeg = buildJpeg(buildTiff({ original: '2026:07:26 17:30:19' }));
    for (const cut of [12, 20, 32, 48]) {
      expect(() => readExifDate(jpeg.subarray(0, cut))).not.toThrow();
    }
  });

  it('survives a corrupt IFD offset', () => {
    const jpeg = buildJpeg(buildTiff({ original: '2026:07:26 17:30:19' }));
    const corrupt = new Uint8Array(jpeg);
    // The IFD0 offset sits four bytes into the TIFF block.
    const tiffStart = corrupt.indexOf(0x45, 2) + 6; // after "Exif\0\0"
    corrupt[tiffStart + 4] = 0xff;
    corrupt[tiffStart + 5] = 0xff;
    expect(readExifDate(corrupt)).toBeNull();
  });
});

describe('exifDateFromTags', () => {
  it('reads a flat tag object', () => {
    expect(exifDateFromTags({ DateTimeOriginal: '2026:07:26 17:30:19' })).toEqual(
      new Date(2026, 6, 26, 17, 30, 19),
    );
  });

  it('reads a nested sub-IFD object', () => {
    expect(exifDateFromTags({ '{Exif}': { DateTimeOriginal: '2026:07:26 17:30:19' } })).toEqual(
      new Date(2026, 6, 26, 17, 30, 19),
    );
  });

  it('prefers the original over the others wherever they sit', () => {
    expect(
      exifDateFromTags({
        DateTime: '2026:08:01 12:00:00',
        Exif: { DateTimeOriginal: '2026:07:26 17:30:19' },
      }),
    ).toEqual(new Date(2026, 6, 26, 17, 30, 19));
  });

  it('returns null for missing or unusable tags', () => {
    expect(exifDateFromTags(null)).toBeNull();
    expect(exifDateFromTags(undefined)).toBeNull();
    expect(exifDateFromTags({})).toBeNull();
    expect(exifDateFromTags({ DateTimeOriginal: '0000:00:00 00:00:00' })).toBeNull();
    expect(exifDateFromTags({ Orientation: 1 })).toBeNull();
  });
});

describe('captureRange', () => {
  it('spans earliest to latest', () => {
    const range = captureRange([
      new Date(2026, 6, 26, 18, 0, 0),
      new Date(2026, 6, 26, 17, 0, 0),
      new Date(2026, 6, 26, 19, 30, 0),
    ])!;
    expect(range.start).toEqual(new Date(2026, 6, 26, 17, 0, 0));
    expect(range.end).toEqual(new Date(2026, 6, 26, 19, 30, 0));
  });

  it('gives a zero-length span for a single photo', () => {
    const only = new Date(2026, 6, 26, 17, 0, 0);
    expect(captureRange([only])).toEqual({ start: only, end: only });
  });

  it('ignores photos with no date and reports nothing when none have one', () => {
    const only = new Date(2026, 6, 26, 17, 0, 0);
    expect(captureRange([null, only, undefined])).toEqual({ start: only, end: only });
    expect(captureRange([])).toBeNull();
    expect(captureRange([null, undefined])).toBeNull();
    expect(captureRange([new Date('nonsense')])).toBeNull();
  });
});

const strBytes = (value: string): number[] => [...value].map(c => c.charCodeAt(0));

const pngChunk = (type: string, data: number[]): number[] => {
  const len = data.length;
  return [
    (len >>> 24) & 0xff,
    (len >>> 16) & 0xff,
    (len >>> 8) & 0xff,
    len & 0xff,
    ...strBytes(type),
    ...data,
    0,
    0,
    0,
    0,
  ];
};

const buildPng = (chunks: { type: string; data: number[] }[]): Uint8Array => {
  const out: number[] = [
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
    ...pngChunk('IHDR', new Array(13).fill(0)),
  ];
  chunks.forEach(chunk => out.push(...pngChunk(chunk.type, chunk.data)));
  out.push(...pngChunk('IEND', []));
  return new Uint8Array(out);
};

const buildPngTime = (
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  second: number,
): number[] => [(year >> 8) & 0xff, year & 0xff, month, day, hour, minute, second];

const buildWebp = (chunks: { fourcc: string; data: number[] }[]): Uint8Array => {
  const body: number[] = [];
  for (const chunk of chunks) {
    const size = chunk.data.length;
    body.push(
      ...strBytes(chunk.fourcc),
      size & 0xff,
      (size >>> 8) & 0xff,
      (size >>> 16) & 0xff,
      (size >>> 24) & 0xff,
      ...chunk.data,
    );
    if (size % 2 === 1) body.push(0);
  }
  const riffSize = 4 + body.length;
  return new Uint8Array([
    ...strBytes('RIFF'),
    riffSize & 0xff,
    (riffSize >>> 8) & 0xff,
    (riffSize >>> 16) & 0xff,
    (riffSize >>> 24) & 0xff,
    ...strBytes('WEBP'),
    ...body,
  ]);
};

describe('parseTimestamp', () => {
  it('parses valid millisecond timestamps', () => {
    const ms = new Date(2026, 6, 26, 17, 30, 19).getTime();
    expect(parseTimestamp(ms)).toEqual(new Date(ms));
  });

  it('rejects missing, zero, negative, non-finite, and pre-1900 timestamps', () => {
    expect(parseTimestamp(null)).toBeNull();
    expect(parseTimestamp(undefined)).toBeNull();
    expect(parseTimestamp(0)).toBeNull();
    expect(parseTimestamp(-1000)).toBeNull();
    expect(parseTimestamp(Number.NaN)).toBeNull();
    expect(parseTimestamp(Number.POSITIVE_INFINITY)).toBeNull();
    expect(parseTimestamp(new Date(1899, 11, 31).getTime())).toBeNull();
  });
});

describe('PNG and WebP header dates', () => {
  it('reads DateTimeOriginal from a PNG eXIf chunk', () => {
    const png = buildPng([{ type: 'eXIf', data: buildTiff({ original: '2026:07:26 17:30:19' }) }]);
    expect(readExifDate(png)).toEqual(new Date(2026, 6, 26, 17, 30, 19));
  });

  it('reads Creation Time from a PNG tEXt chunk (ISO 8601 and RFC 2822)', () => {
    const iso = '2026-07-26T17:30:19Z';
    const pngIso = buildPng([
      { type: 'tEXt', data: [...strBytes('Creation Time'), 0, ...strBytes(iso)] },
    ]);
    expect(readExifDate(pngIso)).toEqual(new Date(iso));

    const rfc = 'Sun, 26 Jul 2026 17:30:19 GMT';
    const pngRfc = buildPng([
      { type: 'tEXt', data: [...strBytes('Creation Time'), 0, ...strBytes(rfc)] },
    ]);
    expect(readExifDate(pngRfc)).toEqual(new Date(rfc));
  });

  it('reads Creation Time from an uncompressed PNG iTXt chunk', () => {
    const iso = '2026-07-26T18:15:00Z';
    const png = buildPng([
      {
        type: 'iTXt',
        data: [
          ...strBytes('Creation Time'),
          0,
          0, // compressionFlag = 0
          0, // compressionMethod = 0
          0, // empty languageTag
          0, // empty translatedKeyword
          ...strBytes(iso),
        ],
      },
    ]);
    expect(readExifDate(png)).toEqual(new Date(iso));
  });

  it('reads UTC timestamp from a PNG tIME chunk', () => {
    const png = buildPng([{ type: 'tIME', data: buildPngTime(2026, 7, 26, 17, 30, 19) }]);
    expect(readExifDate(png)).toEqual(new Date(Date.UTC(2026, 6, 26, 17, 30, 19)));
  });

  it('prefers PNG eXIf over Creation Time, and Creation Time over tIME', () => {
    const pngExifFirst = buildPng([
      { type: 'tIME', data: buildPngTime(2026, 1, 1, 0, 0, 0) },
      { type: 'tEXt', data: [...strBytes('Creation Time'), 0, ...strBytes('2026-02-02T10:00:00Z')] },
      { type: 'eXIf', data: buildTiff({ original: '2026:07:26 17:30:19' }) },
    ]);
    expect(readExifDate(pngExifFirst)).toEqual(new Date(2026, 6, 26, 17, 30, 19));

    const pngTextOverTime = buildPng([
      { type: 'tIME', data: buildPngTime(2026, 1, 1, 0, 0, 0) },
      { type: 'tEXt', data: [...strBytes('Creation Time'), 0, ...strBytes('2026-02-02T10:00:00Z')] },
    ]);
    expect(readExifDate(pngTextOverTime)).toEqual(new Date('2026-02-02T10:00:00Z'));
  });

  it('returns null without throwing on truncated or corrupt PNGs', () => {
    const png = buildPng([{ type: 'eXIf', data: buildTiff({ original: '2026:07:26 17:30:19' }) }]);
    for (const cut of [10, 16, 24, 38]) {
      expect(() => readExifDate(png.subarray(0, cut))).not.toThrow();
    }
    expect(readExifDate(png.subarray(0, 16))).toBeNull();
  });

  it('reads EXIF from a WebP EXIF chunk (raw TIFF and Exif-prefixed)', () => {
    const rawWebp = buildWebp([{ fourcc: 'EXIF', data: buildTiff({ original: '2026:07:26 17:30:19' }) }]);
    expect(readExifDate(rawWebp)).toEqual(new Date(2026, 6, 26, 17, 30, 19));

    const prefixedWebp = buildWebp([
      {
        fourcc: 'EXIF',
        data: [...strBytes('Exif'), 0, 0, ...buildTiff({ original: '2026:07:26 17:30:19' })],
      },
    ]);
    expect(readExifDate(prefixedWebp)).toEqual(new Date(2026, 6, 26, 17, 30, 19));
  });
});

describe('exifDateFromTags metadata fallback', () => {
  it('reads {PNG} CreationTime and CreateDate when standard EXIF date tags are absent', () => {
    expect(exifDateFromTags({ '{PNG}': { CreationTime: '2026:07:26 17:30:19' } })).toEqual(
      new Date(2026, 6, 26, 17, 30, 19),
    );
    expect(exifDateFromTags({ CreateDate: '2026-07-26T17:30:19Z' })).toEqual(
      new Date('2026-07-26T17:30:19Z'),
    );
  });

  it('still prefers DateTimeOriginal over DateTimeDigitized, DateTime, and CreationTime', () => {
    expect(
      exifDateFromTags({
        CreationTime: '2026:08:02 12:00:00',
        DateTime: '2026:08:01 12:00:00',
        DateTimeDigitized: '2026:07:27 09:00:00',
        '{Exif}': { DateTimeOriginal: '2026:07:26 17:30:19' },
      }),
    ).toEqual(new Date(2026, 6, 26, 17, 30, 19));
  });
});

describe('resolveCaptureDate', () => {
  it('uses EXIF tags when present without reading header or creation date', async () => {
    const readHeader = jest.fn();
    const readCreationDate = jest.fn();

    const date = await resolveCaptureDate({
      exif: { DateTimeOriginal: '2026:07:26 17:30:19' },
      readHeader,
      readCreationDate,
    });

    expect(date).toEqual(new Date(2026, 6, 26, 17, 30, 19));
    expect(readHeader).not.toHaveBeenCalled();
    expect(readCreationDate).not.toHaveBeenCalled();
  });

  it('uses header metadata when EXIF tags are absent without calling creation date', async () => {
    const readCreationDate = jest.fn();
    const jpeg = buildJpeg(buildTiff({ original: '2026:07:26 17:30:19' }));

    const date = await resolveCaptureDate({
      exif: null,
      readHeader: async () => jpeg,
      readCreationDate,
    });

    expect(date).toEqual(new Date(2026, 6, 26, 17, 30, 19));
    expect(readCreationDate).not.toHaveBeenCalled();
  });

  it('falls back to creation date when EXIF tags and header have no date', async () => {
    const creationDate = new Date(2026, 6, 26, 19, 45, 0);
    const barePng = buildPng([]);

    const date = await resolveCaptureDate({
      exif: null,
      readHeader: async () => barePng,
      readCreationDate: async () => creationDate,
    });

    expect(date).toEqual(creationDate);
  });

  it('falls back to creation date if readHeader rejects', async () => {
    const creationDate = new Date(2026, 6, 26, 19, 45, 0);

    const date = await resolveCaptureDate({
      exif: undefined,
      readHeader: async () => {
        throw new Error('read failed');
      },
      readCreationDate: async () => creationDate,
    });

    expect(date).toEqual(creationDate);
  });

  it('returns null when all sources are absent or return null', async () => {
    expect(await resolveCaptureDate({})).toBeNull();
    expect(
      await resolveCaptureDate({
        exif: {},
        readHeader: async () => null,
        readCreationDate: async () => null,
      }),
    ).toBeNull();
  });

  it('combines EXIF photo dates and creation-date screenshots into a captureRange span', async () => {
    const photoTime = await resolveCaptureDate({
      exif: { DateTimeOriginal: '2026:07:26 17:00:00' },
      readHeader: async () => null,
      readCreationDate: async () => new Date(2026, 6, 26, 20, 0, 0),
    });
    const screenshotTime = await resolveCaptureDate({
      exif: null,
      readHeader: async () => buildPng([]),
      readCreationDate: async () => new Date(2026, 6, 26, 18, 30, 0),
    });

    expect(captureRange([photoTime, screenshotTime])).toEqual({
      start: new Date(2026, 6, 26, 17, 0, 0),
      end: new Date(2026, 6, 26, 18, 30, 0),
    });
  });
});
