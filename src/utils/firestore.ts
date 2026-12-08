import {
  getFirestore,
  doc,
  setDoc,
  getDoc,
  collection,
  getDocs,
  deleteDoc,
  onSnapshot,
  setLogLevel,
  deleteField,
  DocumentSnapshot,
  QuerySnapshot,
  DocumentData,
} from 'firebase/firestore';
setLogLevel('silent');
import { app, auth } from './auth';
import firebaseConfig from '../../firebase-applet-config.json';
import { SyncTombstones } from '../types';
import {
  computeWordChunkHash,
  computeSyncDataHash,
  createEmptyTombstones,
  normalizeSyncTombstones,
  pruneTombstones,
} from './sync';

export const ANKI_SYNC_META_DOC_ID = "anki_sync_meta_v1";

export interface AnkiCloudSyncMeta {
  __isAnkiSyncMeta: true;
  revision: number;
  clientId: string;
  checksum: string;
  updatedAt: number;
  graves: SyncTombstones;
  chunkHashes: string[];
  totalChunks: number;
}

interface SyncWriteTracker {
  chunkHashes: string[];
  mainDocHash: string;
  totalChunks: number;
  migratedToChunks: boolean;
}

const syncTrackerByUid = new Map<string, SyncWriteTracker>();
const selfPushedMarkersByUid = new Map<string, Set<string>>();

