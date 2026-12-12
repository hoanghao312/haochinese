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
  SyncAppExtras,
  SyncProgressUpdate,
} from '../types/sync';
import { SavedLesson, SyncTombstones, Token } from '../types';
import {
  computeWordChunkHash,
  createEmptyTombstones,
  getLessonActivityTimestamp,
  isUntouchedSampleWord,
  mergeCustomDict,
  mergeLessons,
  mergeMissingWords,
  mergeTombstones,
  normalizeSyncTombstones,
  pruneTombstones,
} from '../utils/sync';
import { compactMainDataForFirestore } from '../utils/firestore';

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
  localExtras?: SyncAppExtras;
  hasPendingExtras?: boolean;
}

type BatchOperation =
  | { type: 'set'; ref: ReturnType<typeof doc>; data: Record<string, any>; merge?: boolean }
  | { type: 'delete'; ref: ReturnType<typeof doc> };

const preferredChannelByUid = new Map<string, CloudSyncChannel>();

export function clearPreferredCloudChannel(uid?: string): void {
  if (uid) {
    preferredChannelByUid.delete(uid);
  } else {
    preferredChannelByUid.clear();
  }
}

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
  if (typeof val !== 'number' || Number.isNaN(val) || !Number.isFinite(val)) return undefined;
  return Math.max(0, val);
}

function sanitizeOptionalNumber(val: unknown): number | undefined {
  if (typeof val !== 'number' || Number.isNaN(val) || !Number.isFinite(val)) return undefined;
  return val;
}

function toCloudVocabPayload(record: LocalVocabularyRecord, forceSafeId = false): CloudVocabularyDoc {
  const { syncStatus: _syncStatus, ...rest } = record;
  const resolvedId = forceSafeId ? toSafeFirestoreDocId(record.id) : String(record.id).slice(0, 200);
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
    id: resolvedId,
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
        : sanitizeOptionalNumber(record.lastPracticeScore),
    isKnown: Boolean(record.isKnown),
    isSuspended: typeof record.isSuspended === 'boolean' ? record.isSuspended : undefined,
    nextReviewDateZhVi: sanitizeOptionalNumber(record.nextReviewDateZhVi),
    intervalZhVi: sanitizeOptionalNumber(record.intervalZhVi),
    repetitionCountZhVi: sanitizeOptionalNumber(record.repetitionCountZhVi),
    easinessFactorZhVi: sanitizeOptionalNumber(record.easinessFactorZhVi),
    nextReviewDateViZh: sanitizeOptionalNumber(record.nextReviewDateViZh),
    intervalViZh: sanitizeOptionalNumber(record.intervalViZh),
    repetitionCountViZh: sanitizeOptionalNumber(record.repetitionCountViZh),
    easinessFactorViZh: sanitizeOptionalNumber(record.easinessFactorViZh),
    updatedAt: sanitizeOptionalNonNegative(record.updatedAt) ?? Date.now(),
    isDeleted: Boolean(record.isDeleted),
  }) as CloudVocabularyDoc;
}

