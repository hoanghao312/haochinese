import {
  SavedWord,
  Folder,
  SavedLesson,
  Token,
  SyncTombstones,
  SyncTombstoneMap,
  SyncDatasetPayload,
  SyncConflictDetail,
  SyncConflictFieldDiff,
  SyncConflictReport,
} from "../types";

export const isUntouchedSampleWord = (w: SavedWord): boolean => {
  if (!w?.id || !w.id.startsWith("sample-")) return false;
  return (
    !w.isKnown &&
    !w.isSuspended &&
    !w.folderId &&
    !w.lastModified &&
    !(w as any).lastResetAt &&
    (w.repetitionCountZhVi || 0) === 0 &&
    (w.repetitionCountViZh || 0) === 0
  );
};

export interface MergeSavedWordsOptions {
  folderIdRemap?: Map<string, string>;
  deletedFolderIds?: string[];
}

export interface MergeFoldersResult {
  folders: Folder[];
  idRemap: Map<string, string>;
}

/**
 * Resolves a folder ID through duplicate-folder remaps and clears deleted folder references.
 */
export const resolveRemappedFolderId = (
  folderId: string | null | undefined,
  folderIdRemap?: Map<string, string>,
  deletedFolderSet?: Set<string>
): string | null => {
  if (!folderId || typeof folderId !== "string") return null;
  let current = folderId;
  const visited = new Set<string>();
  while (folderIdRemap?.has(current) && !visited.has(current)) {
    visited.add(current);
    current = folderIdRemap.get(current)!;
  }
  return deletedFolderSet?.has(current) ? null : current;
};

export const mergeSavedWords = (
  local: SavedWord[],
  cloud: SavedWord[],
  deletedIds: string[] = [],
  options?: MergeSavedWordsOptions
): SavedWord[] => {
  const deletedSet = new Set(Array.isArray(deletedIds) ? deletedIds : []);
  const deletedFolderSet = new Set(Array.isArray(options?.deletedFolderIds) ? options!.deletedFolderIds! : []);
  const folderIdRemap = options?.folderIdRemap;
  const safeLocal = Array.isArray(local) ? local : [];
  const safeCloud = Array.isArray(cloud) ? cloud : [];

  const normalizeWord = (w: SavedWord, idx: number, prefix: string): SavedWord | null => {
    if (!w || typeof w !== "object") return null;
    const id = typeof w.id === "string" && w.id ? w.id : (w.text ? `${prefix}-${w.text}` : `${prefix}-${idx}`);
    return w.id === id ? w : { ...w, id };
  };

  const resolveFolderAssignment = (a: SavedWord, b: SavedWord): { folderId: string | null; folderUpdatedAt?: number } => {
    const aFolder = resolveRemappedFolderId(a.folderId, folderIdRemap, deletedFolderSet);
    const bFolder = resolveRemappedFolderId(b.folderId, folderIdRemap, deletedFolderSet);
    const aFolderTs = a.folderUpdatedAt || 0;
    const bFolderTs = b.folderUpdatedAt || 0;

    if (aFolder === bFolder) {
      const maxTs = Math.max(aFolderTs, bFolderTs);
      return maxTs > 0 ? { folderId: aFolder, folderUpdatedAt: maxTs } : { folderId: aFolder };
    }

    if (aFolderTs > 0 || bFolderTs > 0) {
      if (aFolderTs > 0 && bFolderTs > 0) {
        return aFolderTs >= bFolderTs
          ? { folderId: aFolder, folderUpdatedAt: aFolderTs }
          : { folderId: bFolder, folderUpdatedAt: bFolderTs };
      }
      const [withTsFolder, withTsVal, legacy, legacyFolder] =
        aFolderTs > 0
          ? [aFolder, aFolderTs, b, bFolder]
          : [bFolder, bFolderTs, a, aFolder];

      // Explicit move into a real folder wins over legacy uncategorized or un-timestamped copy
      if (withTsFolder !== null) {
        return { folderId: withTsFolder, folderUpdatedAt: withTsVal };
      }
      const legacyMod = legacy.lastModified || legacy.savedAt || 0;
      if (legacyFolder === null || withTsVal >= legacyMod) {
        return { folderId: null, folderUpdatedAt: withTsVal };
      }
      return { folderId: legacyFolder };
    }

    // Legacy copies without folderUpdatedAt: keep categorized folder over uncategorized null
    if (aFolder !== null && bFolder === null) return { folderId: aFolder };
    if (bFolder !== null && aFolder === null) return { folderId: bFolder };

    const aMod = a.lastModified || a.savedAt || 0;
    const bMod = b.lastModified || b.savedAt || 0;
    return aMod >= bMod ? { folderId: aFolder } : { folderId: bFolder };
  };

  const pickPreferred = (a: SavedWord, b: SavedWord): SavedWord => {
    const aReset = (a as any).lastResetAt || 0;
    const bReset = (b as any).lastResetAt || 0;
    const aMod = a.lastModified || a.savedAt || 0;
    const bMod = b.lastModified || b.savedAt || 0;

    let base: SavedWord;
    // Preserve explicit progress resets that happened more recently than the peer's modification
    if (aReset > bMod && aReset >= bReset) base = a;
    else if (bReset > aMod && bReset > aReset) base = b;
    else {
      const aReps = (a.repetitionCountZhVi || 0) + (a.repetitionCountViZh || 0);
      const bReps = (b.repetitionCountZhVi || 0) + (b.repetitionCountViZh || 0);
      if (aReps !== bReps) {
        base = aReps > bReps ? a : b;
      } else {
        base = aMod >= bMod ? a : b;
      }
    }

    const folderResolution = resolveFolderAssignment(a, b);
    const aStatusTs = Math.max(aMod, aReset);
    const bStatusTs = Math.max(bMod, bReset);
    const statusWinner =
      aStatusTs > bStatusTs
        ? a
        : bStatusTs > aStatusTs
          ? b
          : a.isSuspended && !b.isSuspended
            ? a
            : b.isSuspended && !a.isSuspended
              ? b
              : base;
    const resolvedKnown = Boolean(statusWinner.isKnown);
    const resolvedSuspended = Boolean(statusWinner.isSuspended);
    const statusDiffers =
      Boolean(base.isKnown) !== resolvedKnown ||
      Boolean(base.isSuspended) !== resolvedSuspended;

    const currentBaseFolder = base.folderId ?? null;
    const folderDiffers =
      currentBaseFolder !== folderResolution.folderId ||
      base.folderUpdatedAt !== folderResolution.folderUpdatedAt;

    if (!folderDiffers && !statusDiffers) {
      return base;
    }
    const merged: SavedWord = {
      ...base,
      folderId: folderResolution.folderId,
      isKnown: resolvedKnown,
      isSuspended: resolvedSuspended,
      ...(Math.max(base.lastModified || 0, statusWinner.lastModified || 0) > 0
        ? { lastModified: Math.max(base.lastModified || 0, statusWinner.lastModified || 0) }
        : {}),
    };
    if (folderResolution.folderUpdatedAt !== undefined) {
      merged.folderUpdatedAt = folderResolution.folderUpdatedAt;
    } else {
      delete merged.folderUpdatedAt;
    }
    return merged;
  };

  const map = new Map<string, SavedWord>();
  safeCloud.forEach((raw, idx) => {
    const w = normalizeWord(raw, idx, "cloud");
    if (w && !deletedSet.has(w.id) && (!w.text || !deletedSet.has(w.text))) {
      map.set(w.id, w);
    }
  });

  // Ignore untouched starter sample words when cloud already has real words
  const effectiveLocal = map.size > 0
    ? safeLocal.filter((w) => !isUntouchedSampleWord(w))
    : safeLocal;

  effectiveLocal.forEach((raw, idx) => {
    const w = normalizeWord(raw, idx, "local");
    if (!w) return;
    const existing = map.get(w.id);
    if (!existing) {
      map.set(w.id, w);
    } else {
      map.set(w.id, pickPreferred(w, existing));
    }
  });
  
  // Deduplicate by text as well, keeping the preferred version
  const uniqueByText = new Map<string, SavedWord>();
  for (const w of map.values()) {
    const textKey = w.text || w.id;
    const existing = uniqueByText.get(textKey);
    if (!existing) {
      uniqueByText.set(textKey, w);
    } else {
      uniqueByText.set(textKey, pickPreferred(w, existing));
    }
  }
  
  const result = Array.from(uniqueByText.values()).map(w => {
    const resolvedFolder = resolveRemappedFolderId(w.folderId, folderIdRemap, deletedFolderSet);
    const currentFolder = w.folderId ?? null;
    if (resolvedFolder === currentFolder) return w;
    return { ...w, folderId: resolvedFolder };
  });
  result.sort((a, b) => (b.savedAt || 0) - (a.savedAt || 0));
  return result;
};

