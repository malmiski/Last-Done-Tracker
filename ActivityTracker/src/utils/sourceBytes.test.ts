jest.mock('expo-file-system', () => ({
  File: jest.fn(),
}));

import { File } from 'expo-file-system';
import { readSourceCreationDate as readNativeCreationDate } from './sourceBytes';
import { readSourceCreationDate as readWebCreationDate } from './sourceBytes.web';

const MockFile = File as unknown as jest.Mock;

const mockFileInstance = {
  exists: true,
  creationTime: null as number | null,
  modificationTime: null as number | null,
  size: 0,
  open: jest.fn(),
};

describe('readSourceCreationDate (web)', () => {
  it('returns a Date for a valid file.lastModified timestamp', async () => {
    const timestamp = new Date(2026, 6, 26, 17, 30, 19).getTime();
    await expect(
      readWebCreationDate({ uri: 'blob:http://localhost/abc', file: { lastModified: timestamp } }),
    ).resolves.toEqual(new Date(timestamp));
  });

  it('returns null when file or lastModified is missing or invalid', async () => {
    await expect(readWebCreationDate(null)).resolves.toBeNull();
    await expect(readWebCreationDate({ uri: 'blob:http://localhost/abc' })).resolves.toBeNull();
    await expect(
      readWebCreationDate({ uri: 'blob:http://localhost/abc', file: { lastModified: 0 } }),
    ).resolves.toBeNull();
    await expect(
      readWebCreationDate({ uri: 'blob:http://localhost/abc', file: { lastModified: Number.NaN } }),
    ).resolves.toBeNull();
  });
});

describe('readSourceCreationDate (native)', () => {
  beforeEach(() => {
    MockFile.mockClear();
    MockFile.mockImplementation(() => mockFileInstance);
    mockFileInstance.exists = true;
    mockFileInstance.creationTime = null;
    mockFileInstance.modificationTime = null;
  });

  it('prefers file.creationTime over file.modificationTime', async () => {
    const created = new Date(2026, 6, 26, 17, 0, 0).getTime();
    const modified = new Date(2026, 6, 26, 19, 0, 0).getTime();
    mockFileInstance.creationTime = created;
    mockFileInstance.modificationTime = modified;

    await expect(readNativeCreationDate({ uri: 'file:///tmp/photo.png' })).resolves.toEqual(
      new Date(created),
    );
    expect(MockFile).toHaveBeenCalledWith('file:///tmp/photo.png');
  });

  it('falls back to file.modificationTime when creationTime is null', async () => {
    const modified = new Date(2026, 6, 26, 19, 0, 0).getTime();
    mockFileInstance.creationTime = null;
    mockFileInstance.modificationTime = modified;

    await expect(readNativeCreationDate({ uri: '/var/mobile/photo.png' })).resolves.toEqual(
      new Date(modified),
    );
  });

  it('returns null when file does not exist, URI is non-file, or File throws', async () => {
    mockFileInstance.exists = false;
    mockFileInstance.creationTime = new Date(2026, 6, 26, 17, 0, 0).getTime();
    await expect(readNativeCreationDate({ uri: 'file:///tmp/missing.png' })).resolves.toBeNull();

    mockFileInstance.exists = true;
    await expect(readNativeCreationDate({ uri: 'ph://asset-id' })).resolves.toBeNull();
    await expect(readNativeCreationDate({ uri: 'content://media/external/images/1' })).resolves.toBeNull();
    expect(MockFile).toHaveBeenCalledTimes(1);

    MockFile.mockImplementationOnce(() => {
      throw new Error('permission denied');
    });
    await expect(readNativeCreationDate({ uri: 'file:///tmp/unreadable.png' })).resolves.toBeNull();
  });
});