function toCloudFolderPayload(record: LocalFolderRecord, forceSafeId = false): CloudFolderDoc {
  const resolvedId = forceSafeId ? toSafeFirestoreDocId(record.id) : String(record.id).slice(0, 200);
  return stripUndefinedDeep({
    id: resolvedId,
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

interface PrefetchedCloudRoot {
  userData: Record<string, any>;
  metaData: Record<string, any> | null;
  ankiMetaUpdatedAt: number;
  graves: SyncTombstones;
  savedLessons: SavedLesson[];
  customDict: Record<string, Partial<Token>>;
  historicalMissingWords: Token[];
  hasLegacyChunkData: boolean;
}

interface CloudDeltaBundle {
  vocabs: CloudVocabularyDoc[];
  folders: CloudFolderDoc[];
  serverUpdatedAt: number;
  root: PrefetchedCloudRoot;
  sourceChannel: CloudSyncChannel;
}

async function readUserRootAndMeta(uid: string): Promise<PrefetchedCloudRoot> {
  const userDocRef = doc(db, 'users', uid);
  const metaRef = doc(db, 'users', uid, 'words', ANKI_SYNC_META_DOC_ID);

  const [userSnap, metaSnap] = await Promise.all([
    getDoc(userDocRef),
    getDoc(metaRef).catch(() => null),
  ]);

  const userData = userSnap.exists() ? (userSnap.data() as Record<string, any>) : {};
  const metaData =
    metaSnap && metaSnap.exists() ? (metaSnap.data() as Record<string, any>) : null;
  const ankiMetaUpdatedAt =
    (typeof metaData?.updatedAt === 'number' ? metaData.updatedAt : 0) || 0;
  const graves = normalizeSyncTombstones(metaData?.graves);
  const savedLessons = Array.isArray(userData.savedLessons)
    ? (userData.savedLessons as SavedLesson[])
    : [];
  const customDict =
    userData.customDict && typeof userData.customDict === 'object'
      ? (userData.customDict as Record<string, Partial<Token>>)
      : {};
  const historicalMissingWords = Array.isArray(userData.historicalMissingWords)
    ? (userData.historicalMissingWords as Token[])
    : [];

  const hasLegacyChunkData = Boolean(
    (typeof userData.totalWordChunks === 'number' && userData.totalWordChunks > 0) ||
      (Array.isArray(userData.savedWords) && userData.savedWords.length > 0) ||
      (Array.isArray(userData.folders) && userData.folders.length > 0) ||
      (Array.isArray(userData.lessonFolders) && userData.lessonFolders.length > 0)
  );

  return {
    userData,
    metaData,
    ankiMetaUpdatedAt,
    graves,
    savedLessons,
    customDict,
    historicalMissingWords,
    hasLegacyChunkData,
  };
}

function mergeCloudVocabSources(
  sources: CloudVocabularyDoc[][],
  gravesWords: Record<string, number> = {}
): CloudVocabularyDoc[] {
  const merged = new Map<string, CloudVocabularyDoc>();

  for (const list of sources) {
    for (const rawItem of list) {
      if (!rawItem || typeof rawItem !== 'object' || !rawItem.id) continue;
      const key = toSafeFirestoreDocId(rawItem.id);
      const itemTs = typeof rawItem.updatedAt === 'number' ? rawItem.updatedAt : 0;
      const graveTs = gravesWords[rawItem.id] || (rawItem.text ? gravesWords[rawItem.text] : 0) || 0;
      const resolvedTs = Math.max(itemTs, graveTs);
      const resolvedItem: CloudVocabularyDoc = {
        ...rawItem,
        updatedAt: resolvedTs,
        isDeleted: Boolean(rawItem.isDeleted || graveTs > itemTs),
      };

      const existing = merged.get(key);
      if (!existing || resolvedTs >= (existing.updatedAt || 0)) {
        merged.set(key, resolvedItem);
      }
    }
  }

  return Array.from(merged.values());
}

function mergeCloudFolderSources(
  sources: CloudFolderDoc[][],
  gravesFolders: Record<string, number> = {}
): CloudFolderDoc[] {
  const merged = new Map<string, CloudFolderDoc>();

  for (const list of sources) {
    for (const rawItem of list) {
      if (!rawItem || typeof rawItem !== 'object' || !rawItem.id) continue;
      const key = toSafeFirestoreDocId(rawItem.id);
      const itemTs = typeof rawItem.updatedAt === 'number' ? rawItem.updatedAt : 0;
      const graveTs = gravesFolders[rawItem.id] || 0;
      const resolvedTs = Math.max(itemTs, graveTs);
      const resolvedItem: CloudFolderDoc = {
        ...rawItem,
        updatedAt: resolvedTs,
        isDeleted: Boolean(rawItem.isDeleted || graveTs > itemTs),
      };

      const existing = merged.get(key);
      if (!existing || resolvedTs >= (existing.updatedAt || 0)) {
        merged.set(key, resolvedItem);
      }
    }
  }

  return Array.from(merged.values());
}

async function readFromWordChunksChannel(
  uid: string,
  prefetchedRoot?: PrefetchedCloudRoot,
  options?: { includeLegacyWordsFallback?: boolean }
): Promise<{
  vocabs: CloudVocabularyDoc[];
  folders: CloudFolderDoc[];
  serverUpdatedAt: number;
  root: PrefetchedCloudRoot;
}> {
  const root = prefetchedRoot || (await readUserRootAndMeta(uid));
  const chunksRef = collection(db, 'users', uid, 'word_chunks');
  const chunksSnap = await getDocs(chunksRef).catch(() => null);

  const userData = root.userData;
  const serverUpdatedAt = root.ankiMetaUpdatedAt;
  const gravesWords = root.graves.words || {};
  const gravesFolders = root.graves.folders || {};

  const chunkWords: CloudVocabularyDoc[] = [];
  const sortedChunks = chunksSnap
    ? [...chunksSnap.docs].sort((a, b) => {
        const ma = /^chunk_(\d+)$/.exec(a.id);
        const mb = /^chunk_(\d+)$/.exec(b.id);
        if (ma && mb) return parseInt(ma[1], 10) - parseInt(mb[1], 10);
        return a.id.localeCompare(b.id);
      })
    : [];

  const fallbackTs = serverUpdatedAt || Date.now();
  const seenChunkIds = new Set<string>();
  const seenChunkTexts = new Set<string>();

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
      seenChunkIds.add(rawW.id);
      if (typeof rawW.text === 'string' && rawW.text.trim()) {
        seenChunkTexts.add(rawW.text.trim());
      }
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
      const graveTs = gravesWords[rawW.id] || (rawW.text ? gravesWords[rawW.text] : 0) || 0;
      seenChunkIds.add(rawW.id);
      if (typeof rawW.text === 'string' && rawW.text.trim()) {
        seenChunkTexts.add(rawW.text.trim());
      }
      chunkWords.push({
        ...rawW,
        updatedAt: Math.max(wTs, graveTs),
        isDeleted: Boolean(rawW.isDeleted || graveTs > wTs),
      } as CloudVocabularyDoc);
    }
  }

  const legacySubWords: CloudVocabularyDoc[] = [];
  const legacySubFolders: CloudFolderDoc[] = [];

  if (options?.includeLegacyWordsFallback) {
    const wordsSnap = await getDocs(collection(db, 'users', uid, 'words')).catch(() => null);
    if (wordsSnap) {
      wordsSnap.forEach((snapDoc) => {
        const data = snapDoc.data() as Record<string, any>;
        if (snapDoc.id === ANKI_SYNC_META_DOC_ID || snapDoc.id === LEGACY_META_DOC_ID || data.__isAnkiSyncMeta || data.__deltaType === 'meta') {
          return;
        }
        if (data.__deltaType === 'folder') {
          const clean = stripDeltaTag(data) as CloudFolderDoc;
          const id = clean.id || snapDoc.id.replace(/^f_/, '');
          legacySubFolders.push({ ...clean, id });
          return;
        }
        const clean = (data.__deltaType === 'vocab' ? stripDeltaTag(data) : data) as CloudVocabularyDoc;
        const resolvedId = clean.id || (data.__deltaType === 'vocab' ? snapDoc.id.replace(/^v_/, '') : snapDoc.id);
        const textKey = typeof clean.text === 'string' ? clean.text.trim() : '';
        if (!clean.text && !clean.id) return;
        // Authoritative chunks take precedence over non-delta legacy copies
        if (data.__deltaType !== 'vocab' && (seenChunkIds.has(resolvedId) || (textKey && seenChunkTexts.has(textKey)))) {
          return;
        }
        const wTs =
          clean.updatedAt ||
          clean.lastModified ||
          clean.folderUpdatedAt ||
          clean.savedAt ||
          fallbackTs;
        legacySubWords.push({
          ...clean,
          id: resolvedId,
          updatedAt: wTs,
          isDeleted: Boolean(clean.isDeleted),
        });
      });
    }
  }

  const rawFoldersList = [
    ...(Array.isArray(userData.folders) ? userData.folders : []),
    ...(Array.isArray(userData.lessonFolders) ? userData.lessonFolders : []),
  ];

  const rootFolders: CloudFolderDoc[] = [];
  for (const rawF of rawFoldersList) {
    if (!rawF || typeof rawF !== 'object' || !rawF.id) continue;
    const fTs = rawF.updatedAt || rawF.createdAt || fallbackTs;
    const graveTs = gravesFolders[rawF.id] || 0;
    rootFolders.push({
      ...rawF,
      updatedAt: Math.max(fTs, graveTs),
      isDeleted: Boolean(rawF.isDeleted || graveTs > fTs),
    } as CloudFolderDoc);
  }

  return {
    vocabs: mergeCloudVocabSources([chunkWords, legacySubWords], gravesWords),
    folders: mergeCloudFolderSources([rootFolders, legacySubFolders], gravesFolders),
    serverUpdatedAt,
    root,
  };
}

async function readDedicatedSnapshot(
  uid: string,
  sinceUpdatedAt: number
): Promise<{
  vocabs: CloudVocabularyDoc[];
  folders: CloudFolderDoc[];
  serverUpdatedAt: number;
  initialized: boolean;
}> {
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
    initialized: metaSnap.exists() || vocabSnap.size > 0 || folderSnap.size > 0,
  };
}

