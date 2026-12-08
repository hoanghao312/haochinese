import { Folder, SavedLesson, SavedWord, SyncTombstones, Token } from '../types';

export type RecordSyncStatus = 'synced' | 'pending';

export interface SyncEntityMeta {
  id: string;
  updatedAt: number;
  isDeleted: boolean;
  syncStatus: RecordSyncStatus;
}

export interface LocalVocabularyRecord extends SavedWord, SyncEntityMeta {
  id: string;
  updatedAt: number;
  isDeleted: boolean;
  syncStatus: RecordSyncStatus;
}

export type CloudVocabularyDoc = Omit<LocalVocabularyRecord, 'syncStatus'>;

export interface LocalFolderRecord extends Folder, SyncEntityMeta {
  id: string;
  updatedAt: number;
  isDeleted: boolean;
  syncStatus: RecordSyncStatus;
}

export type CloudFolderDoc = Omit<LocalFolderRecord, 'syncStatus'>;

export interface CloudSyncInfoMeta {
  lastServerUpdatedAt: number;
  schemaVersion: number;
  updatedAt?: number;
}

export interface LocalSyncMetaRecord {
  key: string;
  value: number | string | boolean | null;
}

export type DeltaSyncPhase = 'idle' | 'pushing' | 'pulling' | 'merging' | 'success' | 'error';

export interface SyncProgressUpdate {
  phase: DeltaSyncPhase;
  message: string;
  processed: number;
  total: number;
}

export interface SyncAppExtras {
  savedLessons: SavedLesson[];
  customDict: Record<string, Partial<Token>>;
  historicalMissingWords: Token[];
  tombstones: SyncTombstones;
}

export interface DeltaSyncResult {
  pushedVocabs: number;
  pushedFolders: number;
  pulledVocabs: number;
  pulledFolders: number;
  pushedLessons?: number;
  pulledLessons?: number;
  lastSyncedAt: number;
  serverUpdatedAt: number;
  largeDivergenceDetected?: boolean;
  extras?: SyncAppExtras;
  sourceChannel?: string;
}

export type OneWaySyncMode = 'force_upload' | 'force_download';

export interface CloudSnapshotSummary {
  vocabCount: number;
  folderCount: number;
  lessonCount?: number;
  lastServerUpdatedAt: number | null;
  sourceChannel?: string;
}
