import Dexie, { Table } from 'dexie';
import { Folder, SavedWord } from '../types';
import {
  LocalFolderRecord,
  LocalSyncMetaRecord,
  LocalVocabularyRecord,
} from '../types/sync';

export class ThaoMochiDexieDB extends Dexie {
  vocabularies!: Table<LocalVocabularyRecord, string>;
  folders!: Table<LocalFolderRecord, string>;
  syncMeta!: Table<LocalSyncMetaRecord, string>;

  constructor() {
    super('thao_mochi_offline_db');
    this.version(1).stores({
      vocabularies: 'id, updatedAt, syncStatus, isDeleted, folderId, text',
      folders: 'id, updatedAt, syncStatus, isDeleted, parentId',
      syncMeta: 'key',
    });
  }
}

export const dexieDb = new ThaoMochiDexieDB();

export const generateEntityUuid = (): string => {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
    const r = (Math.random() * 16) | 0;
    const v = c === 'x' ? r : (r & 0x3) | 0x8;
    return v.toString(16);
  });
};

const LAST_SYNCED_META_PREFIX = 'lastSyncedAt:';
const LEGACY_MIGRATED_KEY = 'legacy_localstorage_migrated_v1';

export const stripUndefinedProps = <T extends Record<string, any>>(obj: T): T => {
  const result: Record<string, any> = {};
  for (const [k, v] of Object.entries(obj)) {
    if (v !== undefined) {
      result[k] = v;
    }
  }
  return result as T;
};

export const normalizeWordToRecord = (
  word: Partial<SavedWord> & { text: string },
  options?: {
    updatedAt?: number;
    isDeleted?: boolean;
    syncStatus?: 'synced' | 'pending';
  }
): LocalVocabularyRecord => {
  const now = Date.now();
  const id = typeof word.id === 'string' && word.id.trim() ? word.id.trim() : generateEntityUuid();
  const updatedAt =
    options?.updatedAt ??
    (typeof (word as any).updatedAt === 'number'
      ? (word as any).updatedAt
      : word.lastModified || word.folderUpdatedAt || word.savedAt || now);

  return stripUndefinedProps({
    ...(word as SavedWord),
    id,
    text: word.text,
    pinyin: word.pinyin ?? '?',
    translation: word.translation ?? '(Chưa cấp nghĩa)',
    savedAt: typeof word.savedAt === 'number' ? word.savedAt : updatedAt,
    isKnown: Boolean(word.isKnown),
    folderId: word.folderId ?? null,
    updatedAt,
    isDeleted: options?.isDeleted ?? Boolean((word as any).isDeleted),
    syncStatus: options?.syncStatus ?? 'pending',
  });
};

export const normalizeFolderToRecord = (
  folder: Partial<Folder> & { name: string },
  options?: {
    updatedAt?: number;
    isDeleted?: boolean;
    syncStatus?: 'synced' | 'pending';
  }
): LocalFolderRecord => {
  const now = Date.now();
  const id = typeof folder.id === 'string' && folder.id.trim() ? folder.id.trim() : generateEntityUuid();
  const updatedAt =
    options?.updatedAt ??
    (typeof folder.updatedAt === 'number' ? folder.updatedAt : folder.createdAt || now);

  return stripUndefinedProps({
    ...(folder as Folder),
    id,
    name: folder.name,
    createdAt: typeof folder.createdAt === 'number' ? folder.createdAt : updatedAt,
    parentId: folder.parentId ?? null,
    updatedAt,
    isDeleted: options?.isDeleted ?? Boolean((folder as any).isDeleted),
    syncStatus: options?.syncStatus ?? 'pending',
  });
};

export const mirrorActiveRecordsToLocalStorage = (
  vocabs: LocalVocabularyRecord[],
  folders: LocalFolderRecord[]
) => {
  try {
    const activeWords: SavedWord[] = vocabs
      .filter((v) => !v.isDeleted)
      .map(({ syncStatus: _s, isDeleted: _d, ...rest }) => rest as SavedWord);
    const activeFolders: Folder[] = folders
      .filter((f) => !f.isDeleted)
      .map(({ syncStatus: _s, isDeleted: _d, ...rest }) => rest as Folder);

    localStorage.setItem('saved_chinese_words', JSON.stringify(activeWords));
    localStorage.setItem('saved_chinese_folders', JSON.stringify(activeFolders));
  } catch {
    // Ignore storage quota warnings when dataset exceeds localStorage 5MB
  }
};

