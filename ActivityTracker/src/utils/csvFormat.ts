/**
 * CSV row shaping and parsing, shared by the native and web backup code.
 *
 * The column layout is unchanged from previous versions so old exports still
 * import. What changed is the *content* of the Image and Thumbnail columns:
 * they now hold image filenames (`a3f9c1.jpg`) that refer to entries in the
 * archive's `images/` folder, rather than megabytes of inline base64.
 *
 * Import still accepts inline base64 in those columns, so every CSV the app
 * has ever produced remains readable.
 */
import { Tag } from '../data/activity-details';
import { isFileRef, isInlineBase64, refId } from './imageRef';

export const CSV_HEADER =
  'ActivityID,Activity,Icon,EntryID,StartDate,EndDate,Notes,Image,Thumbnail,Tags';

export const IMAGES_FOLDER = 'images';
export const CSV_FILENAME = 'data.csv';
export const DB_FILENAME = 'activities.db';

export const formatDatePrefix = (date?: Date, index?: number): string => {
  if (!date || isNaN(date.getTime())) return '';
  const pad = (n: number) => String(n).padStart(2, '0');
  const year = date.getUTCFullYear();
  const month = pad(date.getUTCMonth() + 1);
  const day = pad(date.getUTCDate());
  const hours = pad(date.getUTCHours());
  const minutes = pad(date.getUTCMinutes());
  const seconds = pad(date.getUTCSeconds());
  const dateStr = `${year}${month}${day}_${hours}${minutes}${seconds}_`;
  if (index !== undefined && index >= 0) {
    const idxStr = pad(index + 1);
    return `${dateStr}${idxStr}_`;
  }
  return dateStr;
};

/** Archive path for a managed reference. Ids are stable across export/import. */
export const archiveNameFor = (
  ref: string,
  variant: 'full' | 'thumb',
  startDate?: Date,
  index?: number,
): string | null => {
  if (!isFileRef(ref)) return null;
  const id = refId(ref);
  const prefix = formatDatePrefix(startDate, index);
  return variant === 'thumb' ? `${prefix}${id}_thumb.jpg` : `${prefix}${id}.jpg`;
};

const IMAGE_EXTENSIONS = new Set([
  'jpg',
  'jpeg',
  'png',
  'webp',
  'gif',
  'heic',
  'bmp',
  'svg',
  'tif',
  'tiff',
]);

/**
 * Recover the reference an archive filename belongs to.
 * Because images are stored under their own id, an imported file can be written
 * back with the same id and every `img:<id>` in the CSV resolves without any
 * remapping table.
 */
export const parseArchiveName = (
  name: string,
): { id: string; variant: 'full' | 'thumb' } | null => {
  if (!name) return null;
  const normalized = name.replace(/\\/g, '/');
  if (normalized.startsWith('__MACOSX/') || normalized.includes('/__MACOSX/')) {
    return null;
  }
  const base = normalized.split('/').pop();
  if (!base || base.startsWith('.')) return null;

  const lowerBase = base.toLowerCase();
  if (lowerBase === 'data.csv' || lowerBase === 'activities.db') return null;

  const lastDot = base.lastIndexOf('.');
  if (lastDot === -1) return null;

  const ext = base.slice(lastDot + 1).toLowerCase();
  if (!IMAGE_EXTENSIONS.has(ext)) return null;

  const nameWithoutExt = base.slice(0, lastDot);
  const variant: 'full' | 'thumb' = nameWithoutExt.endsWith('_thumb') ? 'thumb' : 'full';
  const id = variant === 'thumb' ? nameWithoutExt.slice(0, -'_thumb'.length) : nameWithoutExt;

  return id ? { id, variant } : null;
};

export const escapeCsv = (field: unknown): string => {
  if (field === undefined || field === null) return '';
  const value = String(field);
  if (
    value.includes(',') ||
    value.includes('"') ||
    value.includes('\n') ||
    value.includes('\r')
  ) {
    return `"${value.replace(/"/g, '""')}"`;
  }
  return value;
};

/**
 * Parse an entire CSV document into records (each an array of field strings),
 * respecting RFC 4180 quoting so embedded newlines inside quoted fields stay
 * within their field rather than splitting the row.
 */
