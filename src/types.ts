export interface ExampleSentence {
  chinese: string;
  pinyin: string;
  vietnamese: string;
}

export interface Token {
  type: "word" | "punctuation" | "whitespace";
  text: string;
  pinyin?: string;
  translation?: string;
  partOfSpeech?: string;
  example?: ExampleSentence;
  hskLevel?: string;
  imageUrl?: string;
}

export interface Folder {
  id: string;
  name: string;
  createdAt: number;
  parentId?: string | null;
  updatedAt?: number;
}

export interface SavedWord {
  id: string;
  text: string;
  pinyin: string;
  translation: string;
  partOfSpeech?: string;
  hskLevel?: string;
  example?: ExampleSentence;
  savedAt: number;
  isKnown?: boolean;
  isSuspended?: boolean;
  folderId?: string | null;
  folderUpdatedAt?: number;
  imageUrl?: string;
  // Spaced Repetition details (SuperMemo-2 inspired)
  nextReviewDateZhVi?: number;
  intervalZhVi?: number;
  repetitionCountZhVi?: number;
  easinessFactorZhVi?: number;

  nextReviewDateViZh?: number;
  intervalViZh?: number;
  repetitionCountViZh?: number;
  easinessFactorViZh?: number;
  lastPracticeScore?: number | null;
  lastModified?: number;
  savedExercises?: {
    cloze?: ClozeExercise[];
    ordering?: OrderingExercise[];
  };
}

export interface ClozeExercise {
  targetWord?: string;
  sentence: string;
  pinyin: string;
  translation: string;
  answer: string;
  options: string[];
}

export interface OrderingExercise {
  type?: 'insert_word' | 'ordering';
  targetWord?: string;
  shuffledWords?: string[];
  sentenceWithGaps?: string;
  correctOption?: string;
  correctSentence: string;
  pinyin: string;
  translation: string;
  structureExplanation?: string;
}

export interface SavedLesson {
  id: string;
  title: string;
  text: string;
  folderId?: string | null;
  savedAt: number;
  updatedAt?: number;
  tokens?: Token[];
}

export interface Lesson {
  id: string;
  title: string;
  level: "HSK 1" | "HSK 2" | "HSK 3" | "HSK 4" | "Học đường" | "Đời sống" | "Tập tin";
  text: string;
  description: string;
}

export interface SyncTombstoneMap {
  [idOrKey: string]: number;
}

export interface SyncTombstones {
  words: SyncTombstoneMap;
  folders: SyncTombstoneMap;
  lessons: SyncTombstoneMap;
}

export interface SyncDatasetPayload {
  savedWords: SavedWord[];
  folders: Folder[];
  historicalMissingWords: Token[];
  customDict: Record<string, Partial<Token>>;
  savedLessons: SavedLesson[];
  tombstones?: SyncTombstones;
}

export interface SyncConflictFieldDiff {
  field: string;
  localValue: string;
  cloudValue: string;
}

export interface SyncConflictDetail {
  entityType: 'word' | 'folder' | 'lesson';
  key: string;
  label: string;
  reason: string;
  diffs?: SyncConflictFieldDiff[];
  localUpdatedAt: number;
  cloudUpdatedAt: number;
}

export interface SyncConflictReport {
  id: string;
  source: 'initial' | 'realtime' | 'manual';
  detectedAt: number;
  localSummary: {
    wordsCount: number;
    foldersCount: number;
    lessonsCount: number;
    reviewedCount: number;
  };
  cloudSummary: {
    wordsCount: number;
    foldersCount: number;
    lessonsCount: number;
    reviewedCount: number;
  };
  reasons: string[];
  divergentItems: SyncConflictDetail[];
  totalWordDiffs?: number;
  totalLessonDiffs?: number;
  localSnapshot: SyncDatasetPayload;
  cloudSnapshot: SyncDatasetPayload;
}
