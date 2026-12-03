import {
  CSV_HEADER,
  archiveNameFor,
  buildCsvRow,
  classifyImageValue,
  detectLayout,
  escapeCsv,
  formatDatePrefix,
  parseArchiveName,
  parseCsvLine,
  parseCsvRecords,
  parseCsvRow,
  recordImportedId,
  resolveAvailableImageId,
  stripDatePrefix,
} from './csvFormat';

describe('archive naming', () => {
  it('formats alphanumeric date prefix correctly with image index', () => {
    const date = new Date('2026-08-16T14:30:05.123Z');
    expect(formatDatePrefix(date)).toBe('20260816_143005_');
    expect(formatDatePrefix(date, 0)).toBe('20260816_143005_01_');
    expect(formatDatePrefix(date, 1)).toBe('20260816_143005_02_');
    expect(formatDatePrefix(undefined)).toBe('');
  });

  /**
   * Images are stored in the archive under their own id, which is what lets an
   * import write them back under the same id so every `img:<id>` in the CSV
   * resolves with no remapping table. Round-tripping is the whole contract.
   */
  it('round-trips a reference through its archive filename without date', () => {
    expect(archiveNameFor('img:abc123', 'full')).toBe('abc123.jpg');
    expect(archiveNameFor('img:abc123', 'thumb')).toBe('abc123_thumb.jpg');

    expect(parseArchiveName('images/abc123.jpg')).toEqual({ id: 'abc123', variant: 'full' });
    expect(parseArchiveName('images/abc123_thumb.jpg')).toEqual({ id: 'abc123', variant: 'thumb' });
  });

  it('includes alphanumeric date and image index prefix when startDate and index are provided', () => {
    const startDate = new Date('2026-08-16T14:30:05.000Z');
    expect(archiveNameFor('img:abc123', 'full', startDate, 0)).toBe('20260816_143005_01_abc123.jpg');
    expect(archiveNameFor('img:abc123', 'thumb', startDate, 0)).toBe('20260816_143005_01_abc123_thumb.jpg');
    expect(archiveNameFor('img:def456', 'full', startDate, 1)).toBe('20260816_143005_02_def456.jpg');

    expect(parseArchiveName('images/20260816_143005_01_abc123.jpg')).toEqual({
      id: '20260816_143005_01_abc123',
      variant: 'full',
    });
    expect(parseArchiveName('images/20260816_143005_01_abc123_thumb.jpg')).toEqual({
      id: '20260816_143005_01_abc123',
      variant: 'thumb',
    });
  });

  it('parses various image extensions and folder paths', () => {
    expect(parseArchiveName('photo1.png')).toEqual({ id: 'photo1', variant: 'full' });
    expect(parseArchiveName('photos/IMG_0001.JPEG')).toEqual({ id: 'IMG_0001', variant: 'full' });
    expect(parseArchiveName('images/sample_thumb.webp')).toEqual({ id: 'sample', variant: 'thumb' });
  });

  it('ignores non-image entries and hidden system files', () => {
    expect(archiveNameFor('data:image/jpeg;base64,AAAA', 'full')).toBeNull();
    expect(parseArchiveName('activities.db')).toBeNull();
    expect(parseArchiveName('data.csv')).toBeNull();
    expect(parseArchiveName('__MACOSX/._photo1.jpg')).toBeNull();
    expect(parseArchiveName('.DS_Store')).toBeNull();
    expect(parseArchiveName('notes.txt')).toBeNull();
  });
});

