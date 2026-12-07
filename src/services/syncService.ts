import {
  collection,
  doc,
  getDoc,
  getDocs,
  query,
  setDoc,
  where,
  writeBatch,
  WriteBatch,
} from 'firebase/firestore';
import { db } from '../firebase';
import {
  dexieDb,
  getLastSyncedAt,
  mirrorActiveRecordsToLocalStorage,
  normalizeFolderToRecord,
  normalizeWordToRecord,
  setLastSyncedAt,
} from '../db/dexieDb';
import {
  CloudFolderDoc,
  CloudSnapshotSummary,
  CloudSyncInfoMeta,
  CloudVocabularyDoc,
  DeltaSyncResult,
  LocalFolderRecord,
  LocalVocabularyRecord,
  SyncProgressUpdate,
} from '../types/sync';

export const FIRESTORE_BATCH_LIMIT = 500;
export const SYNC_SCHEMA_VERSION = 1;
const LEGACY_META_DOC_ID = 'delta_sync_info_v1';
const ANKI_SYNC_META_DOC_ID = 'anki_sync_meta_v1';
const MAX_WORDS_PER_CHUNK = 220;
const MAX_CHUNK_BYTES = 640_000;

export type CloudSyncChannel = 'dedicated' | 'legacy_words_channel' | 'word_chunks_channel';

const CHANNEL_ORDER: CloudSyncChannel[] = [
  'dedicated',
  'legacy_words_channel',
  'word_chunks_channel',
];

export type SyncProgressCallback = (progress: SyncProgressUpdate) => void;

export interface SyncCallOptions {
  onProgress?: SyncProgressCallback;
}

type BatchOperation =
  | { type: 'set'; ref: ReturnType<typeof doc>; data: Record<string, any>; merge?: boolean }
  | { type: 'delete'; ref: ReturnType<typeof doc> };

const preferredChannelByUid = new Map<string, CloudSyncChannel>();