export const TOMBSTONE_RETENTION_MS = 90 * 24 * 60 * 60 * 1000;

export const createEmptyTombstones = (): SyncTombstones => ({
  words: {},
  folders: {},
  lessons: {},
});

const sanitizeTombstoneMap = (raw: any, minTimestamp: number): SyncTombstoneMap => {
  const out: SyncTombstoneMap = {};
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return out;
  for (const key of Object.keys(raw)) {
    const ts = raw[key];
    if (key && typeof ts === "number" && Number.isFinite(ts) && ts >= minTimestamp) {
      out[key] = ts;
    }
  }
  return out;
};

export const pruneTombstones = (tombstones?: SyncTombstones, now: number = Date.now()): SyncTombstones => {
  const minTs = Math.max(0, now - TOMBSTONE_RETENTION_MS);
  return {
    words: sanitizeTombstoneMap(tombstones?.words, minTs),
    folders: sanitizeTombstoneMap(tombstones?.folders, minTs),
    lessons: sanitizeTombstoneMap(tombstones?.lessons, minTs),
  };
};

export const normalizeSyncTombstones = (
  raw?: any,
  legacyArrays?: { words?: string[]; folders?: string[]; lessons?: string[] },
  now: number = Date.now()
): SyncTombstones => {
  const base = pruneTombstones(raw, now);
  const stampLegacy = (target: SyncTombstoneMap, ids?: string[]) => {
    if (!Array.isArray(ids)) return;
    ids.forEach((id) => {
      if (typeof id === "string" && id && !target[id]) {
        target[id] = now;
      }
    });
  };
  stampLegacy(base.words, legacyArrays?.words);
  stampLegacy(base.folders, legacyArrays?.folders);
  stampLegacy(base.lessons, legacyArrays?.lessons);
  return base;
};

export const mergeTombstones = (
  a?: SyncTombstones,
  b?: SyncTombstones,
  now: number = Date.now()
): SyncTombstones => {
  const cleanA = pruneTombstones(a, now);
  const cleanB = pruneTombstones(b, now);
  const mergeMap = (m1: SyncTombstoneMap, m2: SyncTombstoneMap): SyncTombstoneMap => {
    const out: SyncTombstoneMap = { ...m1 };
    for (const key of Object.keys(m2)) {
      if (!out[key] || m2[key] > out[key]) {
        out[key] = m2[key];
      }
    }
    return out;
  };
  return {
    words: mergeMap(cleanA.words, cleanB.words),
    folders: mergeMap(cleanA.folders, cleanB.folders),
    lessons: mergeMap(cleanA.lessons, cleanB.lessons),
  };
};