export function getOrCreateSyncClientId(): string {
  if (typeof window === "undefined") return "server-client";
  try {
    const key = "thao_mochi_anki_sync_client_id";
    let existing = window.localStorage.getItem(key);
    if (!existing) {
      existing = typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
        ? crypto.randomUUID()
        : `client-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      window.localStorage.setItem(key, existing);
    }
    return existing;
  } catch {
    return `client-${Date.now()}`;
  }
}

function recordSelfPushMarker(uid: string, revision: number, checksum: string) {
  let set = selfPushedMarkersByUid.get(uid);
  if (!set) {
    set = new Set<string>();
    selfPushedMarkersByUid.set(uid, set);
  }
  const key = `${revision}:${checksum}`;
  set.add(key);
  if (set.size > 30) {
    const oldest = set.values().next().value;
    if (oldest) set.delete(oldest);
  }
}

function isSelfPushMarker(uid: string, revision?: number, checksum?: string): boolean {
  if (!revision || !checksum) return false;
  return selfPushedMarkersByUid.get(uid)?.has(`${revision}:${checksum}`) ?? false;
}

const db = getFirestore(app, firebaseConfig.firestoreDatabaseId || "(default)");

function stripUndefinedDeep<T>(value: T): T {
  if (value === null || typeof value !== 'object') {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => stripUndefinedDeep(item)) as unknown as T;
  }
  // Preserve Firebase sentinel objects (e.g. deleteField()) without cloning
  if (Object.getPrototypeOf(value) !== Object.prototype) {
    return value;
  }
  const clean: Record<string, any> = {};
  for (const key of Object.keys(value as Record<string, any>)) {
    const propVal = (value as Record<string, any>)[key];
    if (propVal !== undefined) {
      clean[key] = stripUndefinedDeep(propVal);
    }
  }
  return clean as T;
}

async function raceWithAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) throw new Error("Aborted");
  let onAbort: (() => void) | null = null;
  const abortPromise = new Promise<never>((_, reject) => {
    onAbort = () => reject(new Error("Aborted"));
    signal.addEventListener('abort', onAbort, { once: true });
  });
  try {
    return await Promise.race([promise, abortPromise]);
  } finally {
    if (onAbort) {
      signal.removeEventListener('abort', onAbort);
    }
  }
}

const MAX_MAIN_DOC_BYTES = 850_000;
const MAX_WORDS_PER_CHUNK = 240;
const MAX_CHUNK_BYTES = 650_000;

export interface CloudFetchStats {
  chunkDocs: number;
  chunkWords: number;
  legacyDocWords: number;
  legacySubcollectionWords: number;
  totalMerged: number;
  recordedTotalWordChunks: number;
  lessonCount?: number;
}

function getJsonByteLength(value: unknown): number {
  try {
    return new TextEncoder().encode(JSON.stringify(value) ?? "").length;
  } catch {
    return 0;
  }
}

export function compactMainDataForFirestore(rawInput: Record<string, any>): Record<string, any> {
  const rawMainData = { ...rawInput };
  delete rawMainData.savedWords;
  delete rawMainData.tombstones;
  delete rawMainData.syncMeta;
  delete rawMainData.chunkHashes;

  if (Array.isArray(rawMainData.savedLessons)) {
    rawMainData.savedLessons = rawMainData.savedLessons.map((l: any) => {
      const copy = { ...l };
      delete copy.tokens;
      return copy;
    });
  }

  const mainData = stripUndefinedDeep(rawMainData);

  // Guard against Firestore's 1 MiB per-document limit when customDict or missingWords grows large
  if (getJsonByteLength(mainData) > MAX_MAIN_DOC_BYTES && mainData.customDict && typeof mainData.customDict === 'object') {
    const compactedDict: Record<string, any> = {};
    for (const key of Object.keys(mainData.customDict)) {
      const entry = mainData.customDict[key];
      if (entry && typeof entry === 'object') {
        const { example, ...rest } = entry;
        compactedDict[key] = rest;
      }
    }
    mainData.customDict = compactedDict;
  }

  if (getJsonByteLength(mainData) > MAX_MAIN_DOC_BYTES && Array.isArray(mainData.historicalMissingWords)) {
    mainData.historicalMissingWords = mainData.historicalMissingWords.map((t: any) => {
      if (t && typeof t === 'object') {
        const { example, ...rest } = t;
        return rest;
      }
      return t;
    });
  }

  if (getJsonByteLength(mainData) > MAX_MAIN_DOC_BYTES && Array.isArray(mainData.historicalMissingWords) && mainData.historicalMissingWords.length > 300) {
    mainData.historicalMissingWords = mainData.historicalMissingWords.slice(-300);
  }

  mainData.savedWords = deleteField();
  return mainData;
}

export function buildSafeWordChunks(rawWords: any[]): any[][] {
  const words = stripUndefinedDeep(rawWords).filter((w) => w && typeof w === "object");
  const chunks: any[][] = [];
  let currentChunk: any[] = [];
  let currentBytes = 16;

  for (let idx = 0; idx < words.length; idx++) {
    let word = words[idx];
    if (typeof word.id !== "string" || !word.id) {
      word = { ...word, id: word.text ? `saved-${word.text}-${idx}` : `saved-item-${idx}` };
    }

    let wordBytes = getJsonByteLength(word) + 2;
    if (wordBytes > MAX_CHUNK_BYTES && word.savedExercises) {
      const { savedExercises, ...lighterWord } = word;
      word = lighterWord;
      wordBytes = getJsonByteLength(word) + 2;
    }

    const wouldExceedCount = currentChunk.length >= MAX_WORDS_PER_CHUNK;
    const wouldExceedBytes = currentChunk.length > 0 && (currentBytes + wordBytes) > MAX_CHUNK_BYTES;

    if (wouldExceedCount || wouldExceedBytes) {
      chunks.push(currentChunk);
      currentChunk = [];
      currentBytes = 16;
    }

    currentChunk.push(word);
    currentBytes += wordBytes;
  }

  if (currentChunk.length > 0) {
    chunks.push(currentChunk);
  }

  return chunks;
}

export interface SyncToFirestoreOptions {
  clientId?: string;
  forceFullChunks?: boolean;
  tombstones?: SyncTombstones;
}

export interface SyncToFirestoreResult {
  revision: number;
  checksum: string;
  clientId: string;
  writtenChunksCount: number;
  skippedChunksCount: number;
  totalChunks: number;
}

export const syncDataToFirestore = async (
  data: any, 
  signal?: AbortSignal, 
  onProgress?: (progress: number, total: number) => void,
  onLessonProgress?: (progress: number, total: number) => void,
  options?: SyncToFirestoreOptions
): Promise<SyncToFirestoreResult | undefined> => {
  const user = auth.currentUser;
  if (!user) return undefined;

  const clientId = options?.clientId || getOrCreateSyncClientId();

  try {
    if (signal?.aborted) throw new Error("Aborted");

    const lessonTotal = Array.isArray(data?.savedLessons) ? data.savedLessons.length : 0;
    const totalWords = Array.isArray(data?.savedWords) ? data.savedWords.length : 0;
    if (onLessonProgress) onLessonProgress(0, lessonTotal);
    if (onProgress) onProgress(0, totalWords);

    const prevTracker = options?.forceFullChunks ? undefined : syncTrackerByUid.get(user.uid);
    const chunks = data?.savedWords && Array.isArray(data.savedWords)
      ? buildSafeWordChunks(data.savedWords)
      : [];
    const nextChunkHashes = chunks.map((chunk) => computeWordChunkHash(chunk));
    const totalChunks = chunks.length;

    const cleanMainPayload = compactMainDataForFirestore({
      ...(data || {}),
      totalWordChunks: totalChunks,
      hasMigratedToChunks: true,
    });
    const mainDocHash = computeWordChunkHash([cleanMainPayload]);
    const mainDocChanged = !prevTracker || prevTracker.mainDocHash !== mainDocHash || prevTracker.totalChunks !== totalChunks || !prevTracker.migratedToChunks;

    if (mainDocChanged) {
      await raceWithAbort(setDoc(doc(db, "users", user.uid), cleanMainPayload, { merge: true }), signal);
    }
    if (onLessonProgress) onLessonProgress(lessonTotal, lessonTotal);

    let writtenChunksCount = 0;
    let skippedChunksCount = 0;

    if (data?.savedWords && Array.isArray(data.savedWords)) {
      const total = data.savedWords.length;
      if (onProgress) onProgress(0, total);

      // Identify only changed chunks (or all chunks if no baseline hash tracker exists yet)
      const changedIndices: number[] = [];
      let completed = 0;

      chunks.forEach((chunk, idx) => {
        if (!prevTracker || options?.forceFullChunks || prevTracker.chunkHashes[idx] !== nextChunkHashes[idx]) {
          changedIndices.push(idx);
        } else {
          skippedChunksCount++;
          completed += chunk.length;
        }
      });

      if (onProgress && completed > 0) {
        onProgress(Math.min(completed, total), total);
      }

      const CONCURRENCY = 3;
      for (let c = 0; c < changedIndices.length; c += CONCURRENCY) {
        if (signal?.aborted) throw new Error("Aborted");
        const batchIndices = changedIndices.slice(c, c + CONCURRENCY);
        await Promise.all(
          batchIndices.map((chunkIndex) => {
            const chunk = chunks[chunkIndex];
            const chunkRef = doc(db, "users", user.uid, "word_chunks", `chunk_${chunkIndex}`);
            return raceWithAbort(setDoc(chunkRef, { words: chunk }), signal).then(() => {
              writtenChunksCount++;
              completed += chunk.length;
              if (onProgress) onProgress(Math.min(completed, total), total);
            });
          })
        );
      }

      // Remove any stale chunk documents beyond totalChunks when shrinking or forcing full sync
      if (!prevTracker || options?.forceFullChunks || prevTracker.totalChunks > totalChunks) {
        try {
          const existingChunksSnap = await raceWithAbort(
            getDocs(collection(db, "users", user.uid, "word_chunks")),
            signal
          );
          const staleDeletes = existingChunksSnap.docs
            .filter((d) => {
              const match = /^chunk_(\d+)$/.exec(d.id);
              if (!match) return false;
              return parseInt(match[1], 10) >= totalChunks;
            })
            .map((d) => raceWithAbort(deleteDoc(d.ref), signal));
          if (staleDeletes.length > 0) {
            await Promise.all(staleDeletes);
          }
        } catch (cleanupErr: any) {
          if (cleanupErr?.message === "Aborted") throw cleanupErr;
        }
      }
    }

    // Write Anki sync commit metadata + persistent Cloud Tombstones LAST so realtime listeners see a consistent batch
    const revision = Date.now();
    const graves = pruneTombstones(options?.tombstones || data?.tombstones || createEmptyTombstones(), revision);
    const dataChecksum = computeSyncDataHash({
      savedWords: Array.isArray(data?.savedWords) ? data.savedWords : [],
      folders: Array.isArray(data?.folders) ? data.folders : [],
      historicalMissingWords: Array.isArray(data?.historicalMissingWords) ? data.historicalMissingWords : [],
      customDict: data?.customDict && typeof data.customDict === "object" ? data.customDict : {},
      savedLessons: Array.isArray(data?.savedLessons) ? data.savedLessons : [],
    }, { excludeSampleWords: true });

    const metaDocPayload: AnkiCloudSyncMeta = {
      __isAnkiSyncMeta: true,
      revision,
      clientId,
      checksum: dataChecksum,
      updatedAt: revision,
      graves,
      chunkHashes: nextChunkHashes,
      totalChunks,
    };

    recordSelfPushMarker(user.uid, revision, dataChecksum);
    await raceWithAbort(
      setDoc(doc(db, "users", user.uid, "words", ANKI_SYNC_META_DOC_ID), stripUndefinedDeep(metaDocPayload)),
      signal
    );

    syncTrackerByUid.set(user.uid, {
      chunkHashes: nextChunkHashes,
      mainDocHash,
      totalChunks,
      migratedToChunks: true,
    });

    if (onProgress) onProgress(totalWords, totalWords);

    return {
      revision,
      checksum: dataChecksum,
      clientId,
      writtenChunksCount,
      skippedChunksCount,
      totalChunks,
    };
  } catch (error: any) {
    if (error.message === "Aborted") {
      console.log("Đồng bộ bị hủy.");
      throw error;
    }
    if (error?.code === 'resource-exhausted' || error?.message?.includes('Quota limit exceeded')) {
      console.warn("Đã đạt giới hạn dung lượng đồng bộ Firestore miễn phí hằng ngày. Dữ liệu của bạn vẫn được lưu an toàn trên máy này.");
      throw new Error("QuotaExceeded");
    }
    console.warn("Lỗi đẩy dữ liệu:", error.message);
    throw error;
  }
};

function assembleWordsFromCloudSources(
  legacyWords: any[],
  subcollectionWords: any[],
  chunkWords: any[]
): any[] {
  const chunkIds = new Set<string>();
  const chunkTexts = new Set<string>();
  chunkWords.forEach((w: any) => {
    if (!w || typeof w !== "object") return;
    if (typeof w.id === "string" && w.id) chunkIds.add(w.id);
    if (typeof w.text === "string" && w.text.trim()) chunkTexts.add(w.text.trim());
  });

  const mergedWordsMap = new Map<string, any>();
  const upsertWord = (raw: any, idx: number, prefix: string, isLegacy: boolean) => {
    if (!raw || typeof raw !== "object") return;
    const resolvedId = typeof raw.id === "string" && raw.id
      ? raw.id
      : (raw.text ? `${prefix}-${raw.text}` : `${prefix}-${idx}`);
    const textKey = typeof raw.text === "string" ? raw.text.trim() : "";
    if (isLegacy && (chunkIds.has(resolvedId) || (textKey && chunkTexts.has(textKey)))) {
      return;
    }
    mergedWordsMap.set(resolvedId, raw.id === resolvedId ? raw : { ...raw, id: resolvedId });
  };

  legacyWords.forEach((w: any, i: number) => upsertWord(w, i, "legacy-doc", true));
  subcollectionWords.forEach((w: any, i: number) => upsertWord(w, i, "legacy-sub", true));
  chunkWords.forEach((w: any, i: number) => upsertWord(w, i, "chunk", false));

  return Array.from(mergedWordsMap.values());
}

function buildSortedChunkHashesAndWords(docs: any[]): { chunkWords: any[]; chunkHashes: string[] } {
  const sorted = [...docs].sort((a, b) => {
    const ma = /^chunk_(\d+)$/.exec(a.id);
    const mb = /^chunk_(\d+)$/.exec(b.id);
    if (ma && mb) return parseInt(ma[1], 10) - parseInt(mb[1], 10);
    if (ma) return -1;
    if (mb) return 1;
    return a.id.localeCompare(b.id);
  });
  const chunkWords: any[] = [];
  const chunkHashes: string[] = [];
  sorted.forEach((d) => {
    const chunkData = d.data();
    if (chunkData && Array.isArray(chunkData.words)) {
      chunkHashes.push(computeWordChunkHash(chunkData.words));
      chunkWords.push(...chunkData.words);
    }
  });
  return { chunkWords, chunkHashes };
}

export const fetchDataFromFirestore = async (
  signal?: AbortSignal,
  onProgress?: (progress: number, total: number) => void,
  options?: {
    includeLegacyWordsSubcollection?: boolean;
    onStats?: (stats: CloudFetchStats) => void;
    onLessonProgress?: (progress: number, total: number) => void;
  }
) => {
  const user = auth.currentUser;
  if (!user) return null;

  try {
    if (signal?.aborted) throw new Error("Aborted");
    const docRef = doc(db, "users", user.uid);
    const metaRef = doc(db, "users", user.uid, "words", ANKI_SYNC_META_DOC_ID);
    const [docSnap, metaSnap] = await Promise.all([
      raceWithAbort(getDoc(docRef), signal),
      raceWithAbort(getDoc(metaRef), signal).catch(() => null),
    ]);
    
    const data = docSnap.exists() ? docSnap.data() : {};
    const metaData = metaSnap && metaSnap.exists() ? (metaSnap.data() as Partial<AnkiCloudSyncMeta>) : null;
    const recordedTotalChunks = typeof data.totalWordChunks === "number" ? data.totalWordChunks : 0;
    const cloudLessonTotal = Array.isArray(data.savedLessons) ? data.savedLessons.length : 0;
    if (options?.onLessonProgress) {
      options.onLessonProgress(cloudLessonTotal, cloudLessonTotal);
    }

    // 1. Always read ALL documents in word_chunks instead of trusting totalWordChunks blindly
    const chunksRef = collection(db, "users", user.uid, "word_chunks");
    const chunksSnap = await raceWithAbort(getDocs(chunksRef), signal);
    let chunkDocsCount = chunksSnap.docs.length;
    const { chunkWords: initialChunkWords, chunkHashes: fetchedChunkHashes } = buildSortedChunkHashesAndWords(chunksSnap.docs);
    let chunkWords: any[] = initialChunkWords;
    if (onProgress && chunkWords.length > 0) {
      onProgress(chunkWords.length, Math.max(chunkWords.length, recordedTotalChunks * 240));
    }

    // Backup fallback: if collection query returned nothing while totalWordChunks > 0
    if (chunkWords.length === 0 && recordedTotalChunks > 0) {
      for (let i = 0; i < recordedTotalChunks; i++) {
        if (signal?.aborted) throw new Error("Aborted");
        const chunkRef = doc(db, "users", user.uid, "word_chunks", `chunk_${i}`);
        const chunkSnap = await raceWithAbort(getDoc(chunkRef), signal);
        if (chunkSnap.exists()) {
          chunkDocsCount++;
          const chunkData = chunkSnap.data();
          if (chunkData && Array.isArray(chunkData.words)) {
            fetchedChunkHashes.push(computeWordChunkHash(chunkData.words));
            chunkWords = chunkWords.concat(chunkData.words);
          }
        }
        if (onProgress) {
          onProgress(chunkWords.length, recordedTotalChunks * 240);
        }
      }
    }

    // 2. Read legacy users/{uid}/words subcollection if not yet migrated, chunks empty, or explicit full pull requested
    let subcollectionWords: any[] = [];
    if (chunkWords.length === 0 || !data.hasMigratedToChunks || options?.includeLegacyWordsSubcollection) {
      const wordsRef = collection(db, "users", user.uid, "words");
      const wordsSnap = await raceWithAbort(getDocs(wordsRef), signal);
      subcollectionWords = wordsSnap.docs
        .filter((d: any) => {
          const raw = d.data() || {};
          return d.id !== ANKI_SYNC_META_DOC_ID && !raw.__isAnkiSyncMeta;
        })
        .map((d: any) => {
          const raw = d.data() || {};
          return {
            ...raw,
            id: typeof raw.id === "string" && raw.id ? raw.id : d.id,
          };
        });
    }

    // 3. Authoritative chunkWords take precedence over legacy copies sharing the same id or text
    const legacyWords = Array.isArray(data.savedWords) ? data.savedWords : [];
    data.savedWords = assembleWordsFromCloudSources(legacyWords, subcollectionWords, chunkWords);
    data.tombstones = normalizeSyncTombstones(metaData?.graves);
    data.syncMeta = metaData;

    const mainDocCheckPayload = compactMainDataForFirestore({
      ...data,
      totalWordChunks: chunkDocsCount,
      hasMigratedToChunks: Boolean(data.hasMigratedToChunks || chunkDocsCount > 0),
    });
    syncTrackerByUid.set(user.uid, {
      chunkHashes: metaData?.chunkHashes?.length === chunkDocsCount ? metaData.chunkHashes : fetchedChunkHashes,
      mainDocHash: computeWordChunkHash([mainDocCheckPayload]),
      totalChunks: chunkDocsCount,
      migratedToChunks: Boolean(data.hasMigratedToChunks || chunkDocsCount > 0),
    });

    const total = data.savedWords.length;
    if (options?.onStats) {
      options.onStats({
        chunkDocs: chunkDocsCount,
        chunkWords: chunkWords.length,
        legacyDocWords: legacyWords.length,
        legacySubcollectionWords: subcollectionWords.length,
        totalMerged: total,
        recordedTotalWordChunks: recordedTotalChunks,
        lessonCount: cloudLessonTotal,
      });
    }
    if (onProgress) {
      onProgress(total, total);
    }
    if (options?.onLessonProgress) {
      options.onLessonProgress(cloudLessonTotal, cloudLessonTotal);
    }

    return data;
  } catch (error: any) {
    if (error?.message === "Aborted") {
      throw error;
    }
    if (error?.code === 'resource-exhausted' || error?.message?.includes('Quota limit exceeded')) {
      console.warn("Đã đạt giới hạn dung lượng đồng bộ Firestore miễn phí hằng ngày. Dữ liệu của bạn vẫn được tải từ máy này.");
      throw new Error("QuotaExceeded");
    }
    console.warn("Lỗi tải dữ liệu:", error.message);
    throw error;
  }
};

export interface RealtimeCloudUpdatePayload {
  cloudData: Record<string, any>;
  tombstones: SyncTombstones;
  syncMeta: Partial<AnkiCloudSyncMeta> | null;
  stats: CloudFetchStats;
}

/**
 * Subscribes to realtime Firestore updates across main user document, word_chunks collection, and Anki sync metadata.
 * Debounces multi-document write batches and filters local pending echoes so cross-device updates apply cleanly without extra reads.
 */
export const subscribeToUserCloudData = (
  uid: string,
  options: {
    clientId: string;
    initialMetaRevision?: number;
    initialMetaChecksum?: string;
    onCloudUpdate: (payload: RealtimeCloudUpdatePayload) => void;
    onError?: (err: any) => void;
  }
): (() => void) => {
  const { clientId, initialMetaRevision, initialMetaChecksum, onCloudUpdate, onError } = options;

  let mainSnap: DocumentSnapshot<DocumentData> | null = null;
  let chunksSnap: QuerySnapshot<DocumentData> | null = null;
  let metaSnap: DocumentSnapshot<DocumentData> | null = null;
  let hasMain = false;
  let hasChunks = false;
  let hasMeta = false;
  let debounceTimer: ReturnType<typeof setTimeout> | null = null;
  let lastDispatchedSignature =
    initialMetaRevision !== undefined || initialMetaChecksum !== undefined
      ? `${initialMetaRevision || 0}:${initialMetaChecksum || ""}`
      : "";
  let skippedFirstSnapshot = !lastDispatchedSignature;

  const scheduleEmit = () => {
    if (!hasMain || !hasChunks || !hasMeta) return;
    if (debounceTimer) clearTimeout(debounceTimer);
    debounceTimer = setTimeout(() => {
      if (!mainSnap || !chunksSnap || !metaSnap) return;
      if (mainSnap.metadata.hasPendingWrites || metaSnap.metadata.hasPendingWrites || chunksSnap.metadata.hasPendingWrites) {
        return;
      }

      const rawMain = mainSnap.exists() ? mainSnap.data() : {};
      const metaData = metaSnap.exists() ? (metaSnap.data() as Partial<AnkiCloudSyncMeta>) : null;
      const metaCoreSig = `${metaData?.revision || 0}:${metaData?.checksum || ""}`;

      if (skippedFirstSnapshot) {
        skippedFirstSnapshot = false;
        lastDispatchedSignature = metaCoreSig;
        return;
      }

      const fullSig = `${metaCoreSig}:${chunksSnap.docs.length}:${rawMain?.savedLessons?.length || 0}:${rawMain?.folders?.length || 0}`;
      if (metaCoreSig === lastDispatchedSignature || fullSig === lastDispatchedSignature) {
        return;
      }

      // Skip snapshots written by this exact browser tab
      if (metaData?.clientId === clientId && isSelfPushMarker(uid, metaData?.revision, metaData?.checksum)) {
        lastDispatchedSignature = fullSig;
        return;
      }

      lastDispatchedSignature = fullSig;

      const { chunkWords, chunkHashes: fetchedChunkHashes } = buildSortedChunkHashesAndWords(chunksSnap.docs);
      const legacyWords = Array.isArray(rawMain.savedWords) ? rawMain.savedWords : [];
      const assembledWords = assembleWordsFromCloudSources(legacyWords, [], chunkWords);

      const tombstones = normalizeSyncTombstones(metaData?.graves);
      const assembledData: Record<string, any> = {
        ...rawMain,
        savedWords: assembledWords,
        tombstones,
        syncMeta: metaData,
      };

      const mainDocCheckPayload = compactMainDataForFirestore({
        ...assembledData,
        totalWordChunks: chunksSnap.docs.length,
        hasMigratedToChunks: Boolean(rawMain.hasMigratedToChunks || chunksSnap.docs.length > 0),
      });
      syncTrackerByUid.set(uid, {
        chunkHashes: metaData?.chunkHashes?.length === chunksSnap.docs.length ? metaData.chunkHashes : fetchedChunkHashes,
        mainDocHash: computeWordChunkHash([mainDocCheckPayload]),
        totalChunks: chunksSnap.docs.length,
        migratedToChunks: Boolean(rawMain.hasMigratedToChunks || chunksSnap.docs.length > 0),
      });

      onCloudUpdate({
        cloudData: assembledData,
        tombstones,
        syncMeta: metaData,
        stats: {
          chunkDocs: chunksSnap.docs.length,
          chunkWords: chunkWords.length,
          legacyDocWords: legacyWords.length,
          legacySubcollectionWords: 0,
          totalMerged: assembledData.savedWords.length,
          recordedTotalWordChunks: typeof rawMain.totalWordChunks === "number" ? rawMain.totalWordChunks : chunksSnap.docs.length,
          lessonCount: Array.isArray(rawMain.savedLessons) ? rawMain.savedLessons.length : 0,
        },
      });
    }, 350);
  };

  const handleErr = (err: any) => {
    if (onError) onError(err);
  };

  const unsubMain = onSnapshot(doc(db, "users", uid), (snap) => {
    mainSnap = snap;
    hasMain = true;
    scheduleEmit();
  }, handleErr);

  const unsubChunks = onSnapshot(collection(db, "users", uid, "word_chunks"), (snap) => {
    chunksSnap = snap;
    hasChunks = true;
    scheduleEmit();
  }, handleErr);

  const unsubMeta = onSnapshot(doc(db, "users", uid, "words", ANKI_SYNC_META_DOC_ID), (snap) => {
    metaSnap = snap;
    hasMeta = true;
    scheduleEmit();
  }, handleErr);

  return () => {
    if (debounceTimer) clearTimeout(debounceTimer);
    unsubMain();
    unsubChunks();
    unsubMeta();
  };
};