async function readLegacyWordsDeltaSnapshot(
  uid: string,
  sinceUpdatedAt: number
): Promise<{
  vocabs: CloudVocabularyDoc[];
  folders: CloudFolderDoc[];
  serverUpdatedAt: number;
}> {
  const wordsCol = collection(db, 'users', uid, 'words');
  const syncInfoRef = doc(db, 'users', uid, 'words', LEGACY_META_DOC_ID);
  const deltaQuery =
    sinceUpdatedAt > 0 ? query(wordsCol, where('updatedAt', '>', sinceUpdatedAt)) : wordsCol;

  const [deltaSnap, metaSnap] = await Promise.all([getDocs(deltaQuery), getDoc(syncInfoRef)]);
  const vocabs: CloudVocabularyDoc[] = [];
  const folders: CloudFolderDoc[] = [];

  deltaSnap.forEach((snapDoc) => {
    const data = snapDoc.data() as Record<string, any>;
    if (
      snapDoc.id === ANKI_SYNC_META_DOC_ID ||
      snapDoc.id === LEGACY_META_DOC_ID ||
      data.__isAnkiSyncMeta ||
      data.__deltaType === 'meta'
    ) {
      return;
    }
    if (data.__deltaType === 'vocab') {
      const clean = stripDeltaTag(data) as CloudVocabularyDoc;
      vocabs.push({ ...clean, id: clean.id || snapDoc.id.replace(/^v_/, '') });
    } else if (data.__deltaType === 'folder') {
      const clean = stripDeltaTag(data) as CloudFolderDoc;
      folders.push({ ...clean, id: clean.id || snapDoc.id.replace(/^f_/, '') });
    } else if (sinceUpdatedAt === 0 && (data.text || data.id)) {
      const clean = data as CloudVocabularyDoc;
      vocabs.push({
        ...clean,
        id: clean.id || snapDoc.id,
        updatedAt: clean.updatedAt || clean.lastModified || clean.folderUpdatedAt || clean.savedAt || Date.now(),
        isDeleted: Boolean(clean.isDeleted),
      });
    }
  });

  const serverUpdatedAt =
    (metaSnap.exists() ? (metaSnap.data() as CloudSyncInfoMeta).lastServerUpdatedAt : 0) || 0;

  return { vocabs, folders, serverUpdatedAt };
}