export const initializeOfflineStore = async (
  fallbackSamples: SavedWord[] = []
): Promise<{
  vocabularies: LocalVocabularyRecord[];
  folders: LocalFolderRecord[];
}> => {
  await dexieDb.transaction('rw', dexieDb.vocabularies, dexieDb.folders, dexieDb.syncMeta, async () => {
    const existingMigrated = await dexieDb.syncMeta.get(LEGACY_MIGRATED_KEY);
    const vocabCount = await dexieDb.vocabularies.count();
    const folderCount = await dexieDb.folders.count();

    if (!existingMigrated && vocabCount === 0 && folderCount === 0) {
      let rawWords: SavedWord[] = [];
      let rawFolders: Folder[] = [];

      try {
        const wordsStr = localStorage.getItem('saved_chinese_words');
        if (wordsStr) rawWords = JSON.parse(wordsStr);
      } catch {}

      try {
        const foldersStr = localStorage.getItem('saved_chinese_folders');
        if (foldersStr) rawFolders = JSON.parse(foldersStr);
      } catch {}

      const hasInitializedSamples = Boolean(localStorage.getItem('has_initialized_samples'));
      if ((!Array.isArray(rawWords) || rawWords.length === 0) && !hasInitializedSamples && fallbackSamples.length > 0) {
        rawWords = fallbackSamples;
        try {
          localStorage.setItem('has_initialized_samples', 'true');
        } catch {}
      }

      const seedTime = Date.now();
      if (Array.isArray(rawFolders) && rawFolders.length > 0) {
        const folderRecords = rawFolders.map((f) =>
          normalizeFolderToRecord(f, {
            updatedAt: f.updatedAt || f.createdAt || seedTime,
            isDeleted: false,
            syncStatus: 'pending',
          })
        );
        await dexieDb.folders.bulkPut(folderRecords);
      }

      if (Array.isArray(rawWords) && rawWords.length > 0) {
        const vocabRecords = rawWords.map((w) =>
          normalizeWordToRecord(w, {
            updatedAt: (w as any).updatedAt || w.lastModified || w.folderUpdatedAt || w.savedAt || seedTime,
            isDeleted: false,
            syncStatus: w.id?.startsWith('sample-') ? 'synced' : 'pending',
          })
        );
        await dexieDb.vocabularies.bulkPut(vocabRecords);
      }

      await dexieDb.syncMeta.put({ key: LEGACY_MIGRATED_KEY, value: seedTime });
    }
  });

  const [vocabularies, folders] = await Promise.all([
    dexieDb.vocabularies.toArray(),
    dexieDb.folders.toArray(),
  ]);

  return {
    vocabularies: vocabularies.filter((v) => !v.isDeleted),
    folders: folders.filter((f) => !f.isDeleted),
  };
};

export const loadActiveOfflineData = async (): Promise<{
  vocabularies: LocalVocabularyRecord[];
  folders: LocalFolderRecord[];
}> => {
  const [allVocabs, allFolders] = await Promise.all([
    dexieDb.vocabularies.toArray(),
    dexieDb.folders.toArray(),
  ]);
  return {
    vocabularies: allVocabs.filter((v) => !v.isDeleted),
    folders: allFolders.filter((f) => !f.isDeleted),
  };
};

export const getPendingChangesCount = async (): Promise<{
  vocabs: number;
  folders: number;
  total: number;
}> => {
  const [vocabs, folders] = await Promise.all([
    dexieDb.vocabularies.where('syncStatus').equals('pending').count(),
    dexieDb.folders.where('syncStatus').equals('pending').count(),
  ]);
  return { vocabs, folders, total: vocabs + folders };
};

export const getLastSyncedAt = async (uid: string): Promise<number> => {
  const entry = await dexieDb.syncMeta.get(`${LAST_SYNCED_META_PREFIX}${uid}`);
  return typeof entry?.value === 'number' ? entry.value : 0;
};

export const setLastSyncedAt = async (uid: string, timestamp: number): Promise<void> => {
  await dexieDb.syncMeta.put({
    key: `${LAST_SYNCED_META_PREFIX}${uid}`,
    value: timestamp,
  });
};

export const upsertVocabularyRecordsOffline = async (
  words: LocalVocabularyRecord[]
): Promise<void> => {
  if (words.length === 0) return;
  const now = Date.now();
  const stamped = words.map((w) =>
    normalizeWordToRecord(w, {
      updatedAt: w.updatedAt || now,
      isDeleted: Boolean(w.isDeleted),
      syncStatus: 'pending',
    })
  );
  await dexieDb.vocabularies.bulkPut(stamped);
};

export const upsertFolderRecordsOffline = async (
  folderList: LocalFolderRecord[]
): Promise<void> => {
  if (folderList.length === 0) return;
  const now = Date.now();
  const stamped = folderList.map((f) =>
    normalizeFolderToRecord(f, {
      updatedAt: f.updatedAt || now,
      isDeleted: Boolean(f.isDeleted),
      syncStatus: 'pending',
    })
  );
  await dexieDb.folders.bulkPut(stamped);
};