export const getWordActivityTimestamp = (w: Partial<SavedWord> | undefined): number => {
  if (!w) return 0;
  return Math.max(w.lastModified || 0, w.folderUpdatedAt || 0, (w as any).lastResetAt || 0, w.savedAt || 0);
};

export const getFolderActivityTimestamp = (f: Partial<Folder> | undefined): number => {
  if (!f) return 0;
  return Math.max(f.updatedAt || 0, f.createdAt || 0);
};

export const getLessonActivityTimestamp = (l: Partial<SavedLesson> | undefined): number => {
  if (!l) return 0;
  return Math.max(l.updatedAt || 0, l.savedAt || 0);
};

/**
 * Applies timestamped Anki-style Cloud Tombstones (graves) to a dataset.
 * Items deleted at >= their latest activity timestamp are removed; items newly re-added after deletion survive.
 */
export const applyTombstonesToDataset = (
  dataset: SyncDatasetPayload,
  tombstones?: SyncTombstones
): { dataset: SyncDatasetPayload; activeTombstones: SyncTombstones } => {
  const graves = pruneTombstones(tombstones);
  const nextGraves: SyncTombstones = {
    words: { ...graves.words },
    folders: { ...graves.folders },
    lessons: { ...graves.lessons },
  };

  const deletedFolderIds: string[] = [];
  const nextFolders = (dataset.folders || []).filter((f) => {
    if (!f?.id) return false;
    const delTs = nextGraves.folders[f.id] || 0;
    const itemTs = getFolderActivityTimestamp(f);
    if (delTs > 0 && delTs >= itemTs) {
      deletedFolderIds.push(f.id);
      return false;
    }
    if (delTs > 0 && itemTs > delTs) {
      delete nextGraves.folders[f.id];
    }
    return true;
  });

  // Also include folder tombstones for clearing stale references from words/lessons
  for (const fId of Object.keys(nextGraves.folders)) {
    if (!nextFolders.some((f) => f.id === fId)) {
      deletedFolderIds.push(fId);
    }
  }
  const deletedFolderSet = new Set(deletedFolderIds);

  const nextWords = (dataset.savedWords || [])
    .filter((w) => {
      if (!w) return false;
      const idDelTs = w.id ? (nextGraves.words[w.id] || 0) : 0;
      const textDelTs = w.text ? (nextGraves.words[w.text] || 0) : 0;
      const delTs = Math.max(idDelTs, textDelTs);
      const itemTs = getWordActivityTimestamp(w);
      if (delTs > 0 && delTs >= itemTs) {
        return false;
      }
      if (delTs > 0 && itemTs > delTs) {
        if (w.id) delete nextGraves.words[w.id];
        if (w.text) delete nextGraves.words[w.text];
      }
      return true;
    })
    .map((w) => {
      if (w.folderId && deletedFolderSet.has(w.folderId)) {
        return { ...w, folderId: null };
      }
      return w;
    });

  const nextLessons = (dataset.savedLessons || [])
    .filter((l) => {
      if (!l?.id) return false;
      const delTs = nextGraves.lessons[l.id] || 0;
      const itemTs = getLessonActivityTimestamp(l);
      if (delTs > 0 && delTs >= itemTs) {
        return false;
      }
      if (delTs > 0 && itemTs > delTs) {
        delete nextGraves.lessons[l.id];
      }
      return true;
    })
    .map((l) => {
      if (l.folderId && deletedFolderSet.has(l.folderId)) {
        return { ...l, folderId: null };
      }
      return l;
    });

  return {
    dataset: {
      savedWords: nextWords,
      folders: nextFolders,
      historicalMissingWords: dataset.historicalMissingWords || [],
      customDict: dataset.customDict || {},
      savedLessons: nextLessons,
      tombstones: nextGraves,
    },
    activeTombstones: nextGraves,
  };
};

const fnv1aHash = (input: string): string => {
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, "0");
};