async function readCloudDelta(
  uid: string,
  channel: CloudSyncChannel,
  sinceUpdatedAt: number,
  prefetchedRoot?: PrefetchedCloudRoot
): Promise<CloudDeltaBundle> {
  const root = prefetchedRoot || (await readUserRootAndMeta(uid));

  if (channel === 'dedicated') {
    const dedicated = await readDedicatedSnapshot(uid, sinceUpdatedAt);

    if (sinceUpdatedAt === 0) {
      const shouldProbeLegacySources =
        !dedicated.initialized ||
        root.hasLegacyChunkData ||
        root.ankiMetaUpdatedAt > 0 ||
        (dedicated.vocabs.length === 0 && dedicated.folders.length === 0);

      if (shouldProbeLegacySources) {
        try {
          const chunkData = await readFromWordChunksChannel(uid, root, {
            includeLegacyWordsFallback: true,
          });
          // Merge older word_chunks/words sources first, then dedicated so newer dedicated edits win
          const mergedVocabs = mergeCloudVocabSources(
            [chunkData.vocabs, dedicated.vocabs],
            root.graves.words
          );
          const mergedFolders = mergeCloudFolderSources(
            [chunkData.folders, dedicated.folders],
            root.graves.folders
          );
          const maxTs = Math.max(dedicated.serverUpdatedAt, chunkData.serverUpdatedAt);
          return {
            vocabs: mergedVocabs,
            folders: mergedFolders,
            serverUpdatedAt: maxTs,
            root,
            sourceChannel:
              dedicated.vocabs.length === 0 && dedicated.folders.length === 0 && chunkData.vocabs.length > 0
                ? 'word_chunks_channel'
                : 'dedicated',
          };
        } catch {
          // Fall back cleanly to dedicated snapshot if legacy channels fail
        }
      }
    } else if (root.ankiMetaUpdatedAt > sinceUpdatedAt) {
      // Another legacy client (word_chunks) updated Cloud after our lastSyncedAt
      try {
        const chunkData = await readFromWordChunksChannel(uid, root, {
          includeLegacyWordsFallback: false,
        });
        const deltaChunkVocabs = chunkData.vocabs.filter((v) => (v.updatedAt || 0) > sinceUpdatedAt);
        const deltaChunkFolders = chunkData.folders.filter((f) => (f.updatedAt || 0) > sinceUpdatedAt);
        return {
          vocabs: mergeCloudVocabSources([deltaChunkVocabs, dedicated.vocabs], root.graves.words),
          folders: mergeCloudFolderSources([deltaChunkFolders, dedicated.folders], root.graves.folders),
          serverUpdatedAt: Math.max(dedicated.serverUpdatedAt, chunkData.serverUpdatedAt),
          root,
          sourceChannel: 'dedicated',
        };
      } catch {
        // Continue with dedicated delta only
      }
    }

    return {
      vocabs: dedicated.vocabs,
      folders: dedicated.folders,
      serverUpdatedAt: Math.max(dedicated.serverUpdatedAt, root.ankiMetaUpdatedAt),
      root,
      sourceChannel: 'dedicated',
    };
  }

  if (channel === 'word_chunks_channel') {
    const chunkData = await readFromWordChunksChannel(uid, root, {
      includeLegacyWordsFallback: sinceUpdatedAt === 0,
    });
    if (sinceUpdatedAt > 0) {
      return {
        vocabs: chunkData.vocabs.filter((v) => (v.updatedAt || 0) > sinceUpdatedAt),
        folders: chunkData.folders.filter((f) => (f.updatedAt || 0) > sinceUpdatedAt),
        serverUpdatedAt: chunkData.serverUpdatedAt,
        root,
        sourceChannel: 'word_chunks_channel',
      };
    }
    return { ...chunkData, sourceChannel: 'word_chunks_channel' };
  }

  // `legacy_words_channel`: authorized `users/{uid}/words` subcollection + `word_chunks`
  const legacy = await readLegacyWordsDeltaSnapshot(uid, sinceUpdatedAt);

  if (sinceUpdatedAt === 0 || root.ankiMetaUpdatedAt > sinceUpdatedAt) {
    try {
      const chunkData = await readFromWordChunksChannel(uid, root, {
        includeLegacyWordsFallback: false,
      });
      const relevantChunkVocabs =
        sinceUpdatedAt === 0
          ? chunkData.vocabs
          : chunkData.vocabs.filter((v) => (v.updatedAt || 0) > sinceUpdatedAt);
      const relevantChunkFolders =
        sinceUpdatedAt === 0
          ? chunkData.folders
          : chunkData.folders.filter((f) => (f.updatedAt || 0) > sinceUpdatedAt);

      return {
        vocabs: mergeCloudVocabSources([relevantChunkVocabs, legacy.vocabs], root.graves.words),
        folders: mergeCloudFolderSources([relevantChunkFolders, legacy.folders], root.graves.folders),
        serverUpdatedAt: Math.max(legacy.serverUpdatedAt, chunkData.serverUpdatedAt),
        root,
        sourceChannel:
          legacy.vocabs.length === 0 && legacy.folders.length === 0 && relevantChunkVocabs.length > 0
            ? 'word_chunks_channel'
            : 'legacy_words_channel',
      };
    } catch {
      // Ignore if chunks cannot be read
    }
  }

  return {
    vocabs: legacy.vocabs,
    folders: legacy.folders,
    serverUpdatedAt: Math.max(legacy.serverUpdatedAt, root.ankiMetaUpdatedAt),
    root,
    sourceChannel: 'legacy_words_channel',
  };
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
        data: toCloudFolderPayload(folder, true),
      })),
      ...vocabs.map((vocab) => ({
        type: 'set' as const,
        ref: doc(db, 'users', uid, 'vocabularies', toSafeFirestoreDocId(vocab.id)),
        data: toCloudVocabPayload(vocab, true),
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

function buildTombstonesWithDexieRecords(
  vocabs: LocalVocabularyRecord[],
  folders: LocalFolderRecord[],
  baseTombstones: SyncTombstones,
  fallbackTs: number
): SyncTombstones {
  const words = { ...(baseTombstones?.words || {}) };
  const folderMap = { ...(baseTombstones?.folders || {}) };
  const lessons = { ...(baseTombstones?.lessons || {}) };

  for (const v of vocabs) {
    const ts = v.updatedAt || fallbackTs;
    if (v.isDeleted) {
      words[v.id] = Math.max(words[v.id] || 0, ts);
    } else if (words[v.id] && ts > words[v.id]) {
      delete words[v.id];
    }
  }
  for (const f of folders) {
    const ts = f.updatedAt || fallbackTs;
    if (f.isDeleted) {
      folderMap[f.id] = Math.max(folderMap[f.id] || 0, ts);
    } else if (folderMap[f.id] && ts > folderMap[f.id]) {
      delete folderMap[f.id];
    }
  }

  return pruneTombstones({ words, folders: folderMap, lessons }, fallbackTs);
}

function filterAndMergeExtras(
  localExtras: SyncAppExtras | undefined,
  root: PrefetchedCloudRoot,
  activeFolders: LocalFolderRecord[],
  now: number
): {
  mergedExtras: SyncAppExtras;
  pulledLessonsCount: number;
  shouldPushExtrasToCloud: boolean;
} {
  const combinedGraves = mergeTombstones(localExtras?.tombstones, root.graves);
  const localLessons = Array.isArray(localExtras?.savedLessons) ? localExtras.savedLessons : [];
  const cloudLessons = Array.isArray(root.savedLessons) ? root.savedLessons : [];
  const activeFolderIdSet = new Set(activeFolders.map((f) => f.id));

  // Resurrect tombstones ONLY if a lesson itself was modified after deletion timestamp
  const survivingGraves: SyncTombstones = {
    words: { ...combinedGraves.words },
    folders: { ...combinedGraves.folders },
    lessons: { ...combinedGraves.lessons },
  };
  for (const lesson of [...localLessons, ...cloudLessons]) {
    if (!lesson?.id) continue;
    const delTs = survivingGraves.lessons[lesson.id] || 0;
    const itemTs = getLessonActivityTimestamp(lesson);
    if (delTs > 0 && itemTs > delTs) {
      delete survivingGraves.lessons[lesson.id];
    }
  }

  const deletedLessonIds = Object.keys(survivingGraves.lessons);
  const mergedLessons = mergeLessons(localLessons, cloudLessons, deletedLessonIds)
    .filter((l) => {
      if (!l?.id) return false;
      const delTs = survivingGraves.lessons[l.id] || 0;
      const itemTs = getLessonActivityTimestamp(l);
      return !(delTs > 0 && delTs >= itemTs);
    })
    .map((l) => {
      const copy: SavedLesson = { ...l };
      if (copy.folderId && !activeFolderIdSet.has(copy.folderId)) {
        copy.folderId = null;
      }
      return copy;
    });

  const mergedCustomDict = mergeCustomDict(localExtras?.customDict || {}, root.customDict || {});
  const mergedMissingWords = mergeMissingWords(
    localExtras?.historicalMissingWords || [],
    root.historicalMissingWords || []
  );

  const mergedExtras: SyncAppExtras = {
    savedLessons: mergedLessons,
    customDict: mergedCustomDict,
    historicalMissingWords: mergedMissingWords,
    tombstones: survivingGraves,
  };

  const localById = new Map(localLessons.filter((l) => l?.id).map((l) => [l.id, l]));
  const pulledLessonsCount = mergedLessons.filter((l) => {
    const localLesson = localById.get(l.id);
    return !localLesson || getLessonActivityTimestamp(l) > getLessonActivityTimestamp(localLesson);
  }).length;

  const toSigLessons = (lessons: SavedLesson[]) =>
    lessons
      .map(({ tokens: _t, ...rest }) => rest)
      .sort((a, b) => String(a.id).localeCompare(String(b.id)));

  const cloudSig = computeWordChunkHash([
    {
      savedLessons: toSigLessons(cloudLessons),
      customDict: root.customDict || {},
      historicalMissingWords: root.historicalMissingWords || [],
      lessonGraves: root.graves.lessons || {},
    },
  ]);
  const mergedSig = computeWordChunkHash([
    {
      savedLessons: toSigLessons(mergedLessons),
      customDict: mergedCustomDict,
      historicalMissingWords: mergedMissingWords,
      lessonGraves: survivingGraves.lessons || {},
    },
  ]);

  return {
    mergedExtras,
    pulledLessonsCount,
    shouldPushExtrasToCloud: Boolean(localExtras && cloudSig !== mergedSig),
  };
}

async function syncUserRootExtrasAndOptionalChunks(
  uid: string,
  params: {
    activeVocabs?: LocalVocabularyRecord[];
    activeFolders: LocalFolderRecord[];
    extras: SyncAppExtras;
    serverTimestamp: number;
    writeWordChunks: boolean;
    onProgress?: SyncProgressCallback;
    progressPrefix?: string;
  }
): Promise<void> {
  const activeCloudFolders = params.activeFolders
    .filter((f) => !f.isDeleted)
    .map((f) => toCloudFolderPayload(f));

  const mainPayloadInput: Record<string, any> = {
    folders: activeCloudFolders,
    savedLessons: params.extras.savedLessons,
    customDict: params.extras.customDict,
    historicalMissingWords: params.extras.historicalMissingWords,
  };

  if (params.writeWordChunks && params.activeVocabs) {
    const activeCloudVocabs = params.activeVocabs
      .filter((v) => !v.isDeleted)
      .map((v) => toCloudVocabPayload(v));
    const chunks = packWordsIntoChunks(activeCloudVocabs);
    const existingChunksSnap = await getDocs(collection(db, 'users', uid, 'word_chunks')).catch(() => null);

    mainPayloadInput.totalWordChunks = chunks.length;
    mainPayloadInput.hasMigratedToChunks = true;

    const operations: BatchOperation[] = [
      {
        type: 'set',
        ref: doc(db, 'users', uid),
        merge: true,
        data: compactMainDataForFirestore(mainPayloadInput),
      },
      ...chunks.map((chunkWords, idx) => ({
        type: 'set' as const,
        ref: doc(db, 'users', uid, 'word_chunks', `chunk_${idx}`),
        data: { words: chunkWords },
      })),
    ];

    if (existingChunksSnap) {
      for (const existingDoc of existingChunksSnap.docs) {
        const m = /^chunk_(\d+)$/.exec(existingDoc.id);
        if (!m || parseInt(m[1], 10) >= chunks.length) {
          operations.push({ type: 'delete', ref: existingDoc.ref });
        }
      }
    }

    await commitBatchOperations(
      operations,
      params.onProgress,
      params.progressPrefix || 'Đang đồng bộ lên Cloud'
    );
  } else {
    const cleanMain = compactMainDataForFirestore(mainPayloadInput);
    await setDoc(doc(db, 'users', uid), cleanMain, { merge: true });
  }

  try {
    await setDoc(
      doc(db, 'users', uid, 'words', ANKI_SYNC_META_DOC_ID),
      stripUndefinedDeep({
        __isAnkiSyncMeta: true,
        updatedAt: params.serverTimestamp,
        graves: params.extras.tombstones,
      }),
      { merge: true }
    );
  } catch {
    // Best-effort metadata update
  }
}

export async function getCloudSnapshotSummary(uid: string): Promise<CloudSnapshotSummary> {
  ensureOnlineAndSignedIn(uid);
  return runWithChannelFallback(uid, async (channel) => {
    const cloud = await readCloudDelta(uid, channel, 0);
    const activeLessonCount = cloud.root.savedLessons.filter((l) => {
      if (!l?.id) return false;
      const delTs = cloud.root.graves.lessons[l.id] || 0;
      const itemTs = getLessonActivityTimestamp(l);
      return !(delTs > 0 && delTs >= itemTs);
    }).length;

    return {
      vocabCount: cloud.vocabs.filter((v) => !v.isDeleted).length,
      folderCount: cloud.folders.filter((f) => !f.isDeleted).length,
      lessonCount: activeLessonCount,
      lastServerUpdatedAt: cloud.serverUpdatedAt || null,
      sourceChannel: cloud.sourceChannel,
    };
  });
}

/**
 * Delta Sync (Anki-style bidirectional sync):
 * 1. Pull changes since `lastSyncedAt` (or initial state across all compatible channels when local is empty)
 * 2. Merge with local Dexie + lessons/customDict using Last-Write-Wins
 * 3. Push remaining local `syncStatus === 'pending'` records & extras in <=500-op `writeBatch` chunks
 * 4. Automatically falls back through Cloud channels if deployed Firestore Rules restrict a path
 */
export async function syncDelta(
  uid: string,
  options?: SyncCallOptions
): Promise<DeltaSyncResult> {
  ensureOnlineAndSignedIn(uid);
  const onProgress = options?.onProgress;

  const [lastSyncedAt, dexieVocabCount, dexieFolderCount] = await Promise.all([
    getLastSyncedAt(uid),
    dexieDb.vocabularies.count(),
    dexieDb.folders.count(),
  ]);

  const sampleCheckVocabs =
    dexieVocabCount > 0 && dexieVocabCount <= 10
      ? await dexieDb.vocabularies.toArray()
      : [];
  const hasOnlyUntouchedSamples =
    dexieVocabCount === 0 ||
    sampleCheckVocabs.every((v) => !v.isDeleted && isUntouchedSampleWord(v));

  const localLessonCount = options?.localExtras?.savedLessons?.length || 0;
  const localLessonTombstonesCount = Object.keys(options?.localExtras?.tombstones?.lessons || {}).length;
  const isLocalCompletelyBlank =
    hasOnlyUntouchedSamples &&
    dexieFolderCount === 0 &&
    localLessonCount === 0 &&
    localLessonTombstonesCount === 0;

  // Never let a stale timestamp from an empty sync block pulling Cloud data onto a blank device
  const effectiveSinceUpdatedAt = isLocalCompletelyBlank ? 0 : lastSyncedAt;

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
      root,
      sourceChannel,
    } = await readCloudDelta(uid, channel, effectiveSinceUpdatedAt);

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

      if (pulledVocabs.some((v) => !v.isDeleted && !String(v.id || '').startsWith('sample-'))) {
        const existingSamples = await dexieDb.vocabularies
          .filter((v) => !v.isDeleted && isUntouchedSampleWord(v))
          .toArray();
        if (existingSamples.length > 0) {
          await dexieDb.vocabularies.bulkDelete(existingSamples.map((s) => s.id));
        }
      }

      if (effectiveSinceUpdatedAt > 0 && root.ankiMetaUpdatedAt > effectiveSinceUpdatedAt) {
        const graveWordEntries = Object.entries(root.graves.words || {});
        for (const [keyOrId, delTs] of graveWordEntries) {
          if (!delTs || delTs <= effectiveSinceUpdatedAt) continue;
          const byId = await dexieDb.vocabularies.get(keyOrId);
          const matches = byId
            ? [byId]
            : await dexieDb.vocabularies.where('text').equals(keyOrId).toArray();
          for (const localVocab of matches) {
            if (!localVocab.isDeleted && delTs >= (localVocab.updatedAt || 0)) {
              await dexieDb.vocabularies.put({
                ...localVocab,
                updatedAt: delTs,
                isDeleted: true,
                syncStatus: 'synced',
              });
            }
          }
        }
        const graveFolderEntries = Object.entries(root.graves.folders || {});
        for (const [folderId, delTs] of graveFolderEntries) {
          if (!delTs || delTs <= effectiveSinceUpdatedAt) continue;
          const localFolder = await dexieDb.folders.get(folderId);
          if (localFolder && !localFolder.isDeleted && delTs >= (localFolder.updatedAt || 0)) {
            await dexieDb.folders.put({
              ...localFolder,
              updatedAt: delTs,
              isDeleted: true,
              syncStatus: 'synced',
            });
          }
        }
      }
    });

    const [pendingVocabs, pendingFolders, allFoldersAfterPull] = await Promise.all([
      dexieDb.vocabularies.where('syncStatus').equals('pending').toArray(),
      dexieDb.folders.where('syncStatus').equals('pending').toArray(),
      dexieDb.folders.toArray(),
    ]);

    const pushTotal = pendingVocabs.length + pendingFolders.length;
    let serverUpdatedAt = maxServerTs;
    const activeFoldersAfterPull = allFoldersAfterPull.filter((f) => !f.isDeleted);
    const now = Math.max(Date.now(), maxServerTs + 1);

    const { mergedExtras, pulledLessonsCount, shouldPushExtrasToCloud } = filterAndMergeExtras(
      options?.localExtras,
      root,
      activeFoldersAfterPull,
      now
    );

    if (pushTotal > 0) {
      const pushLabel =
        pendingVocabs.length > 0
          ? `Đang đẩy ${pendingVocabs.length} từ${pendingFolders.length > 0 ? ` và ${pendingFolders.length} thư mục` : ''}`
          : `Đang đẩy ${pendingFolders.length} thư mục`;

      if (channel === 'word_chunks_channel') {
        const allVocabsNow = await dexieDb.vocabularies.toArray();
        const combinedTombstones = buildTombstonesWithDexieRecords(
          allVocabsNow,
          allFoldersAfterPull,
          mergedExtras.tombstones,
          now
        );
        await syncUserRootExtrasAndOptionalChunks(uid, {
          activeVocabs: allVocabsNow,
          activeFolders: allFoldersAfterPull,
          extras: { ...mergedExtras, tombstones: combinedTombstones },
          serverTimestamp: now,
          writeWordChunks: true,
          onProgress,
          progressPrefix: pushLabel,
        });
      } else {
        const operations = buildWriteOperationsForChannel(
          uid,
          channel,
          pendingFolders,
          pendingVocabs,
          now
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

      serverUpdatedAt = now;
    }

    const [allLocalVocabs, allLocalFolders] = await Promise.all([
      dexieDb.vocabularies.toArray(),
      dexieDb.folders.toArray(),
    ]);

    const finalTombstones = buildTombstonesWithDexieRecords(
      allLocalVocabs,
      allLocalFolders,
      mergedExtras.tombstones,
      now
    );
    const finalExtras: SyncAppExtras = {
      ...mergedExtras,
      tombstones: finalTombstones,
    };

    const needsRootExtrasWrite =
      !(channel === 'word_chunks_channel' && pushTotal > 0) &&
      (options?.hasPendingExtras ||
        shouldPushExtrasToCloud ||
        (channel !== 'word_chunks_channel' && pendingFolders.length > 0));

    if (needsRootExtrasWrite) {
      await syncUserRootExtrasAndOptionalChunks(uid, {
        activeFolders: allLocalFolders,
        extras: finalExtras,
        serverTimestamp: Math.max(now, serverUpdatedAt),
        writeWordChunks: false,
      });
      serverUpdatedAt = Math.max(serverUpdatedAt, now);
    }

    const nextLastSyncedAt = Math.max(Date.now(), serverUpdatedAt);
    await setLastSyncedAt(uid, nextLastSyncedAt);

    mirrorActiveRecordsToLocalStorage(allLocalVocabs, allLocalFolders);

    onProgress?.({
      phase: 'success',
      message: 'Đồng bộ hoàn tất',
      processed: pushTotal + pulledTotal + pulledLessonsCount,
      total: pushTotal + pulledTotal + pulledLessonsCount,
    });

    return {
      pushedVocabs: pendingVocabs.length,
      pushedFolders: pendingFolders.length,
      pulledVocabs: pulledVocabs.length,
      pulledFolders: pulledFolders.length,
      pushedLessons: options?.hasPendingExtras || shouldPushExtrasToCloud ? finalExtras.savedLessons.length : 0,
      pulledLessons: pulledLessonsCount,
      lastSyncedAt: nextLastSyncedAt,
      serverUpdatedAt,
      extras: finalExtras,
      sourceChannel,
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

    const extrasPayload: SyncAppExtras = {
      savedLessons: options?.localExtras?.savedLessons || [],
      customDict: options?.localExtras?.customDict || {},
      historicalMissingWords: options?.localExtras?.historicalMissingWords || [],
      tombstones: buildTombstonesWithDexieRecords(
        localVocabs,
        localFolders,
        options?.localExtras?.tombstones || createEmptyTombstones(),
        now
      ),
    };

    if (channel === 'word_chunks_channel') {
      await syncUserRootExtrasAndOptionalChunks(uid, {
        activeVocabs: localVocabs,
        activeFolders: localFolders,
        extras: extrasPayload,
        serverTimestamp: now,
        writeWordChunks: true,
        onProgress,
        progressPrefix: progressLabel,
      });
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

      // Keep users/{uid} (savedLessons, customDict, historicalMissingWords) & word_chunks synchronized
      await syncUserRootExtrasAndOptionalChunks(uid, {
        activeVocabs: localVocabs,
        activeFolders: localFolders,
        extras: extrasPayload,
        serverTimestamp: now,
        writeWordChunks: true,
      });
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
      processed: localVocabs.length + localFolders.length + extrasPayload.savedLessons.length,
      total: localVocabs.length + localFolders.length + extrasPayload.savedLessons.length,
    });

    return {
      pushedVocabs: localVocabs.length,
      pushedFolders: localFolders.length,
      pulledVocabs: 0,
      pulledFolders: 0,
      pushedLessons: extrasPayload.savedLessons.length,
      pulledLessons: 0,
      lastSyncedAt: now,
      serverUpdatedAt: now,
      extras: extrasPayload,
      sourceChannel: channel,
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

    const activeFolders = downloadedFolders.filter((f) => !f.isDeleted);
    const activeFolderIds = new Set(activeFolders.map((f) => f.id));
    const graves = cloud.root.graves;
    const downloadedLessons: SavedLesson[] = cloud.root.savedLessons
      .filter((l) => {
        if (!l?.id) return false;
        const delTs = graves.lessons[l.id] || 0;
        const itemTs = getLessonActivityTimestamp(l);
        return !(delTs > 0 && delTs >= itemTs);
      })
      .map((l) => {
        const copy: SavedLesson = { ...l };
        if (copy.folderId && !activeFolderIds.has(copy.folderId)) {
          copy.folderId = null;
        }
        return copy;
      });

    const totalCount =
      downloadedVocabs.length + downloadedFolders.length + downloadedLessons.length;
    onProgress?.({
      phase: 'merging',
      message: `Đang ghi ${downloadedVocabs.filter((v) => !v.isDeleted).length} từ và ${downloadedLessons.length} bài học về máy...`,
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

    const downloadedExtras: SyncAppExtras = {
      savedLessons: downloadedLessons,
      customDict: cloud.root.customDict || {},
      historicalMissingWords: cloud.root.historicalMissingWords || [],
      tombstones: buildTombstonesWithDexieRecords(
        downloadedVocabs,
        downloadedFolders,
        graves,
        syncStamp
      ),
    };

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
      pushedLessons: 0,
      pulledLessons: downloadedLessons.length,
      lastSyncedAt: syncStamp,
      serverUpdatedAt,
      extras: downloadedExtras,
      sourceChannel: cloud.sourceChannel,
    };
  });
}