describe('CSV escaping', () => {
  it('quotes fields containing commas or quotes', () => {
    expect(escapeCsv('plain')).toBe('plain');
    expect(escapeCsv('has,comma')).toBe('"has,comma"');
    expect(escapeCsv('has"quote')).toBe('"has""quote"');
    expect(escapeCsv(undefined)).toBe('');
  });

  it('quotes fields containing newlines instead of flattening them', () => {
    expect(escapeCsv('line1\nline2')).toBe('"line1\nline2"');
    expect(escapeCsv('line1\r\nline2')).toBe('"line1\r\nline2"');
    expect(escapeCsv('line1\rline2')).toBe('"line1\rline2"');
  });

  it('parses quoted fields back out', () => {
    expect(parseCsvLine('a,"b,c",d')).toEqual(['a', 'b,c', 'd']);
    expect(parseCsvLine('a,"say ""hi""",c')).toEqual(['a', 'say "hi"', 'c']);
  });

  it('parses multiline records with embedded newlines, quotes, CRLF, and BOM', () => {
    const csv = '\uFEFFa,b,c\r\n1,"line1\nline2\n\n""quoted""",3\r\n\r\n4,5,\r\n';
    expect(parseCsvRecords(csv)).toEqual([
      ['a', 'b', 'c'],
      ['1', 'line1\nline2\n\n"quoted"', '3'],
      ['4', '5', ''],
    ]);
  });

  it('round-trips multiline notes through buildCsvRow, parseCsvRecords, and parseCsvRow', () => {
    const notes = 'Line 1\nLine 2, with "quotes"\n\nLine 4';
    const rowText = buildCsvRow({
      activityId: 'a1',
      activityName: 'Running',
      icon: 'run',
      entryId: 'e1',
      startDate: new Date('2023-01-01T12:00:00Z'),
      endDate: new Date('2023-01-01T12:30:00Z'),
      notes,
      imageRefs: ['img:abc123'],
      tags: [{ id: 't1', name: 'Cardio', color: '#FF0000' }],
    });
    const csv = `${CSV_HEADER}\r\n${rowText}\r\n`;

    const records = parseCsvRecords(csv);
    expect(records).toHaveLength(2);
    const layout = detectLayout(records[0])!;
    expect(layout).toEqual({
      hasIds: true,
      hasEndDate: true,
      hasTags: true,
      hasThumbnail: true,
    });
    const parsed = parseCsvRow(records[1], layout)!;
    expect(parsed.notes).toBe(notes);
    expect(parsed.tagDefinitions).toEqual([{ name: 'Cardio', color: '#FF0000' }]);
    expect(parsed.imageValues).toEqual(['20230101_120000_01_abc123.jpg']);
  });
});

describe('row building', () => {
  const base = {
    activityId: 'a1',
    activityName: 'Running',
    icon: 'run',
    entryId: 'e1',
    startDate: new Date('2023-01-01T12:00:00Z'),
    endDate: new Date('2023-01-01T12:30:00Z'),
    notes: 'Felt good',
    tags: [{ id: 't1', name: 'Cardio', color: '#FF0000' }],
  };

  it('writes filenames rather than image data with date and index prefix', () => {
    const row = buildCsvRow({ ...base, imageRefs: ['img:abc123'] });
    expect(row).toContain('20230101_120000_01_abc123.jpg');
    expect(row).toContain('20230101_120000_01_abc123_thumb.jpg');
    expect(row).not.toContain('img:');
    expect(row).toContain('Cardio:#FF0000');
  });

  it('passes legacy inline values through rather than dropping them', () => {
    // An unmigrated row must still export something usable, even if large.
    const row = buildCsvRow({ ...base, imageRefs: ['data:image/jpeg;base64,AAAA'] });
    expect(row).toContain('data:image/jpeg;base64,AAAA');
  });

  it('joins multiple images with a pipe', () => {
    const row = buildCsvRow({ ...base, imageRefs: ['img:a', 'img:b'] });
    expect(row).toContain('20230101_120000_01_a.jpg|20230101_120000_02_b.jpg');
  });

  it('uses first-seen metadata from refMap for shared images', () => {
    const refMap = new Map([
      ['img:a', { startDate: new Date('2022-05-10T08:00:00Z'), index: 0 }],
    ]);
    const row = buildCsvRow({ ...base, imageRefs: ['img:a'], refMap });
    expect(row).toContain('20220510_080000_01_a.jpg');
  });
});