export const softDeleteVocabulariesOffline = async (ids: string[]): Promise<void> => {
  const cleanIds = Array.from(new Set(ids.filter(Boolean)));
  if (cleanIds.length === 0) return;
  const now = Date.now();
  await dexieDb.transaction('rw', dexieDb.vocabularies, async () => {
    const existing = await dexieDb.vocabularies.bulkGet(cleanIds);
    const tombstones: LocalVocabularyRecord[] = existing
      .filter((item): item is LocalVocabularyRecord => Boolean(item))
      .map((item) => ({
        ...item,
        isDeleted: true,
        updatedAt: now,
        lastModified: now,
        syncStatus: 'pending',
      }));
    if (tombstones.length > 0) {
      await dexieDb.vocabularies.bulkPut(tombstones);
    }
  });
};

export const softDeleteFoldersOffline = async (folderIds: string[]): Promise<void> => {
  const cleanSet = new Set(folderIds.filter(Boolean));
  if (cleanSet.size === 0) return;
  const now = Date.now();

  await dexieDb.transaction('rw', dexieDb.folders, dexieDb.vocabularies, async () => {
    const existingFolders = await dexieDb.folders.bulkGet(Array.from(cleanSet));
    const folderTombstones: LocalFolderRecord[] = existingFolders
      .filter((f): f is LocalFolderRecord => Boolean(f))
      .map((f) => ({
        ...f,
        isDeleted: true,
        updatedAt: now,
        syncStatus: 'pending',
      }));
    if (folderTombstones.length > 0) {
      await dexieDb.folders.bulkPut(folderTombstones);
    }

    const affectedVocabs = await dexieDb.vocabularies
      .filter((v) => !v.isDeleted && Boolean(v.folderId && cleanSet.has(v.folderId)))
      .toArray();
    if (affectedVocabs.length > 0) {
      await dexieDb.vocabularies.bulkPut(
        affectedVocabs.map((v) => ({
          ...v,
          folderId: null,
          folderUpdatedAt: now,
          updatedAt: now,
          lastModified: now,
          syncStatus: 'pending',
        }))
      );
    }
  });
};

export const syncStateDiffToDexie = async (
  prevWords: SavedWord[],
  nextWords: SavedWord[],
  prevFolders: Folder[],
  nextFolders: Folder[],
  changeTimestamp: number = Date.now()
): Promise<void> => {
  const prevWordMap = new Map(prevWords.map((w) => [w.id, w]));
  const nextWordMap = new Map(nextWords.map((w) => [w.id, w]));
  const wordUpserts: LocalVocabularyRecord[] = [];
  const wordDeleteIds: string[] = [];

  for (const w of nextWords) {
    const oldW = prevWordMap.get(w.id);
    if (!oldW || JSON.stringify(oldW) !== JSON.stringify(w)) {
      wordUpserts.push(
        normalizeWordToRecord(w, {
          updatedAt: changeTimestamp,
          isDeleted: false,
          syncStatus: 'pending',
        })
      );
    }
  }
  for (const oldW of prevWords) {
    if (!nextWordMap.has(oldW.id)) {
      wordDeleteIds.push(oldW.id);
    }
  }

  const prevFolderMap = new Map(prevFolders.map((f) => [f.id, f]));
  const nextFolderMap = new Map(nextFolders.map((f) => [f.id, f]));
  const folderUpserts: LocalFolderRecord[] = [];
  const folderDeleteIds: string[] = [];

  for (const f of nextFolders) {
    const oldF = prevFolderMap.get(f.id);
    if (!oldF || JSON.stringify(oldF) !== JSON.stringify(f)) {
      folderUpserts.push(
        normalizeFolderToRecord(f, {
          updatedAt: changeTimestamp,
          isDeleted: false,
          syncStatus: 'pending',
        })
      );
    }
  }
  for (const oldF of prevFolders) {
    if (!nextFolderMap.has(oldF.id)) {
      folderDeleteIds.push(oldF.id);
    }
  }

  await dexieDb.transaction('rw', dexieDb.vocabularies, dexieDb.folders, async () => {
    if (wordUpserts.length > 0) {
      await dexieDb.vocabularies.bulkPut(wordUpserts);
    }
    if (wordDeleteIds.length > 0) {
      const existing = await dexieDb.vocabularies.bulkGet(wordDeleteIds);
      const tombs = existing
        .filter((item): item is LocalVocabularyRecord => Boolean(item))
        .map((item) => ({
          ...item,
          isDeleted: true,
          updatedAt: changeTimestamp,
          lastModified: changeTimestamp,
          syncStatus: 'pending' as const,
        }));
      if (tombs.length > 0) await dexieDb.vocabularies.bulkPut(tombs);
    }
    if (folderUpserts.length > 0) {
      await dexieDb.folders.bulkPut(folderUpserts);
    }
    if (folderDeleteIds.length > 0) {
      const existing = await dexieDb.folders.bulkGet(folderDeleteIds);
      const tombs = existing
        .filter((item): item is LocalFolderRecord => Boolean(item))
        .map((item) => ({
          ...item,
          isDeleted: true,
          updatedAt: changeTimestamp,
          syncStatus: 'pending' as const,
        }));
      if (tombs.length > 0) await dexieDb.folders.bulkPut(tombs);
    }
  });
};