export const parseCsvRecords = (csvText: string): string[][] => {
  const input = csvText.startsWith('\uFEFF') ? csvText.slice(1) : csvText;
  const records: string[][] = [];
  let record: string[] = [];
  let current = '';
  let inQuotes = false;
  let sawQuote = false;

  for (let i = 0; i < input.length; i++) {
    const char = input[i];

    if (inQuotes) {
      if (char === '"') {
        if (input[i + 1] === '"') {
          current += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        current += char;
      }
    } else if (char === '"') {
      inQuotes = true;
      sawQuote = true;
    } else if (char === ',') {
      record.push(current);
      current = '';
      sawQuote = false;
    } else if (char === '\r' || char === '\n') {
      if (char === '\r' && input[i + 1] === '\n') {
        i++;
      }
      if (record.length > 0 || current.length > 0 || sawQuote) {
        record.push(current);
        records.push(record);
      }
      record = [];
      current = '';
      sawQuote = false;
    } else {
      current += char;
    }
  }

  if (record.length > 0 || current.length > 0 || sawQuote) {
    record.push(current);
    records.push(record);
  }

  return records;
};

export const parseCsvLine = (line: string): string[] => {
  const result: string[] = [];
  let current = '';
  let inQuotes = false;

  for (let i = 0; i < line.length; i++) {
    const char = line[i];
    if (char === '"') {
      if (inQuotes && line[i + 1] === '"') {
        current += '"';
        i++;
      } else {
        inQuotes = !inQuotes;
      }
    } else if (char === ',' && !inQuotes) {
      result.push(current);
      current = '';
    } else {
      current += char;
    }
  }
  result.push(current);
  return result;
};

export interface CsvRowInput {
  activityId: string;
  activityName: string;
  icon?: string;
  entryId: string;
  startDate: Date;
  endDate: Date;
  notes?: string;
  imageRefs?: string[];
  tags?: Tag[];
  /** When false, unmanaged (legacy inline) values are written through as-is. */
  useArchiveNames?: boolean;
  /** Optional mapping of shared image refs to their first-seen entry metadata */
  refMap?: Map<string, { startDate: Date; index: number }>;
}

export const buildCsvRow = ({
  activityId,
  activityName,
  icon,
  entryId,
  startDate,
  endDate,
  notes,
  imageRefs = [],
  tags = [],
  useArchiveNames = true,
  refMap,
}: CsvRowInput): string => {
  const toColumn = (variant: 'full' | 'thumb') =>
    imageRefs
      .map((ref, index) => {
        if (useArchiveNames) {
          const meta = refMap?.get(ref);
          const dateToUse = meta ? meta.startDate : startDate;
          const indexToUse = meta ? meta.index : index;
          const name = archiveNameFor(ref, variant, dateToUse, indexToUse);
          if (name) return name;
        }
        // Legacy inline base64 or an unmigrated placeholder: pass through so
        // the export is never silently lossy.
        return ref;
      })
      .join('|');

  return [
    activityId,
    activityName,
    icon,
    entryId,
    startDate.toISOString(),
    endDate.toISOString(),
    notes || '',
    toColumn('full'),
    toColumn('thumb'),
    tags.map(tag => `${tag.name}:${tag.color}`).join('|'),
  ]
    .map(escapeCsv)
    .join(',');
};

export interface ParsedCsvRow {
  activityId?: string;
  activityName: string;
  icon?: string;
  entryId?: string;
  startDate: Date;
  endDate: Date;
  notes?: string;
  /** Raw values: archive filenames, `img:` refs, or inline base64. */
  imageValues: string[];
  tagDefinitions: { name: string; color?: string }[];
}

export interface CsvLayout {
  hasIds: boolean;
  hasEndDate: boolean;
  hasTags: boolean;
  hasThumbnail: boolean;
}

export const detectLayout = (headerInput: string | string[]): CsvLayout | null => {
  const header = Array.isArray(headerInput) ? headerInput : parseCsvLine(headerInput);
  if (!header.includes('Activity') || (!header.includes('Date') && !header.includes('StartDate'))) {
    return null;
  }
  return {
    hasIds: header.includes('ActivityID') && header.includes('EntryID'),
    hasEndDate: header.includes('EndDate'),
    hasTags: header.includes('Tags'),
    hasThumbnail: header.includes('Thumbnail'),
  };
};

/**
 * Parse one data record (raw line or pre-split fields) against a detected layout.
 * Returns null for rows that cannot be interpreted, which the caller skips.
 */
export const parseCsvRow = (lineOrValues: string | string[], layout: CsvLayout): ParsedCsvRow | null => {
  let values: string[];
  if (Array.isArray(lineOrValues)) {
    if (lineOrValues.length === 0 || (lineOrValues.length === 1 && lineOrValues[0].trim() === '')) {
      return null;
    }
    values = lineOrValues;
  } else {
    if (!lineOrValues || lineOrValues.trim() === '') return null;
    values = parseCsvLine(lineOrValues);
  }

  let activityId: string | undefined;
  let activityName: string | undefined;
  let icon: string | undefined;
  let entryId: string | undefined;
  let startDateString: string | undefined;
  let endDateString: string | undefined;
  let notes: string | undefined;
  let imagesString: string | undefined;

  if (layout.hasIds) {
    if (layout.hasEndDate) {
      if (layout.hasTags && layout.hasThumbnail) {
        if (values.length < 10) return null;
        [activityId, activityName, icon, entryId, startDateString, endDateString, notes, imagesString] = values;
      } else if (layout.hasTags) {
        if (values.length < 9) return null;
        [activityId, activityName, icon, entryId, startDateString, endDateString, notes, imagesString] = values;
      } else {
        if (values.length < 8) return null;
        [activityId, activityName, icon, entryId, startDateString, endDateString, notes, imagesString] = values;
      }
    } else {
      if (values.length < 7) return null;
      [activityId, activityName, icon, entryId, startDateString, notes, imagesString] = values;
      endDateString = startDateString;
    }
  } else if (layout.hasEndDate) {
    if (values.length < 6) return null;
    [activityName, icon, startDateString, endDateString, notes, imagesString] = values;
  } else {
    if (values.length < 5) return null;
    [activityName, icon, startDateString, notes, imagesString] = values;
    endDateString = startDateString;
  }

  if (!activityName || !startDateString) return null;

  const tagsString = layout.hasTags ? values[values.length - 1] : '';
  const tagDefinitions = (tagsString || '')
    .split('|')
    .filter(Boolean)
    .map(definition => {
      const [name, color] = definition.split(':');
      return { name, color };
    })
    .filter(tag => Boolean(tag.name));

  return {
    activityId,
    activityName,
    icon,
    entryId,
    startDate: new Date(startDateString),
    endDate: new Date(endDateString || startDateString),
    notes: notes || undefined,
    imageValues: (imagesString || '').split('|').filter(Boolean),
    tagDefinitions,
  };
};

/**
 * Classify a value found in the Image column.
 *  - `archive`  : a filename inside the zip's images/ folder
 *  - `ref`      : an `img:<id>` reference that is already in the store
 *  - `base64`   : legacy inline data that must be imported
 *  - `unknown`  : anything else (skipped, reported)
 */
export const classifyImageValue = (
  value: string,
): { kind: 'archive'; id: string } | { kind: 'ref'; ref: string } | { kind: 'base64' } | { kind: 'unknown' } => {
  if (isFileRef(value)) return { kind: 'ref', ref: value };
  if (isInlineBase64(value)) return { kind: 'base64' };
  const parsed = parseArchiveName(value);
  if (parsed) return { kind: 'archive', id: parsed.id };
  return { kind: 'unknown' };
};

/**
 * Strip YYYYMMDD_HHmmss_XX_ prefix if present from an archive ID or filename.
 * E.g., '20260816_143005_01_abc123' -> 'abc123'
 */
export const stripDatePrefix = (id: string): string => {
  if (!id) return id;
  const base = id.split('/').pop() || id;
  const match = base.match(/^\d{8}_\d{6}_(?:\d{2}_)?(.+)$/);
  return match ? match[1] : base;
};

/**
 * Record an imported image file in availableIds mapping all key variations
 * (raw name, path, extracted ID, and stripped ID) to the target stored ID.
 */
export const recordImportedId = (
  archivePath: string,
  parsedId: string,
  availableIds: Map<string, string>,
): void => {
  if (!archivePath || !parsedId) return;
  const normalizedPath = archivePath.replace(/\\/g, '/');
  const filename = normalizedPath.split('/').pop() || normalizedPath;
  const strippedId = stripDatePrefix(parsedId);
  const strippedFilename = stripDatePrefix(filename);

  const keys = [
    parsedId,
    filename,
    normalizedPath,
    strippedId,
    strippedFilename,
    `img:${parsedId}`,
    `img:${strippedId}`,
  ];

  for (const key of keys) {
    if (key && !availableIds.has(key)) {
      availableIds.set(key, parsedId);
    }
  }
};

/**
 * Resolve an image value from data.csv (filename, archive ID, img: ref) against availableIds.
 * Returns the target stored ID if found, or null if missing.
 */
export const resolveAvailableImageId = (
  value: string,
  availableIds: Map<string, string>,
): string | null => {
  if (!value || availableIds.size === 0) return null;

  if (availableIds.has(value)) return availableIds.get(value)!;

  if (isFileRef(value)) {
    const id = refId(value);
    if (availableIds.has(id)) return availableIds.get(id)!;
    const stripped = stripDatePrefix(id);
    if (availableIds.has(stripped)) return availableIds.get(stripped)!;
  }

  const classified = classifyImageValue(value);
  if (classified.kind === 'archive') {
    if (availableIds.has(classified.id)) return availableIds.get(classified.id)!;
    const stripped = stripDatePrefix(classified.id);
    if (availableIds.has(stripped)) return availableIds.get(stripped)!;
  }

  const base = value.replace(/\\/g, '/').split('/').pop() || value;
  if (availableIds.has(base)) return availableIds.get(base)!;
  const strippedBase = stripDatePrefix(base);
  if (availableIds.has(strippedBase)) return availableIds.get(strippedBase)!;

  return null;
};