describe('layout detection and row parsing', () => {
  it('detects the current header', () => {
    expect(detectLayout(CSV_HEADER)).toEqual({
      hasIds: true,
      hasEndDate: true,
      hasTags: true,
      hasThumbnail: true,
    });
  });

  it('detects older headers without ids or end dates', () => {
    expect(detectLayout('Activity,Icon,Date,Notes,Image')).toEqual({
      hasIds: false,
      hasEndDate: false,
      hasTags: false,
      hasThumbnail: false,
    });
  });

  it('rejects a header missing required columns', () => {
    expect(detectLayout('Foo,Bar')).toBeNull();
  });

  it('parses a current-format row', () => {
    const layout = detectLayout(CSV_HEADER)!;
    const row = parseCsvRow(
      'a1,Running,run,e1,2023-01-01T12:00:00.000Z,2023-01-01T12:30:00.000Z,Felt good,abc.jpg,abc_thumb.jpg,Cardio:#FF0000',
      layout,
    )!;

    expect(row.activityId).toBe('a1');
    expect(row.entryId).toBe('e1');
    expect(row.notes).toBe('Felt good');
    expect(row.imageValues).toEqual(['abc.jpg']);
    expect(row.tagDefinitions).toEqual([{ name: 'Cardio', color: '#FF0000' }]);
    expect(row.endDate.toISOString()).toBe('2023-01-01T12:30:00.000Z');
  });

  it('defaults endDate to startDate on legacy rows', () => {
    const layout = detectLayout('ActivityID,Activity,Icon,EntryID,Date,Notes,Image')!;
    const row = parseCsvRow('a1,Running,run,e1,2023-01-01T12:00:00.000Z,Note,', layout)!;
    expect(row.startDate.toISOString()).toBe(row.endDate.toISOString());
  });

  it('skips blank and truncated lines instead of throwing', () => {
    const layout = detectLayout(CSV_HEADER)!;
    expect(parseCsvRow('', layout)).toBeNull();
    expect(parseCsvRow('   ', layout)).toBeNull();
    expect(parseCsvRow('a1,Running', layout)).toBeNull();
  });
});

describe('image value classification', () => {
  it('distinguishes the three shapes an Image column can hold', () => {
    expect(classifyImageValue('abc123.jpg')).toEqual({ kind: 'archive', id: 'abc123' });
    expect(classifyImageValue('img:abc123')).toEqual({ kind: 'ref', ref: 'img:abc123' });
    expect(classifyImageValue('data:image/jpeg;base64,AAAA')).toEqual({ kind: 'base64' });
    expect(classifyImageValue('nonsense')).toEqual({ kind: 'unknown' });
  });
});

describe('ID resolution and date stripping', () => {
  it('strips date and index prefixes from IDs', () => {
    expect(stripDatePrefix('20260816_143005_01_abc123')).toBe('abc123');
    expect(stripDatePrefix('20260816_143005_abc123')).toBe('abc123');
    expect(stripDatePrefix('plain_id')).toBe('plain_id');
  });

  it('records and resolves imported IDs across key variations', () => {
    const available = new Map<string, string>();
    recordImportedId('images/20260816_143005_01_abc123.jpg', '20260816_143005_01_abc123', available);

    expect(resolveAvailableImageId('20260816_143005_01_abc123.jpg', available)).toBe('20260816_143005_01_abc123');
    expect(resolveAvailableImageId('abc123.jpg', available)).toBe('20260816_143005_01_abc123');
    expect(resolveAvailableImageId('img:abc123', available)).toBe('20260816_143005_01_abc123');
    expect(resolveAvailableImageId('img:20260816_143005_01_abc123', available)).toBe('20260816_143005_01_abc123');
    expect(resolveAvailableImageId('missing.jpg', available)).toBeNull();
  });
});
