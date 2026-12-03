/**
 * Read the leading bytes of a file the user has just picked, before it is
 * imported and re-encoded.
 *
 * Native build. The picker hands back a file:// URI for a copy it has already
 * staged, so this opens it directly and reads a bounded prefix — never the
 * whole photo. A 12MP JPEG is ~4MB; pulling that onto the JS heap to find a
 * 20-byte timestamp is exactly the kind of thing this app is trying to stop
 * doing.
 */
import { File } from 'expo-file-system';
import { parseTimestamp } from './exifDate';
import { HEADER_BYTES } from './jpegSize';

export interface SourceAssetLike {
  uri?: string | null;
  file?: { lastModified?: number } | null;
}

export const readSourceHeader = async (
  uri?: string | null,
  maxBytes: number = HEADER_BYTES,
): Promise<Uint8Array | null> => {
  if (!uri) return null;
  // Asset library references (ph://, content://) are not openable as files.
  // On those platforms the picker supplies parsed EXIF tags instead.
  if (!uri.startsWith('file://') && !uri.startsWith('/')) return null;

  try {
    const file = new File(uri);
    if (!file.exists) return null;

    const handle = file.open();
    try {
      return handle.readBytes(Math.min(maxBytes, file.size ?? maxBytes));
    } finally {
      handle.close();
    }
  } catch {
    return null;
  }
};

/**
 * Read the file creation date for a picked asset on native.
 *
 * Uses `File.creationTime` (and falls back to `File.modificationTime` when
 * creationTime is null, e.g. Android < API 26). Both properties are reported
 * in milliseconds since epoch by expo-file-system.
 */
export const readSourceCreationDate = async (
  source?: SourceAssetLike | null,
): Promise<Date | null> => {
  const fromFile = parseTimestamp(source?.file?.lastModified);
  if (fromFile) return fromFile;

  const uri = source?.uri;
  if (!uri) return null;
  if (!uri.startsWith('file://') && !uri.startsWith('/')) return null;

  try {
    const file = new File(uri);
    if (!file.exists) return null;
    return parseTimestamp(file.creationTime) ?? parseTimestamp(file.modificationTime);
  } catch {
    return null;
  }
};