const stableJsonStringify = (value: unknown): string => {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((v) => stableJsonStringify(v)).join(",")}]`;
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj)
    .filter((k) => obj[k] !== undefined)
    .sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableJsonStringify(obj[k])}`).join(",")}}`;
};

export const computeWordChunkHash = (chunkWords: any[]): string => {
  return fnv1aHash(stableJsonStringify(chunkWords));
};

export const computeTombstonesHash = (tombstones?: SyncTombstones): string => {
  const clean = pruneTombstones(tombstones);
  return fnv1aHash(stableJsonStringify(clean));
};

/**
 * Signature of the app-level extras synced through users/{uid} (lessons, custom dictionary, missing words, lesson tombstones).
 * Cached lesson tokens are excluded because they are never uploaded.
 */
export const computeSyncExtrasSignature = (extras: {
  savedLessons: SavedLesson[];
  customDict: Record<string, Partial<Token>>;
  historicalMissingWords: Token[];
  tombstones?: SyncTombstones;
}): string => {
  const lessons = (Array.isArray(extras.savedLessons) ? extras.savedLessons : [])
    .filter((l) => l?.id)
    .map(({ tokens: _t, ...rest }) => rest)
    .sort((a, b) => String(a.id).localeCompare(String(b.id)));
  return computeWordChunkHash([
    {
      savedLessons: lessons,
      customDict: extras.customDict || {},
      historicalMissingWords: extras.historicalMissingWords || [],
      lessonGraves: extras.tombstones?.lessons || {},
    },
  ]);
};

/**
 * Computes a deterministic checksum for the synced dataset (ignoring cached lesson tokens and starter-only noise).
 */
export const computeSyncDataHash = (
  dataset: SyncDatasetPayload,
  options?: { excludeSampleWords?: boolean }
): string => {
  const words = (dataset.savedWords || [])
    .filter((w) => w && (!options?.excludeSampleWords || !isUntouchedSampleWord(w)))
    .map((w) => ({
      ...w,
      folderId: w.folderId ?? null,
    }))
    .sort((a, b) => (a.id || a.text || "").localeCompare(b.id || b.text || ""));

  const folders = (dataset.folders || [])
    .map((f) => ({
      ...f,
      parentId: f.parentId ?? null,
    }))
    .sort((a, b) => (a.id || "").localeCompare(b.id || ""));

  const lessons = (dataset.savedLessons || [])
    .map((l) => {
      const { tokens: _ignoredTokens, ...rest } = l;
      return {
        ...rest,
        folderId: rest.folderId ?? null,
      };
    })
    .sort((a, b) => (a.id || "").localeCompare(b.id || ""));

  const missing = (dataset.historicalMissingWords || [])
    .slice()
    .sort((a, b) => (a.text || "").localeCompare(b.text || ""));

  return fnv1aHash(
    stableJsonStringify({
      words,
      folders,
      lessons,
      missing,
      customDict: dataset.customDict || {},
    })
  );
};

export const hasMeaningfulDatasetContent = (dataset: SyncDatasetPayload): boolean => {
  const realWords = (dataset.savedWords || []).filter((w) => !isUntouchedSampleWord(w));
  const graves = dataset.tombstones;
  const hasGraves =
    Boolean(graves) &&
    (Object.keys(graves!.words || {}).length > 0 ||
      Object.keys(graves!.folders || {}).length > 0 ||
      Object.keys(graves!.lessons || {}).length > 0);
  return (
    realWords.length > 0 ||
    (dataset.folders || []).length > 0 ||
    (dataset.savedLessons || []).length > 0 ||
    (dataset.historicalMissingWords || []).length > 0 ||
    Object.keys(dataset.customDict || {}).length > 0 ||
    hasGraves
  );
};

/**
 * Migrates legacy "Đã biết" (isKnown: true) words into Anki suspended words (!isKnown && isSuspended).
 */
export const migrateKnownWordsToSuspended = (
  words: SavedWord[],
  now: number = Date.now()
): { words: SavedWord[]; changedCount: number } => {
  if (!Array.isArray(words) || words.length === 0) {
    return { words: words || [], changedCount: 0 };
  }
  let changedCount = 0;
  const nextWords = words.map((w) => {
    if (!w?.isKnown) return w;
    changedCount++;
    return {
      ...w,
      isKnown: false,
      isSuspended: true,
      lastModified: Math.max(w.lastModified || 0, now),
    };
  });
  return { words: changedCount > 0 ? nextWords : words, changedCount };
};

export const migrateDatasetKnownWordsToSuspended = (
  dataset: SyncDatasetPayload,
  now: number = Date.now()
): { dataset: SyncDatasetPayload; changedCount: number } => {
  const { words, changedCount } = migrateKnownWordsToSuspended(dataset.savedWords || [], now);
  if (changedCount === 0) {
    return { dataset, changedCount: 0 };
  }
  return {
    dataset: {
      ...dataset,
      savedWords: words,
    },
    changedCount,
  };
};

/**
 * Two-way merge across words, folders, lessons, customDict, missingWords, and persistent Anki tombstones.
 */
export const mergeSyncDatasets = (
  local: SyncDatasetPayload,
  cloud: SyncDatasetPayload,
  extraTombstones?: SyncTombstones
): { merged: SyncDatasetPayload; tombstones: SyncTombstones } => {
  const combinedGraves = mergeTombstones(
    mergeTombstones(local.tombstones, cloud.tombstones),
    extraTombstones
  );

  const { dataset: cleanLocal, activeTombstones: localActiveGraves } = applyTombstonesToDataset(local, combinedGraves);
  const { dataset: cleanCloud, activeTombstones: cloudActiveGraves } = applyTombstonesToDataset(cloud, localActiveGraves);

  const tombstones = mergeTombstones(localActiveGraves, cloudActiveGraves);
  const deletedFolderIds = Object.keys(tombstones.folders);
  const deletedWordIds = Object.keys(tombstones.words);
  const deletedLessonIds = Object.keys(tombstones.lessons);

  const { folders: mergedFolders, idRemap: folderIdRemap } = mergeFoldersWithRemap(
    cleanLocal.folders,
    cleanCloud.folders,
    deletedFolderIds
  );

  // Respect per-word activity timestamp when a tombstone was intentionally cleared by re-adding after deletion
  const survivingWordTombstones = deletedWordIds.filter((idOrText) => {
    const delTs = tombstones.words[idOrText] || 0;
    const localNewer = cleanLocal.savedWords.some(
      (w) => (w.id === idOrText || w.text === idOrText) && getWordActivityTimestamp(w) > delTs
    );
    const cloudNewer = cleanCloud.savedWords.some(
      (w) => (w.id === idOrText || w.text === idOrText) && getWordActivityTimestamp(w) > delTs
    );
    return !localNewer && !cloudNewer;
  });

  const mergedWords = mergeSavedWords(cleanLocal.savedWords, cleanCloud.savedWords, survivingWordTombstones, {
    folderIdRemap,
    deletedFolderIds,
  });

  const survivingLessonTombstones = deletedLessonIds.filter((lessonId) => {
    const delTs = tombstones.lessons[lessonId] || 0;
    const localNewer = cleanLocal.savedLessons.some((l) => l.id === lessonId && getLessonActivityTimestamp(l) > delTs);
    const cloudNewer = cleanCloud.savedLessons.some((l) => l.id === lessonId && getLessonActivityTimestamp(l) > delTs);
    return !localNewer && !cloudNewer;
  });

  const mergedLessons = remapLessonsFolders(
    mergeLessons(cleanLocal.savedLessons, cleanCloud.savedLessons, survivingLessonTombstones),
    folderIdRemap,
    deletedFolderIds
  );

  return {
    merged: {
      savedWords: mergedWords,
      folders: mergedFolders,
      historicalMissingWords: mergeMissingWords(cleanLocal.historicalMissingWords, cleanCloud.historicalMissingWords),
      customDict: mergeCustomDict(cleanLocal.customDict, cleanCloud.customDict),
      savedLessons: mergedLessons,
      tombstones,
    },
    tombstones,
  };
};

const summarizeDataset = (dataset: SyncDatasetPayload) => {
  const realWords = (dataset.savedWords || []).filter((w) => !isUntouchedSampleWord(w));
  const reviewedCount = realWords.reduce(
    (sum, w) => sum + ((w.repetitionCountZhVi || 0) + (w.repetitionCountViZh || 0) > 0 || w.isKnown ? 1 : 0),
    0
  );
  return {
    wordsCount: realWords.length,
    foldersCount: (dataset.folders || []).length,
    lessonsCount: (dataset.savedLessons || []).length,
    reviewedCount,
  };
};

/**
 * Detects whether Local and Cloud have diverged incompatibly (both changed since base or diverged without common base),
 * returning an Anki-style conflict report for user confirmation. Returns null if fast-forward or identical.
 */
export const detectSyncConflict = (params: {
  local: SyncDatasetPayload;
  cloud: SyncDatasetPayload;
  baseDataHash: string | null;
  source: 'initial' | 'realtime' | 'manual';
}): SyncConflictReport | null => {
  const { local, cloud, baseDataHash, source } = params;
  const combinedGraves = mergeTombstones(local.tombstones, cloud.tombstones);

  const cloudHasContent = hasMeaningfulDatasetContent(cloud);
  const strippedLocal: SyncDatasetPayload = {
    ...local,
    savedWords: cloudHasContent
      ? (local.savedWords || []).filter((w) => !isUntouchedSampleWord(w))
      : local.savedWords || [],
  };

  const { dataset: effLocal } = applyTombstonesToDataset(strippedLocal, combinedGraves);
  const { dataset: effCloud } = applyTombstonesToDataset(cloud, combinedGraves);

  const localHasMeaningful = hasMeaningfulDatasetContent({ ...effLocal, tombstones: local.tombstones });
  const cloudHasMeaningful = hasMeaningfulDatasetContent(effCloud);

  const localHash = computeSyncDataHash(effLocal, { excludeSampleWords: true });
  const cloudHash = computeSyncDataHash(effCloud, { excludeSampleWords: true });

  if (localHash === cloudHash) return null;
  if (!localHasMeaningful || !cloudHasMeaningful) return null;

  // Anki fast-forward: if one side still equals the last synced baseline, the other side wins cleanly
  if (baseDataHash && localHash === baseDataHash) return null;
  if (baseDataHash && cloudHash === baseDataHash) return null;

  const reasons: string[] = [];
  const wordDiffs: SyncConflictDetail[] = [];
  const lessonDiffs: SyncConflictDetail[] = [];
  let totalWordDiffs = 0;
  let totalLessonDiffs = 0;

  const localSummary = summarizeDataset(effLocal);
  const cloudSummary = summarizeDataset(effCloud);

  if (localSummary.wordsCount !== cloudSummary.wordsCount) {
    reasons.push(`Số từ vựng lệch nhau (Máy này: ${localSummary.wordsCount}, Cloud: ${cloudSummary.wordsCount})`);
  }
  if (localSummary.foldersCount !== cloudSummary.foldersCount) {
    reasons.push(`Số thư mục lệch nhau (Máy này: ${localSummary.foldersCount}, Cloud: ${cloudSummary.foldersCount})`);
  }
  if (localSummary.lessonsCount !== cloudSummary.lessonsCount) {
    reasons.push(`Số bài học lệch nhau (Máy này: ${localSummary.lessonsCount}, Cloud: ${cloudSummary.lessonsCount})`);
  }

  const localFolderNameById = new Map<string, string>();
  (effLocal.folders || []).forEach((f) => {
    if (f?.id) localFolderNameById.set(f.id, f.name || f.id);
  });
  const cloudFolderNameById = new Map<string, string>();
  (effCloud.folders || []).forEach((f) => {
    if (f?.id) cloudFolderNameById.set(f.id, f.name || f.id);
  });
  const resolveFolderLabel = (folderId: string | null | undefined, map: Map<string, string>): string => {
    if (!folderId) return 'Chưa phân loại';
    return map.get(folderId) || 'Thư mục khác';
  };
  const formatWordStatusSummary = (w: SavedWord, folderMap: Map<string, string>): string => {
    const status = w.isKnown ? 'Đã biết' : w.isSuspended ? 'Đang tạm hoãn' : 'Đang học';
    const reps = (w.repetitionCountZhVi || 0) + (w.repetitionCountViZh || 0);
    const folder = w.folderId ? ` • ${resolveFolderLabel(w.folderId, folderMap)}` : '';
    return `Có (${status}, ôn ${reps} lần${folder})`;
  };

  // Word differences (collected separately from lessons)
  const MAX_DETAIL_ITEMS_PER_GROUP = 100;
  const localByText = new Map<string, SavedWord>();
  effLocal.savedWords.forEach((w) => localByText.set(w.text || w.id, w));
  const cloudByText = new Map<string, SavedWord>();
  effCloud.savedWords.forEach((w) => cloudByText.set(w.text || w.id, w));

  const seenKeys = new Set<string>();
  for (const lw of effLocal.savedWords) {
    const key = lw.text || lw.id;
    seenKeys.add(key);
    const cw = cloudByText.get(key);
    if (!cw) {
      totalWordDiffs++;
      if (wordDiffs.length < MAX_DETAIL_ITEMS_PER_GROUP) {
        wordDiffs.push({
          entityType: 'word',
          key,
          label: lw.text || key,
          reason: 'Chỉ có trên máy này',
          diffs: [
            {
              field: 'Hiện diện',
              localValue: formatWordStatusSummary(lw, localFolderNameById),
              cloudValue: 'Chưa có',
            },
          ],
          localUpdatedAt: getWordActivityTimestamp(lw),
          cloudUpdatedAt: 0,
        });
      }
    } else {
      const localReps = (lw.repetitionCountZhVi || 0) + (lw.repetitionCountViZh || 0);
      const cloudReps = (cw.repetitionCountZhVi || 0) + (cw.repetitionCountViZh || 0);
      const diffParts: string[] = [];
      const diffs: SyncConflictFieldDiff[] = [];

      if (Boolean(lw.isSuspended) !== Boolean(cw.isSuspended)) {
        diffParts.push('trạng thái tạm hoãn');
        diffs.push({
          field: 'Tạm hoãn',
          localValue: lw.isSuspended ? 'Đang tạm hoãn' : 'Không tạm hoãn',
          cloudValue: cw.isSuspended ? 'Đang tạm hoãn' : 'Không tạm hoãn',
        });
      }
      if (Boolean(lw.isKnown) !== Boolean(cw.isKnown)) {
        diffParts.push('trạng thái học');
        diffs.push({
          field: 'Trạng thái',
          localValue: lw.isKnown ? 'Đã biết' : 'Chưa biết',
          cloudValue: cw.isKnown ? 'Đã biết' : 'Chưa biết',
        });
      }
      if (localReps !== cloudReps) {
        diffParts.push(`số lần ôn (${localReps} vs ${cloudReps})`);
        diffs.push({
          field: 'Số lần ôn',
          localValue: `${localReps} lần`,
          cloudValue: `${cloudReps} lần`,
        });
      }
      if ((lw.folderId ?? null) !== (cw.folderId ?? null)) {
        diffParts.push('vị trí thư mục');
        diffs.push({
          field: 'Thư mục',
          localValue: resolveFolderLabel(lw.folderId, localFolderNameById),
          cloudValue: resolveFolderLabel(cw.folderId, cloudFolderNameById),
        });
      }
      if ((lw.pinyin || '') !== (cw.pinyin || '')) {
        diffParts.push('pinyin');
        diffs.push({
          field: 'Pinyin',
          localValue: lw.pinyin || '(trống)',
          cloudValue: cw.pinyin || '(trống)',
        });
      }
      if ((lw.translation || '') !== (cw.translation || '')) {
        diffParts.push('nghĩa');
        diffs.push({
          field: 'Nghĩa',
          localValue: lw.translation || '(trống)',
          cloudValue: cw.translation || '(trống)',
        });
      }
      if (diffParts.length > 0) {
        totalWordDiffs++;
        if (wordDiffs.length < MAX_DETAIL_ITEMS_PER_GROUP) {
          wordDiffs.push({
            entityType: 'word',
            key,
            label: lw.text || key,
            reason: `Khác ${diffParts.join(', ')}`,
            diffs,
            localUpdatedAt: getWordActivityTimestamp(lw),
            cloudUpdatedAt: getWordActivityTimestamp(cw),
          });
        }
      }
    }
  }
  for (const cw of effCloud.savedWords) {
    const key = cw.text || cw.id;
    if (seenKeys.has(key)) continue;
    if (!localByText.has(key)) {
      totalWordDiffs++;
      if (wordDiffs.length < MAX_DETAIL_ITEMS_PER_GROUP) {
        wordDiffs.push({
          entityType: 'word',
          key,
          label: cw.text || key,
          reason: 'Chỉ có trên Cloud',
          diffs: [
            {
              field: 'Hiện diện',
              localValue: 'Chưa có',
              cloudValue: formatWordStatusSummary(cw, cloudFolderNameById),
            },
          ],
          localUpdatedAt: 0,
          cloudUpdatedAt: getWordActivityTimestamp(cw),
        });
      }
    }
  }

  // Lesson differences (collected separately from words)
  const localLessonsById = new Map<string, SavedLesson>();
  effLocal.savedLessons.forEach((l) => localLessonsById.set(l.id, l));
  const cloudLessonsById = new Map<string, SavedLesson>();
  effCloud.savedLessons.forEach((l) => cloudLessonsById.set(l.id, l));
  const formatLessonPresence = (lesson: SavedLesson, folderMap: Map<string, string>): string => {
    const charCount = (lesson.text || '').length;
    const folder = lesson.folderId ? ` • ${resolveFolderLabel(lesson.folderId, folderMap)}` : '';
    return `Có (${charCount} chữ${folder})`;
  };

  for (const ll of effLocal.savedLessons) {
    const cl = cloudLessonsById.get(ll.id);
    if (!cl) {
      totalLessonDiffs++;
      if (lessonDiffs.length < MAX_DETAIL_ITEMS_PER_GROUP) {
        lessonDiffs.push({
          entityType: 'lesson',
          key: ll.id,
          label: ll.title,
          reason: 'Bài học chỉ có trên máy này',
          diffs: [
            {
              field: 'Hiện diện',
              localValue: formatLessonPresence(ll, localFolderNameById),
              cloudValue: 'Chưa có',
            },
          ],
          localUpdatedAt: getLessonActivityTimestamp(ll),
          cloudUpdatedAt: 0,
        });
      }
    } else {
      const diffParts: string[] = [];
      const diffs: SyncConflictFieldDiff[] = [];
      if (ll.title !== cl.title) {
        diffParts.push('tiêu đề');
        diffs.push({
          field: 'Tiêu đề',
          localValue: ll.title || '(không tên)',
          cloudValue: cl.title || '(không tên)',
        });
      }
      if ((ll.folderId ?? null) !== (cl.folderId ?? null)) {
        diffParts.push('thư mục');
        diffs.push({
          field: 'Thư mục',
          localValue: resolveFolderLabel(ll.folderId, localFolderNameById),
          cloudValue: resolveFolderLabel(cl.folderId, cloudFolderNameById),
        });
      }
      if (ll.text !== cl.text) {
        diffParts.push('nội dung');
        diffs.push({
          field: 'Nội dung',
          localValue: `${(ll.text || '').length} chữ`,
          cloudValue: `${(cl.text || '').length} chữ`,
        });
      }
      if (diffs.length > 0) {
        totalLessonDiffs++;
        if (lessonDiffs.length < MAX_DETAIL_ITEMS_PER_GROUP) {
          lessonDiffs.push({
            entityType: 'lesson',
            key: ll.id,
            label: ll.title,
            reason: `Khác ${diffParts.join(', ')}`,
            diffs,
            localUpdatedAt: getLessonActivityTimestamp(ll),
            cloudUpdatedAt: getLessonActivityTimestamp(cl),
          });
        }
      }
    }
  }
  for (const cl of effCloud.savedLessons) {
    if (!localLessonsById.has(cl.id)) {
      totalLessonDiffs++;
      if (lessonDiffs.length < MAX_DETAIL_ITEMS_PER_GROUP) {
        lessonDiffs.push({
          entityType: 'lesson',
          key: cl.id,
          label: cl.title,
          reason: 'Bài học chỉ có trên Cloud',
          diffs: [
            {
              field: 'Hiện diện',
              localValue: 'Chưa có',
              cloudValue: formatLessonPresence(cl, cloudFolderNameById),
            },
          ],
          localUpdatedAt: 0,
          cloudUpdatedAt: getLessonActivityTimestamp(cl),
        });
      }
    }
  }

  const divergentItems: SyncConflictDetail[] = [...wordDiffs, ...lessonDiffs];

  if (reasons.length === 0) {
    reasons.push('Cả máy này và Cloud đều có thay đổi khác nhau chưa đồng bộ.');
  }

  return {
    id: `conflict-${Date.now()}`,
    source,
    detectedAt: Date.now(),
    localSummary,
    cloudSummary,
    reasons,
    divergentItems,
    totalWordDiffs,
    totalLessonDiffs,
    localSnapshot: {
      ...effLocal,
      tombstones: combinedGraves,
    },
    cloudSnapshot: {
      ...effCloud,
      tombstones: combinedGraves,
    },
  };
};

const applyFolderRemap = <T extends { folderId?: string | null }>(
  items: T[],
  folderIdRemap?: Map<string, string>,
  deletedFolderIds: string[] = []
): T[] => {
  if (!Array.isArray(items) || (deletedFolderIds.length === 0 && (!folderIdRemap || folderIdRemap.size === 0))) {
    return items;
  }
  const deletedSet = new Set(deletedFolderIds);
  let changed = false;
  const next = items.map(item => {
    const resolved = resolveRemappedFolderId(item.folderId, folderIdRemap, deletedSet);
    const current = item.folderId ?? null;
    if (resolved === current) return item;
    changed = true;
    return { ...item, folderId: resolved };
  });
  return changed ? next : items;
};

/**
 * Applies duplicate-folder remapping and deleted-folder cleanup to a list of saved words.
 */
export const remapSavedWordsFolders = (
  words: SavedWord[],
  folderIdRemap?: Map<string, string>,
  deletedFolderIds: string[] = []
): SavedWord[] => applyFolderRemap(words, folderIdRemap, deletedFolderIds);

/**
 * Applies duplicate-folder remapping and deleted-folder cleanup to a list of saved lessons.
 */
export const remapLessonsFolders = (
  lessons: SavedLesson[],
  folderIdRemap?: Map<string, string>,
  deletedFolderIds: string[] = []
): SavedLesson[] => applyFolderRemap(lessons, folderIdRemap, deletedFolderIds);

/**
 * Merges local and cloud folders by id, unifies duplicate sibling folders sharing (parentId, name),
 * and returns both the merged folder list and the ID remap for referencing words/lessons.
 */
export const mergeFoldersWithRemap = (
  local: Folder[],
  cloud: Folder[],
  deletedFolderIds: string[] = []
): MergeFoldersResult => {
  const deletedSet = new Set(Array.isArray(deletedFolderIds) ? deletedFolderIds : []);
  const safeLocal = Array.isArray(local) ? local : [];
  const safeCloud = Array.isArray(cloud) ? cloud : [];
  const byId = new Map<string, Folder>();

  safeCloud.forEach(f => {
    if (f?.id && !deletedSet.has(f.id)) byId.set(f.id, f);
  });
  safeLocal.forEach(f => {
    if (!f?.id || deletedSet.has(f.id)) return;
    const existing = byId.get(f.id);
    if (!existing) {
      byId.set(f.id, f);
    } else {
      const localTs = f.updatedAt || f.createdAt || 0;
      const cloudTs = existing.updatedAt || existing.createdAt || 0;
      if (localTs >= cloudTs) {
        byId.set(f.id, f);
      }
    }
  });

  const idRemap = new Map<string, string>();
  const resolveParent = (parentId?: string | null): string => {
    const resolved = resolveRemappedFolderId(parentId, idRemap, deletedSet);
    return resolved ?? "";
  };

  // Deduplicate sibling folders sharing the same (resolvedParentId, trimmed lowercase name), repeating for nested subfolders
  let active = Array.from(byId.values());
  let changed = true;
  let guard = 0;
  while (changed && guard < 12) {
    changed = false;
    guard += 1;
    const bySiblingKey = new Map<string, Folder>();
    for (const f of active) {
      const parentKey = resolveParent(f.parentId);
      const nameKey = (f.name || "").trim().toLowerCase();
      if (!nameKey) {
        bySiblingKey.set(`__empty_${f.id}`, f);
        continue;
      }
      const key = `${parentKey}::${nameKey}`;
      const existing = bySiblingKey.get(key);
      if (!existing) {
        bySiblingKey.set(key, f);
      } else {
        const existingCreated = existing.createdAt || Number.MAX_SAFE_INTEGER;
        const candidateCreated = f.createdAt || Number.MAX_SAFE_INTEGER;
        const existingUpdated = existing.updatedAt || existing.createdAt || 0;
        const candidateUpdated = f.updatedAt || f.createdAt || 0;

        // Keep older createdAt id as canonical; take newest metadata/name
        const keepExistingAsCanonical = existingCreated <= candidateCreated;
        const canonical = keepExistingAsCanonical ? existing : f;
        const duplicate = keepExistingAsCanonical ? f : existing;
        const newest = candidateUpdated >= existingUpdated ? f : existing;

        const unified: Folder = {
          ...canonical,
          name: newest.name,
          createdAt: Math.min(existingCreated, candidateCreated),
          parentId: canonical.parentId ?? duplicate.parentId ?? null,
        };
        const maxUpdated = Math.max(existing.updatedAt || 0, f.updatedAt || 0);
        if (maxUpdated > 0) unified.updatedAt = maxUpdated;

        bySiblingKey.set(key, unified);
        if (duplicate.id !== canonical.id) {
          idRemap.set(duplicate.id, canonical.id);
          changed = true;
        }
      }
    }
    active = Array.from(bySiblingKey.values());
  }

  const survivingIds = new Set(active.map(f => f.id));
  const finalized = active.map(f => {
    const resolvedParent = resolveRemappedFolderId(f.parentId, idRemap, deletedSet);
    const validParent = resolvedParent && resolvedParent !== f.id && survivingIds.has(resolvedParent)
      ? resolvedParent
      : null;
    if ((f.parentId ?? null) === validParent) return f;
    return { ...f, parentId: validParent };
  });

  return { folders: finalized, idRemap };
};

export const mergeFolders = (local: Folder[], cloud: Folder[], deletedFolderIds: string[] = []): Folder[] =>
  mergeFoldersWithRemap(local, cloud, deletedFolderIds).folders;

export const mergeMissingWords = (local: Token[], cloud: Token[]): Token[] => {
  const safeLocal = Array.isArray(local) ? local : [];
  const safeCloud = Array.isArray(cloud) ? cloud : [];
  const map = new Map<string, Token>();
  safeCloud.forEach(t => { if (t?.text) map.set(t.text, t); });
  safeLocal.forEach(t => {
    if (t?.text && !map.has(t.text)) map.set(t.text, t);
  });
  return Array.from(map.values());
};

export const mergeCustomDict = (
  local: Record<string, Partial<Token>>,
  cloud: Record<string, Partial<Token>>
): Record<string, Partial<Token>> => {
  const cleanEntry = (entry: Partial<Token> | undefined): Partial<Token> => {
    const out: Record<string, any> = {};
    if (!entry || typeof entry !== 'object') return out;
    for (const k of Object.keys(entry)) {
      const v = (entry as Record<string, any>)[k];
      if (v !== undefined) out[k] = v;
    }
    return out;
  };

  const merged: Record<string, Partial<Token>> = {};
  if (cloud && typeof cloud === 'object') {
    for (const key of Object.keys(cloud)) {
      merged[key] = cleanEntry(cloud[key]);
    }
  }
  if (local && typeof local === 'object') {
    for (const key of Object.keys(local)) {
      const cleanLocal = cleanEntry(local[key]);
      if (merged[key]) {
        merged[key] = { ...merged[key], ...cleanLocal };
      } else {
        merged[key] = cleanLocal;
      }
    }
  }
  return merged;
};

export const mergeLessons = (local: any[], cloud: any[], deletedLessonIds: string[] = []): any[] => {
  const deletedSet = new Set(Array.isArray(deletedLessonIds) ? deletedLessonIds : []);
  const safeLocal = Array.isArray(local) ? local : [];
  const safeCloud = Array.isArray(cloud) ? cloud : [];
  const map = new Map<string, any>();
  safeCloud.forEach(l => {
    if (l?.id && !deletedSet.has(l.id)) map.set(l.id, l);
  });
  safeLocal.forEach(l => {
    if (!l?.id) return;
    if (!map.has(l.id)) {
      map.set(l.id, l);
    } else {
      const existing = map.get(l.id);
      const localModified = l.updatedAt || l.savedAt || 0;
      const cloudModified = existing.updatedAt || existing.savedAt || 0;
      if (localModified >= cloudModified) {
        map.set(l.id, l);
      } else if (
        Array.isArray(l.tokens) &&
        l.tokens.length > 0 &&
        !(Array.isArray(existing.tokens) && existing.tokens.length > 0) &&
        l.text === existing.text
      ) {
        // Cloud copies never carry cached tokens; keep the local analysis when the text is unchanged
        map.set(l.id, { ...existing, tokens: l.tokens });
      }
    }
  });
  const result = Array.from(map.values());
  result.sort((a, b) => (b.savedAt || 0) - (a.savedAt || 0));
  return result;
};