function toSafeFirestoreDocId(rawId: string): string {
  return String(rawId || 'item')
    .trim()
    .replace(/[/.#$[\]\s]+/g, '_')
    .slice(0, 180) || 'item';
}

function isPermissionDeniedError(error: any): boolean {
  const code = String(error?.code || '').toLowerCase();
  const msg = String(error?.message || '').toLowerCase();
  return (
    code === 'permission-denied' ||
    code.endsWith('/permission-denied') ||
    msg.includes('missing or insufficient permissions') ||
    msg.includes('permission-denied')
  );
}

async function runWithChannelFallback<T>(
  uid: string,
  runner: (channel: CloudSyncChannel) => Promise<T>
): Promise<T> {
  const preferred = preferredChannelByUid.get(uid) || 'dedicated';
  const startIdx = Math.max(0, CHANNEL_ORDER.indexOf(preferred));
  let lastError: any = null;

  for (let i = startIdx; i < CHANNEL_ORDER.length; i++) {
    const channel = CHANNEL_ORDER[i];
    try {
      const result = await runner(channel);
      preferredChannelByUid.set(uid, channel);
      return result;
    } catch (error) {
      lastError = error;
      if (isPermissionDeniedError(error) && i < CHANNEL_ORDER.length - 1) {
        continue;
      }
      throw error;
    }
  }

  throw lastError || new Error('Đồng bộ thất bại: Không có kênh Firestore khả dụng.');
}

function stripUndefinedDeep<T>(value: T): T {
  if (value === null || value === undefined || typeof value !== 'object') {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => stripUndefinedDeep(item)) as unknown as T;
  }
  const cleanObj: Record<string, any> = {};
  for (const [key, val] of Object.entries(value)) {
    if (val !== undefined) {
      cleanObj[key] = stripUndefinedDeep(val);
    }
  }
  return cleanObj as T;
}

function getJsonByteLength(value: unknown): number {
  try {
    return new TextEncoder().encode(JSON.stringify(value) ?? '').length;
  } catch {
    return 0;
  }
}

function sanitizeNullableString(val: unknown, maxLen: number): string | null | undefined {
  if (val === undefined) return undefined;
  if (val === null) return null;
  return String(val).slice(0, maxLen);
}

function sanitizeOptionalNonNegative(val: unknown): number | undefined {
  if (typeof val !== 'number' || Number.isNaN(val)) return undefined;
  return Math.max(0, val);
}

function toCloudVocabPayload(record: LocalVocabularyRecord): CloudVocabularyDoc {
  const { syncStatus: _syncStatus, ...rest } = record;
  const cleanExample =
    rest.example && typeof rest.example === 'object'
      ? {
          chinese: String(rest.example.chinese ?? '').slice(0, 2000),
          pinyin: String(rest.example.pinyin ?? '').slice(0, 2000),
          vietnamese: String(rest.example.vietnamese ?? '').slice(0, 2000),
        }
      : undefined;

  const cleanSavedExercises =
    rest.savedExercises && typeof rest.savedExercises === 'object'
      ? stripUndefinedDeep({
          cloze: Array.isArray(rest.savedExercises.cloze)
            ? rest.savedExercises.cloze.slice(0, 50)
            : undefined,
          ordering: Array.isArray(rest.savedExercises.ordering)
            ? rest.savedExercises.ordering.slice(0, 50)
            : undefined,
        })
      : undefined;

  return stripUndefinedDeep({
    id: String(record.id).slice(0, 200),
    text: String(record.text ?? '').slice(0, 1000),
    pinyin: String(record.pinyin ?? '?').slice(0, 1000),
    translation: String(record.translation ?? '').slice(0, 5000),
    partOfSpeech: sanitizeNullableString(record.partOfSpeech, 200),
    hskLevel: sanitizeNullableString(record.hskLevel, 100),
    folderId: sanitizeNullableString(record.folderId, 200),
    imageUrl: sanitizeNullableString(record.imageUrl, 100000),
    example: cleanExample,
    savedExercises: cleanSavedExercises,
    savedAt: sanitizeOptionalNonNegative(record.savedAt) ?? Date.now(),
    folderUpdatedAt: sanitizeOptionalNonNegative(record.folderUpdatedAt),
    lastModified: sanitizeOptionalNonNegative(record.lastModified),
    lastResetAt: sanitizeOptionalNonNegative((record as any).lastResetAt),
    lastPracticeScore:
      record.lastPracticeScore === null
        ? null
        : typeof record.lastPracticeScore === 'number'
          ? record.lastPracticeScore
          : undefined,
    isKnown: Boolean(record.isKnown),
    isSuspended: typeof record.isSuspended === 'boolean' ? record.isSuspended : undefined,
    nextReviewDateZhVi: record.nextReviewDateZhVi,
    intervalZhVi: record.intervalZhVi,
    repetitionCountZhVi: record.repetitionCountZhVi,
    easinessFactorZhVi: record.easinessFactorZhVi,
    nextReviewDateViZh: record.nextReviewDateViZh,
    intervalViZh: record.intervalViZh,
    repetitionCountViZh: record.repetitionCountViZh,
    easinessFactorViZh: record.easinessFactorViZh,
    updatedAt: sanitizeOptionalNonNegative(record.updatedAt) ?? Date.now(),
    isDeleted: Boolean(record.isDeleted),
  }) as CloudVocabularyDoc;
}

function toCloudFolderPayload(record: LocalFolderRecord): CloudFolderDoc {
  return stripUndefinedDeep({
    id: String(record.id).slice(0, 200),
    name: String(record.name ?? '').slice(0, 500),
    createdAt: sanitizeOptionalNonNegative(record.createdAt) ?? Date.now(),
    parentId: sanitizeNullableString(record.parentId, 200) ?? null,
    updatedAt: sanitizeOptionalNonNegative(record.updatedAt) ?? Date.now(),
    isDeleted: Boolean(record.isDeleted),
  }) as CloudFolderDoc;
}

function packWordsIntoChunks(rawWords: CloudVocabularyDoc[]): CloudVocabularyDoc[][] {
  const chunks: CloudVocabularyDoc[][] = [];
  let current: CloudVocabularyDoc[] = [];
  let currentBytes = 32;

  for (const raw of rawWords) {
    let w = stripUndefinedDeep(raw);
    let wBytes = getJsonByteLength(w) + 2;
    if (wBytes > MAX_CHUNK_BYTES && w.savedExercises) {
      const { savedExercises: _drop, ...lighter } = w;
      w = lighter as CloudVocabularyDoc;
      wBytes = getJsonByteLength(w) + 2;
    }

    if (
      current.length >= MAX_WORDS_PER_CHUNK ||
      (current.length > 0 && currentBytes + wBytes > MAX_CHUNK_BYTES)
    ) {
      chunks.push(current);
      current = [];
      currentBytes = 32;
    }
    current.push(w);
    currentBytes += wBytes;
  }

  if (current.length > 0) {
    chunks.push(current);
  }
  return chunks;
}

async function commitBatchOperations(
  operations: BatchOperation[],
  onProgress?: SyncProgressCallback,
  progressMessagePrefix = 'Đang đẩy dữ liệu'
): Promise<void> {
  if (operations.length === 0) return;

  const total = operations.length;
  let processed = 0;

  for (let i = 0; i < total; i += FIRESTORE_BATCH_LIMIT) {
    const chunk = operations.slice(i, i + FIRESTORE_BATCH_LIMIT);
    const batch: WriteBatch = writeBatch(db);

    for (const op of chunk) {
      if (op.type === 'set') {
        if (op.merge) {
          batch.set(op.ref, op.data, { merge: true });
        } else {
          batch.set(op.ref, op.data);
        }
      } else {
        batch.delete(op.ref);
      }
    }

    onProgress?.({
      phase: 'pushing',
      message: `${progressMessagePrefix} (${Math.min(processed + chunk.length, total)}/${total})...`,
      processed,
      total,
    });

    await batch.commit();
    processed += chunk.length;

    onProgress?.({
      phase: 'pushing',
      message: `${progressMessagePrefix} (${processed}/${total})...`,
      processed,
      total,
    });
  }
}

function ensureOnlineAndSignedIn(uid: string) {
  if (!uid) {
    throw new Error('Bạn cần đăng nhập tài khoản Google trước khi đồng bộ.');
  }
  if (typeof navigator !== 'undefined' && navigator.onLine === false) {
    throw new Error('Thiết bị đang ngoại tuyến (offline). Không thể kết nối Cloud.');
  }
}

function stripDeltaTag<T extends Record<string, any>>(data: T): T {
  const { __deltaType: _tag, ...rest } = data;
  return rest as T;
}

async function readFromWordChunksChannel(uid: string): Promise<{
  vocabs: CloudVocabularyDoc[];
  folders: CloudFolderDoc[];
  serverUpdatedAt: number;
}> {
  const userDocRef = doc(db, 'users', uid);
  const chunksRef = collection(db, 'users', uid, 'word_chunks');
  const metaRef = doc(db, 'users', uid, 'words', ANKI_SYNC_META_DOC_ID);

  const [userSnap, chunksSnap, metaSnap] = await Promise.all([
    getDoc(userDocRef),
    getDocs(chunksRef),
    getDoc(metaRef).catch(() => null),
  ]);

  const userData = userSnap.exists() ? (userSnap.data() as Record<string, any>) : {};
  const metaData =
    metaSnap && metaSnap.exists() ? (metaSnap.data() as Record<string, any>) : null;
  const serverUpdatedAt =
    (typeof metaData?.updatedAt === 'number' ? metaData.updatedAt : 0) || 0;

  const gravesWords: Record<string, number> =
    metaData?.graves?.words && typeof metaData.graves.words === 'object'
      ? metaData.graves.words
      : {};
  const gravesFolders: Record<string, number> =
    metaData?.graves?.folders && typeof metaData.graves.folders === 'object'
      ? metaData.graves.folders
      : {};

  const chunkWords: CloudVocabularyDoc[] = [];
  const sortedChunks = [...chunksSnap.docs].sort((a, b) => {
    const ma = /^chunk_(\d+)$/.exec(a.id);
    const mb = /^chunk_(\d+)$/.exec(b.id);
    if (ma && mb) return parseInt(ma[1], 10) - parseInt(mb[1], 10);
    return a.id.localeCompare(b.id);
  });

  const fallbackTs = serverUpdatedAt || Date.now();

  for (const chunkDoc of sortedChunks) {
    const wordsArr = chunkDoc.data()?.words;
    if (!Array.isArray(wordsArr)) continue;
    for (const rawW of wordsArr) {
      if (!rawW || typeof rawW !== 'object' || !rawW.id) continue;
      const wTs =
        rawW.updatedAt ||
        rawW.lastModified ||
        rawW.folderUpdatedAt ||
        rawW.savedAt ||
        fallbackTs;
      const graveTs = gravesWords[rawW.id] || (rawW.text ? gravesWords[rawW.text] : 0) || 0;
      chunkWords.push({
        ...rawW,
        updatedAt: Math.max(wTs, graveTs),
        isDeleted: Boolean(rawW.isDeleted || graveTs > wTs),
      } as CloudVocabularyDoc);
    }
  }

  if (chunkWords.length === 0 && Array.isArray(userData.savedWords)) {
    for (const rawW of userData.savedWords) {
      if (!rawW || typeof rawW !== 'object' || !rawW.id) continue;
      const wTs =
        rawW.updatedAt ||
        rawW.lastModified ||
        rawW.folderUpdatedAt ||
        rawW.savedAt ||
        fallbackTs;
      chunkWords.push({
        ...rawW,
        updatedAt: wTs,
        isDeleted: Boolean(rawW.isDeleted),
      } as CloudVocabularyDoc);
    }
  }

  const folders: CloudFolderDoc[] = [];
  if (Array.isArray(userData.folders)) {
    for (const rawF of userData.folders) {
      if (!rawF || typeof rawF !== 'object' || !rawF.id) continue;
      const fTs = rawF.updatedAt || rawF.createdAt || fallbackTs;
      const graveTs = gravesFolders[rawF.id] || 0;
      folders.push({
        ...rawF,
        updatedAt: Math.max(fTs, graveTs),
        isDeleted: Boolean(rawF.isDeleted || graveTs > fTs),
      } as CloudFolderDoc);
    }
  }

  return { vocabs: chunkWords, folders, serverUpdatedAt };
}

async function readCloudDelta(
  uid: string,
  channel: CloudSyncChannel,
  sinceUpdatedAt: number
): Promise<{
  vocabs: CloudVocabularyDoc[];
  folders: CloudFolderDoc[];
  serverUpdatedAt: number;
}> {
  if (channel === 'dedicated') {
    const vocabsCol = collection(db, 'users', uid, 'vocabularies');
    const foldersCol = collection(db, 'users', uid, 'folders');
    const syncInfoRef = doc(db, 'users', uid, 'meta', 'syncInfo');

    const vocabQuery =
      sinceUpdatedAt > 0 ? query(vocabsCol, where('updatedAt', '>', sinceUpdatedAt)) : vocabsCol;
    const folderQuery =
      sinceUpdatedAt > 0 ? query(foldersCol, where('updatedAt', '>', sinceUpdatedAt)) : foldersCol;

    const [vocabSnap, folderSnap, metaSnap] = await Promise.all([
      getDocs(vocabQuery),
      getDocs(folderQuery),
      getDoc(syncInfoRef),
    ]);

    const serverUpdatedAt =
      (metaSnap.exists() ? (metaSnap.data() as CloudSyncInfoMeta).lastServerUpdatedAt : 0) || 0;

    return {
      vocabs: vocabSnap.docs.map((d) => ({ id: d.id, ...(d.data() as CloudVocabularyDoc) })),
      folders: folderSnap.docs.map((d) => ({ id: d.id, ...(d.data() as CloudFolderDoc) })),
      serverUpdatedAt,
    };
  }

  if (channel === 'word_chunks_channel') {
    const chunkData = await readFromWordChunksChannel(uid);
    if (sinceUpdatedAt > 0) {
      return {
        vocabs: chunkData.vocabs.filter((v) => (v.updatedAt || 0) > sinceUpdatedAt),
        folders: chunkData.folders.filter((f) => (f.updatedAt || 0) > sinceUpdatedAt),
        serverUpdatedAt: chunkData.serverUpdatedAt,
      };
    }
    return chunkData;
  }

  // `legacy_words_channel`: authorized `users/{uid}/words` subcollection
  const wordsCol = collection(db, 'users', uid, 'words');
  const syncInfoRef = doc(db, 'users', uid, 'words', LEGACY_META_DOC_ID);
  const deltaQuery =
    sinceUpdatedAt > 0 ? query(wordsCol, where('updatedAt', '>', sinceUpdatedAt)) : wordsCol;

  const [deltaSnap, metaSnap] = await Promise.all([getDocs(deltaQuery), getDoc(syncInfoRef)]);
  const vocabs: CloudVocabularyDoc[] = [];
  const folders: CloudFolderDoc[] = [];

  deltaSnap.forEach((snapDoc) => {
    const data = snapDoc.data() as Record<string, any>;
    if (data.__deltaType === 'vocab') {
      const clean = stripDeltaTag(data) as CloudVocabularyDoc;
      vocabs.push({ ...clean, id: clean.id || snapDoc.id.replace(/^v_/, '') });
    } else if (data.__deltaType === 'folder') {
      const clean = stripDeltaTag(data) as CloudFolderDoc;
      folders.push({ ...clean, id: clean.id || snapDoc.id.replace(/^f_/, '') });
    }
  });

  const serverUpdatedAt =
    (metaSnap.exists() ? (metaSnap.data() as CloudSyncInfoMeta).lastServerUpdatedAt : 0) || 0;

  if (sinceUpdatedAt === 0 && vocabs.length === 0 && folders.length === 0) {
    try {
      return await readFromWordChunksChannel(uid);
    } catch {
      // Ignore if chunks do not exist yet
    }
  }

  return { vocabs, folders, serverUpdatedAt };
}

function buildWriteOperationsForChannel(
  uid: string,
  channel: 'dedicated' | 'legacy_words_channel',
  folders: LocalFolderRecord[],
  vocabs: LocalVocabularyRecord[],
  serverTimestamp: number
): BatchOperation[] {
  if (channel === 'dedicated') {
    return [
      ...folders.map((folder) => ({
        type: 'set' as const,
        ref: doc(db, 'users', uid, 'folders', toSafeFirestoreDocId(folder.id)),
        data: toCloudFolderPayload(folder),
      })),
      ...vocabs.map((vocab) => ({
        type: 'set' as const,
        ref: doc(db, 'users', uid, 'vocabularies', toSafeFirestoreDocId(vocab.id)),
        data: toCloudVocabPayload(vocab),
      })),
      {
        type: 'set' as const,
        ref: doc(db, 'users', uid, 'meta', 'syncInfo'),
        data: {
          lastServerUpdatedAt: serverTimestamp,
          schemaVersion: SYNC_SCHEMA_VERSION,
          updatedAt: serverTimestamp,
        } satisfies CloudSyncInfoMeta,
      },
    ];
  }

  return [
    ...folders.map((folder) => ({
      type: 'set' as const,
      ref: doc(db, 'users', uid, 'words', `f_${toSafeFirestoreDocId(folder.id)}`),
      data: {
        ...toCloudFolderPayload(folder),
        __deltaType: 'folder',
      },
    })),
    ...vocabs.map((vocab) => ({
      type: 'set' as const,
      ref: doc(db, 'users', uid, 'words', `v_${toSafeFirestoreDocId(vocab.id)}`),
      data: {
        ...toCloudVocabPayload(vocab),
        __deltaType: 'vocab',
      },
    })),
    {
      type: 'set' as const,
      ref: doc(db, 'users', uid, 'words', LEGACY_META_DOC_ID),
      data: {
        __deltaType: 'meta',
        lastServerUpdatedAt: serverTimestamp,
        schemaVersion: SYNC_SCHEMA_VERSION,
        updatedAt: serverTimestamp,
      },
    },
  ];
}

async function pushAllToWordChunksChannel(
  uid: string,
  allLocalVocabs: LocalVocabularyRecord[],
  allLocalFolders: LocalFolderRecord[],
  serverTimestamp: number,
  onProgress?: SyncProgressCallback,
  progressPrefix = 'Đang đồng bộ lên Cloud'
): Promise<void> {
  const activeCloudVocabs = allLocalVocabs
    .filter((v) => !v.isDeleted)
    .map((v) => toCloudVocabPayload(v));
  const activeCloudFolders = allLocalFolders
    .filter((f) => !f.isDeleted)
    .map((f) => toCloudFolderPayload(f));

  const chunks = packWordsIntoChunks(activeCloudVocabs);
  const existingChunksSnap = await getDocs(collection(db, 'users', uid, 'word_chunks'));

  const operations: BatchOperation[] = [
    {
      type: 'set',
      ref: doc(db, 'users', uid),
      merge: true,
      data: stripUndefinedDeep({
        folders: activeCloudFolders,
        totalWordChunks: chunks.length,
        hasMigratedToChunks: true,
      }),
    },
    ...chunks.map((chunkWords, idx) => ({
      type: 'set' as const,
      ref: doc(db, 'users', uid, 'word_chunks', `chunk_${idx}`),
      data: { words: chunkWords },
    })),
  ];

  for (const existingDoc of existingChunksSnap.docs) {
    const m = /^chunk_(\d+)$/.exec(existingDoc.id);
    if (!m || parseInt(m[1], 10) >= chunks.length) {
      operations.push({ type: 'delete', ref: existingDoc.ref });
    }
  }

  await commitBatchOperations(operations, onProgress, progressPrefix);

  // Best-effort tombstone metadata update (skip silently if `/words` rule rejects it)
  try {
    const gravesWords: Record<string, number> = {};
    const gravesFolders: Record<string, number> = {};
    for (const v of allLocalVocabs) {
      if (v.isDeleted) gravesWords[v.id] = v.updatedAt || serverTimestamp;
    }
    for (const f of allLocalFolders) {
      if (f.isDeleted) gravesFolders[f.id] = f.updatedAt || serverTimestamp;
    }
    await setDoc(
      doc(db, 'users', uid, 'words', ANKI_SYNC_META_DOC_ID),
      stripUndefinedDeep({
        __isAnkiSyncMeta: true,
        updatedAt: serverTimestamp,
        graves: { words: gravesWords, folders: gravesFolders, lessons: {} },
      }),
      { merge: true }
    );
  } catch {
    // Ignore if `/words` rules restrict metadata doc; primary chunks & folders are already committed.
  }
}

export async function getCloudSnapshotSummary(uid: string): Promise<CloudSnapshotSummary> {
  ensureOnlineAndSignedIn(uid);
  return runWithChannelFallback(uid, async (channel) => {
    const cloud = await readCloudDelta(uid, channel, 0);
    return {
      vocabCount: cloud.vocabs.filter((v) => !v.isDeleted).length,
      folderCount: cloud.folders.filter((f) => !f.isDeleted).length,
      lastServerUpdatedAt: cloud.serverUpdatedAt || null,
    };
  });
}

/**
 * Delta Sync (Anki-style bidirectional sync):
 * 1. Pull changes since `lastSyncedAt` (or initial state)
 * 2. Merge with local Dexie using Last-Write-Wins (comparing `updatedAt`)
 * 3. Push remaining local `syncStatus === 'pending'` records in <=500-op `writeBatch` chunks
 * 4. Automatically falls back through Cloud channels if deployed Firestore Rules restrict a path
 */
export async function syncDelta(
  uid: string,
  options?: SyncCallOptions
): Promise<DeltaSyncResult> {
  ensureOnlineAndSignedIn(uid);
  const onProgress = options?.onProgress;
  const lastSyncedAt = await getLastSyncedAt(uid);

  onProgress?.({
    phase: 'pulling',
    message: 'Đang kiểm tra thay đổi từ Cloud...',
    processed: 0,
    total: 0,
  });

  return runWithChannelFallback(uid, async (channel) => {
    const {
      vocabs: pulledVocabs,
      folders: pulledFolders,
      serverUpdatedAt: initialServerTs,
    } = await readCloudDelta(uid, channel, lastSyncedAt);

    const pulledTotal = pulledVocabs.length + pulledFolders.length;
    if (pulledTotal > 0) {
      onProgress?.({
        phase: 'merging',
        message: `Đang gộp ${pulledVocabs.length} từ và ${pulledFolders.length} thư mục mới từ Cloud...`,
        processed: 0,
        total: pulledTotal,
      });
    }

    let maxServerTs = initialServerTs || 0;

    await dexieDb.transaction('rw', dexieDb.vocabularies, dexieDb.folders, async () => {
      for (const remoteFolder of pulledFolders) {
        if (!remoteFolder?.id) continue;
        const remoteUpdatedAt =
          typeof remoteFolder.updatedAt === 'number' ? remoteFolder.updatedAt : Date.now();
        if (remoteUpdatedAt > maxServerTs) maxServerTs = remoteUpdatedAt;

        const localFolder = await dexieDb.folders.get(remoteFolder.id);
        const shouldAcceptRemote =
          !localFolder || remoteUpdatedAt >= (localFolder.updatedAt || 0);

        if (shouldAcceptRemote) {
          await dexieDb.folders.put(
            normalizeFolderToRecord(remoteFolder, {
              updatedAt: remoteUpdatedAt,
              isDeleted: Boolean(remoteFolder.isDeleted),
              syncStatus: 'synced',
            })
          );
        }
      }

      for (const remoteVocab of pulledVocabs) {
        if (!remoteVocab?.id) continue;
        const remoteUpdatedAt =
          typeof remoteVocab.updatedAt === 'number' ? remoteVocab.updatedAt : Date.now();
        if (remoteUpdatedAt > maxServerTs) maxServerTs = remoteUpdatedAt;

        const localVocab = await dexieDb.vocabularies.get(remoteVocab.id);
        const shouldAcceptRemote =
          !localVocab || remoteUpdatedAt >= (localVocab.updatedAt || 0);

        if (shouldAcceptRemote) {
          await dexieDb.vocabularies.put(
            normalizeWordToRecord(remoteVocab, {
              updatedAt: remoteUpdatedAt,
              isDeleted: Boolean(remoteVocab.isDeleted),
              syncStatus: 'synced',
            })
          );
        }
      }
    });

    const [pendingVocabs, pendingFolders] = await Promise.all([
      dexieDb.vocabularies.where('syncStatus').equals('pending').toArray(),
      dexieDb.folders.where('syncStatus').equals('pending').toArray(),
    ]);

    const pushTotal = pendingVocabs.length + pendingFolders.length;
    let serverUpdatedAt = maxServerTs;

    if (pushTotal > 0) {
      const pushNow = Math.max(Date.now(), maxServerTs + 1);
      const pushLabel =
        pendingVocabs.length > 0
          ? `Đang đẩy ${pendingVocabs.length} từ${pendingFolders.length > 0 ? ` và ${pendingFolders.length} thư mục` : ''}`
          : `Đang đẩy ${pendingFolders.length} thư mục`;

      if (channel === 'word_chunks_channel') {
        const [allVocabsNow, allFoldersNow] = await Promise.all([
          dexieDb.vocabularies.toArray(),
          dexieDb.folders.toArray(),
        ]);
        await pushAllToWordChunksChannel(
          uid,
          allVocabsNow,
          allFoldersNow,
          pushNow,
          onProgress,
          pushLabel
        );
      } else {
        const operations = buildWriteOperationsForChannel(
          uid,
          channel,
          pendingFolders,
          pendingVocabs,
          pushNow
        );
        await commitBatchOperations(operations, onProgress, pushLabel);
      }

      await dexieDb.transaction('rw', dexieDb.vocabularies, dexieDb.folders, async () => {
        if (pendingFolders.length > 0) {
          await dexieDb.folders.bulkPut(
            pendingFolders.map((f) => ({ ...f, syncStatus: 'synced' as const }))
          );
        }
        if (pendingVocabs.length > 0) {
          await dexieDb.vocabularies.bulkPut(
            pendingVocabs.map((v) => ({ ...v, syncStatus: 'synced' as const }))
          );
        }
      });

      serverUpdatedAt = pushNow;
    }

    const nextLastSyncedAt = Math.max(Date.now(), serverUpdatedAt);
    await setLastSyncedAt(uid, nextLastSyncedAt);

    const [allLocalVocabs, allLocalFolders] = await Promise.all([
      dexieDb.vocabularies.toArray(),
      dexieDb.folders.toArray(),
    ]);
    mirrorActiveRecordsToLocalStorage(allLocalVocabs, allLocalFolders);

    onProgress?.({
      phase: 'success',
      message: 'Đồng bộ hoàn tất',
      processed: pushTotal + pulledTotal,
      total: pushTotal + pulledTotal,
    });

    return {
      pushedVocabs: pendingVocabs.length,
      pushedFolders: pendingFolders.length,
      pulledVocabs: pulledVocabs.length,
      pulledFolders: pulledFolders.length,
      lastSyncedAt: nextLastSyncedAt,
      serverUpdatedAt,
    };
  });
}

/**
 * One-way Sync: Force Upload (Local overwrites Cloud completely)
 */
export async function forceUpload(
  uid: string,
  options?: SyncCallOptions
): Promise<DeltaSyncResult> {
  ensureOnlineAndSignedIn(uid);
  const onProgress = options?.onProgress;

  onProgress?.({
    phase: 'pushing',
    message: 'Đang chuẩn bị dữ liệu trên máy để ghi đè lên Cloud...',
    processed: 0,
    total: 0,
  });

  return runWithChannelFallback(uid, async (channel) => {
    const [localVocabs, localFolders] = await Promise.all([
      dexieDb.vocabularies.toArray(),
      dexieDb.folders.toArray(),
    ]);

    const now = Date.now();
    const activeVocabsCount = localVocabs.filter((v) => !v.isDeleted).length;
    const progressLabel = `Đang tải lên ${activeVocabsCount} từ (Ghi đè Cloud)`;

    if (channel === 'word_chunks_channel') {
      await pushAllToWordChunksChannel(
        uid,
        localVocabs,
        localFolders,
        now,
        onProgress,
        progressLabel
      );
    } else {
      const localVocabIds = new Set(localVocabs.map((v) => toSafeFirestoreDocId(v.id)));
      const localFolderIds = new Set(localFolders.map((f) => toSafeFirestoreDocId(f.id)));
      const deleteOperations: BatchOperation[] = [];

      if (channel === 'dedicated') {
        const [existingCloudVocabsSnap, existingCloudFoldersSnap] = await Promise.all([
          getDocs(collection(db, 'users', uid, 'vocabularies')),
          getDocs(collection(db, 'users', uid, 'folders')),
        ]);

        for (const cloudDoc of existingCloudVocabsSnap.docs) {
          if (!localVocabIds.has(cloudDoc.id)) {
            deleteOperations.push({ type: 'delete', ref: cloudDoc.ref });
          }
        }
        for (const cloudDoc of existingCloudFoldersSnap.docs) {
          if (!localFolderIds.has(cloudDoc.id)) {
            deleteOperations.push({ type: 'delete', ref: cloudDoc.ref });
          }
        }
      } else {
        const existingSnap = await getDocs(collection(db, 'users', uid, 'words'));
        for (const cloudDoc of existingSnap.docs) {
          const data = cloudDoc.data() as Record<string, any>;
          if (data.__deltaType === 'vocab') {
            const cleanId = toSafeFirestoreDocId(data.id || cloudDoc.id.replace(/^v_/, ''));
            if (!localVocabIds.has(cleanId)) {
              deleteOperations.push({ type: 'delete', ref: cloudDoc.ref });
            }
          } else if (data.__deltaType === 'folder') {
            const cleanId = toSafeFirestoreDocId(data.id || cloudDoc.id.replace(/^f_/, ''));
            if (!localFolderIds.has(cleanId)) {
              deleteOperations.push({ type: 'delete', ref: cloudDoc.ref });
            }
          }
        }
      }

      const stampedFolders = localFolders.map((f) => ({ ...f, updatedAt: f.updatedAt || now }));
      const stampedVocabs = localVocabs.map((v) => ({ ...v, updatedAt: v.updatedAt || now }));

      const operations: BatchOperation[] = [
        ...deleteOperations,
        ...buildWriteOperationsForChannel(uid, channel, stampedFolders, stampedVocabs, now),
      ];

      await commitBatchOperations(operations, onProgress, progressLabel);
    }

    await dexieDb.transaction('rw', dexieDb.vocabularies, dexieDb.folders, async () => {
      if (localFolders.length > 0) {
        await dexieDb.folders.bulkPut(
          localFolders.map((f) => ({ ...f, syncStatus: 'synced' as const }))
        );
      }
      if (localVocabs.length > 0) {
        await dexieDb.vocabularies.bulkPut(
          localVocabs.map((v) => ({ ...v, syncStatus: 'synced' as const }))
        );
      }
    });

    await setLastSyncedAt(uid, now);
    mirrorActiveRecordsToLocalStorage(localVocabs, localFolders);

    onProgress?.({
      phase: 'success',
      message: 'Đã tải toàn bộ dữ liệu từ máy lên Cloud',
      processed: localVocabs.length + localFolders.length,
      total: localVocabs.length + localFolders.length,
    });

    return {
      pushedVocabs: localVocabs.length,
      pushedFolders: localFolders.length,
      pulledVocabs: 0,
      pulledFolders: 0,
      lastSyncedAt: now,
      serverUpdatedAt: now,
    };
  });
}

/**
 * One-way Sync: Force Download (Clears local IndexedDB & downloads full Cloud dataset)
 */
export async function forceDownload(
  uid: string,
  options?: SyncCallOptions
): Promise<DeltaSyncResult> {
  ensureOnlineAndSignedIn(uid);
  const onProgress = options?.onProgress;

  onProgress?.({
    phase: 'pulling',
    message: 'Đang tải toàn bộ dữ liệu từ Cloud...',
    processed: 0,
    total: 0,
  });

  return runWithChannelFallback(uid, async (channel) => {
    const cloud = await readCloudDelta(uid, channel, 0);
    const now = Date.now();

    const downloadedVocabs: LocalVocabularyRecord[] = cloud.vocabs.map((data) =>
      normalizeWordToRecord(data, {
        updatedAt: typeof data.updatedAt === 'number' ? data.updatedAt : now,
        isDeleted: Boolean(data.isDeleted),
        syncStatus: 'synced',
      })
    );

    const downloadedFolders: LocalFolderRecord[] = cloud.folders.map((data) =>
      normalizeFolderToRecord(data, {
        updatedAt: typeof data.updatedAt === 'number' ? data.updatedAt : now,
        isDeleted: Boolean(data.isDeleted),
        syncStatus: 'synced',
      })
    );

    const totalCount = downloadedVocabs.length + downloadedFolders.length;
    onProgress?.({
      phase: 'merging',
      message: `Đang ghi ${downloadedVocabs.filter((v) => !v.isDeleted).length} từ về máy...`,
      processed: totalCount,
      total: totalCount,
    });

    await dexieDb.transaction('rw', dexieDb.vocabularies, dexieDb.folders, async () => {
      await dexieDb.vocabularies.clear();
      await dexieDb.folders.clear();
      if (downloadedFolders.length > 0) {
        await dexieDb.folders.bulkPut(downloadedFolders);
      }
      if (downloadedVocabs.length > 0) {
        await dexieDb.vocabularies.bulkPut(downloadedVocabs);
      }
    });

    const serverUpdatedAt = cloud.serverUpdatedAt || now;
    const syncStamp = Math.max(now, serverUpdatedAt);

    await setLastSyncedAt(uid, syncStamp);
    mirrorActiveRecordsToLocalStorage(downloadedVocabs, downloadedFolders);

    onProgress?.({
      phase: 'success',
      message: 'Đã tải toàn bộ dữ liệu từ Cloud về máy',
      processed: totalCount,
      total: totalCount,
    });

    return {
      pushedVocabs: 0,
      pushedFolders: 0,
      pulledVocabs: downloadedVocabs.length,
      pulledFolders: downloadedFolders.length,
      lastSyncedAt: syncStamp,
      serverUpdatedAt,
    };
  });
}
