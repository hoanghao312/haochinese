import React, { useState, useEffect, useRef, useMemo } from "react";
import { motion, AnimatePresence } from "motion/react";
import { Token, SavedWord, Lesson, Folder, SavedLesson, SyncTombstones, SyncDatasetPayload, SyncConflictReport } from "./types";
import { SAMPLE_LESSONS } from "./data/lessons";
import { speakMandarin, prefetchMandarinSpeech, pauseSpeech, resumeSpeech, cancelSpeech, fadeOutSpeech, seekCurrentSpeech, isManuallyPaused, getCuratedChineseVoices, setGlobalVoiceURI, unlockAudioPlayback } from "./utils/speech";
import {
  buildParagraphSpeechPlan,
  buildOptimizedSpeechSegment,
  buildReaderSentenceTimeline,
  computeTotalTimelineDuration,
  getSegmentStartSec,
  getSegmentResolvedDuration,
  resolveActiveSentenceTimelineIndex,
  resolveSeekTargetInPlan,
  resolveTimeForCharIndex,
  formatAudioTime,
  READER_SPEECH_RATE,
  SpeechPlanSegment,
} from "./utils/readerSpeechTimeline";
import TextReader from "./components/TextReader";
import WordPopup from "./components/WordPopup";
import SavedWordsList from "./components/SavedWordsList";
import ConfirmModal from "./components/ConfirmModal";
import FileUploader from "./components/FileUploader";
import DictUploader from "./components/DictUploader";
import PracticeDocUploader from "./components/PracticeDocUploader";
import AssistantChat from "./components/AssistantChat";
import NotebookChat from "./components/NotebookChat";
import Practice from "./components/Practice";
import AudacityAudioPlayer from "./components/AudacityAudioPlayer";
import SavedLessonsList from "./components/SavedLessonsList";
import SaveLessonModal from "./components/SaveLessonModal";
import RadicalBreakdownModal from "./components/RadicalBreakdownModal";
import AnkiSyncConflictModal, { ConflictResolutionChoice } from "./components/AnkiSyncConflictModal";
import { SyncNavButton, formatRelativeSyncTime } from "./components/SyncNavButton";
import { OneWaySyncModal } from "./components/OneWaySyncModal";
import { MessageSquare } from "lucide-react";
import { calculateSM2 } from "./utils/sm2";
import { getHskLevel } from "./utils/hskLookup";
import { initAuth, googleSignIn, logout, processRedirectSignIn, getRememberLogin, setRememberLogin } from "./utils/auth";
import {
  syncDelta,
  forceUpload,
  forceDownload,
  getCloudSnapshotSummary,
} from "./services/syncService";
import {
  initializeOfflineStore,
  loadActiveOfflineData,
  getPendingChangesCount,
  getLastSyncedAt,
  syncStateDiffToDexie,
} from "./db/dexieDb";
import { OneWaySyncMode, SyncAppExtras, SyncProgressUpdate } from "./types/sync";
import {
  syncDataToFirestore,
  fetchDataFromFirestore,
  getOrCreateSyncClientId,
  CloudFetchStats,
} from "./utils/firestore";
import {
  mergeSavedWords,
  mergeFoldersWithRemap,
  remapSavedWordsFolders,
  remapLessonsFolders,
  mergeMissingWords,
  mergeCustomDict,
  mergeLessons,
  getLessonActivityTimestamp,
  isUntouchedSampleWord,
  createEmptyTombstones,
  normalizeSyncTombstones,
  mergeTombstones,
  applyTombstonesToDataset,
  computeSyncDataHash,
  computeTombstonesHash,
  computeSyncExtrasSignature,
  mergeSyncDatasets,
  detectSyncConflict,
  migrateKnownWordsToSuspended,
  migrateDatasetKnownWordsToSuspended,
} from "./utils/sync";
import { isValidPinyin, isValidTranslation, mergeTokenWithDictionaries, resolveSyncedWordData } from "./utils/wordDataSync";
import { prewarmSentenceTranslationsForTokens } from "./utils/sentenceTranslation";
import { User } from "firebase/auth";
import { Cloud, CloudOff, LogOut, RefreshCw, ArrowLeftRight
} from "lucide-react";
import { 
  Sparkles, 
  Eye, 
  History, 
  BookOpen, 
  PlusCircle, 
  HelpCircle, 
  Flame, 
  Layers,
  FileText,
  BadgeAlert,
  ChevronRight,
  Bookmark,
  Upload,
  Maximize2,
  Minimize2,
  Droplets,
  Pause,
  Play,
  Repeat,
  Database,
  AlertCircle,
  X,
  Check,
  Download,
  ScanText,
  Loader2,
  Home,
  Book,
  User as UserIcon,
  Edit2,
  Headphones,
  ArrowLeft,
  ChevronDown,
  Languages,
  SkipBack,
  SkipForward,
  AlertTriangle,
  GitMerge,
  Radio,
  History as HistoryIcon
  , Snail,
  Scissors
} from "lucide-react";
import * as XLSX from "xlsx";

export default function App() {
  const [selectedLesson, setSelectedLesson] = useState<Lesson>(SAMPLE_LESSONS[0]);
  const [customText, setCustomText] = useState<string>("");
  const [tokens, setTokens] = useState<Token[]>([]);
  const [isLoading, setIsLoading] = useState<boolean>(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  
  // Interactive reader state
  const [showPinyin, setShowPinyin] = useState<boolean>(false);
  const [showSentenceTranslation, setShowSentenceTranslation] = useState<boolean>(false);
  const [isTextDisplayMenuOpen, setIsTextDisplayMenuOpen] = useState<boolean>(false);
  const [showBackground, setShowBackground] = useState<boolean>(false);
  const [readingFontSize, setReadingFontSizeState] = useState<'sm' | 'md'>(() => {
    const saved = localStorage.getItem('chinese_app_reading_font_size');
    return saved === 'sm' ? 'sm' : 'md';
  });

  const setReadingFontSize = (size: 'sm' | 'md') => {
    setReadingFontSizeState(size);
    localStorage.setItem('chinese_app_reading_font_size', size);
  };

  const renderDisplayToggles = (disabled: boolean, includeIds = false) => (
    <div className="flex items-center gap-1 sm:gap-1.5 flex-nowrap shrink-0">
      {/* Pinyin Toggle (Phím P) */}
      <button
        type="button"
        onClick={() => setShowPinyin((prev) => !prev)}
        disabled={disabled}
        className={`flex items-center justify-center gap-1 w-7 h-7 sm:w-auto sm:px-2.5 sm:py-1.5 rounded-lg sm:rounded-xl border text-xs font-semibold transition sm:min-h-[36px] disabled:opacity-50 cursor-pointer whitespace-nowrap shrink-0 ${
          showPinyin
            ? "bg-indigo-50 border-indigo-200 text-indigo-700"
            : "bg-slate-100 hover:bg-slate-200/70 text-slate-700 border-slate-200"
        }`}
        title={showPinyin ? "Đang hiện Pinyin (Phím P)" : "Hiện Pinyin (Phím P)"}
        id={includeIds ? "btn-toggle-pinyin" : undefined}
      >
        <Eye className="w-3.5 h-3.5 shrink-0" />
        <span className="hidden sm:inline">Pinyin</span>
      </button>

      {/* Vietnamese Sentence Translation Toggle */}
      <button
        type="button"
        onClick={() => setShowSentenceTranslation((prev) => !prev)}
        disabled={disabled}
        className={`flex items-center justify-center gap-1 w-7 h-7 sm:w-auto sm:px-2.5 sm:py-1.5 rounded-lg sm:rounded-xl border text-xs font-semibold transition sm:min-h-[36px] disabled:opacity-50 cursor-pointer whitespace-nowrap shrink-0 ${
          showSentenceTranslation
            ? "bg-indigo-50 border-indigo-200 text-indigo-700"
            : "bg-slate-100 hover:bg-slate-200/70 text-slate-700 border-slate-200"
        }`}
        title={
          showSentenceTranslation
            ? "Đang hiện nghĩa tiếng Việt từng câu"
            : "Hiện nghĩa tiếng Việt từng câu dưới chữ Hán"
        }
        id={includeIds ? "btn-toggle-sentence-translation" : undefined}
      >
        <Languages className="w-3.5 h-3.5 shrink-0" />
        <span className="hidden sm:inline">Nghĩa Việt</span>
      </button>

      {/* Font Size Selector: S / M / L / XL */}
      {renderFontSizeSelector()}
    </div>
  );

  const renderFontSizeSelector = () => {
    const options: Array<{ value: 'sm' | 'md'; label: string; title: string }> = [
      { value: 'sm', label: 'S', title: 'Cỡ chữ nhỏ S (cho điện thoại)' },
      { value: 'md', label: 'M', title: 'Cỡ chữ M (mặc định)' },
    ];
    return (
      <div className="flex items-center gap-0.5 p-0.5 bg-slate-100 border border-slate-200 rounded-lg sm:rounded-xl h-7 sm:min-h-[36px] shrink-0" title="Chỉnh cỡ chữ Hán">
        {options.map((opt) => (
          <button
            key={opt.value}
            type="button"
            onClick={() => setReadingFontSize(opt.value)}
            className={`px-1 sm:px-2 py-0.5 sm:py-1 rounded-md sm:rounded-lg text-[10px] sm:text-[11px] font-bold transition cursor-pointer uppercase ${
              readingFontSize === opt.value
                ? 'bg-indigo-600 text-white shadow-2xs'
                : 'text-slate-600 hover:text-slate-900'
            }`}
            title={opt.title}
          >
            {opt.label}
          </button>
        ))}
      </div>
    );
  };

  const [activeToken, setActiveToken] = useState<Token | null>(null);
  const [paragraphSpeaking, setParagraphSpeaking] = useState<boolean>(false);
  const [paragraphPaused, setParagraphPaused] = useState<boolean>(false);
  const [isLoopingParagraph, setIsLoopingParagraphState] = useState<boolean>(false);
  const [isSlowReading, setIsSlowReading] = useState<boolean>(false);
  const [showSentenceSegments, setShowSentenceSegments] = useState<boolean>(false);
  const [selectedSentenceSegment, setSelectedSentenceSegment] = useState<number | null>(null);
  const showSentenceSegmentsRef = useRef(false);
  const slowReadingRef = useRef(false);
  const [currentUser, setCurrentUser] = useState<User | null>(null);
  const [isSigningIn, setIsSigningIn] = useState<boolean>(false);
  const [rememberLogin, setRememberLoginState] = useState<boolean>(() => getRememberLogin());
  const [authError, setAuthError] = useState<string | null>(null);
  const [syncStatus, setSyncStatus] = useState<'idle' | 'pushing' | 'pulling' | 'success_push' | 'success_pull' | 'conflict'>('idle');
  const [syncWordCount, setSyncWordCount] = useState<number>(0);
  const [syncProgress, setSyncProgress] = useState<number>(0);
  const [syncLessonCount, setSyncLessonCount] = useState<number>(0);
  const [syncLessonProgress, setSyncLessonProgress] = useState<number>(0);
  const [syncElapsedSec, setSyncElapsedSec] = useState<number>(0);
  const [lastSyncDurationSec, setLastSyncDurationSec] = useState<number | null>(null);
  const syncStartedAtRef = useRef<number | null>(null);
  const [lastSyncTime, setLastSyncTime] = useState<Date | null>(null);
  const [syncError, setSyncError] = useState<string | null>(null);
  const [cloudStats, setCloudStats] = useState<CloudFetchStats | null>(null);
  const [backupMessage, setBackupMessage] = useState<string | null>(null);
  const [syncTombstones, setSyncTombstones] = useState<SyncTombstones>(() => {
    try {
      const rawMap = localStorage.getItem("thao_mochi_sync_tombstones");
      const parsedMap = rawMap ? JSON.parse(rawMap) : undefined;
      const legacyWords = JSON.parse(localStorage.getItem("deleted_word_ids") || "[]");
      const legacyFolders = JSON.parse(localStorage.getItem("deleted_folder_ids") || "[]");
      const legacyLessons = JSON.parse(localStorage.getItem("deleted_lesson_ids") || "[]");
      const normalized = normalizeSyncTombstones(parsedMap, {
        words: Array.isArray(legacyWords) ? legacyWords : [],
        folders: Array.isArray(legacyFolders) ? legacyFolders : [],
        lessons: Array.isArray(legacyLessons) ? legacyLessons : [],
      });
      if (legacyWords.length || legacyFolders.length || legacyLessons.length) {
        localStorage.setItem("thao_mochi_sync_tombstones", JSON.stringify(normalized));
        localStorage.removeItem("deleted_word_ids");
        localStorage.removeItem("deleted_folder_ids");
        localStorage.removeItem("deleted_lesson_ids");
      }
      return normalized;
    } catch {
      return createEmptyTombstones();
    }
  });
  const [activeConflict, setActiveConflict] = useState<SyncConflictReport | null>(null);
  const [deferredConflict, setDeferredConflict] = useState<SyncConflictReport | null>(null);
  const [isResolvingConflict, setIsResolvingConflict] = useState<boolean>(false);
  const [realtimeConnected, setRealtimeConnected] = useState<boolean>(false);
  const [syncNotice, setSyncNotice] = useState<string | null>(null);
  const [isOnline, setIsOnline] = useState<boolean>(() =>
    typeof navigator !== "undefined" ? navigator.onLine : true
  );
  const [pendingSyncCount, setPendingSyncCount] = useState<number>(0);
  const [dexieProgress, setDexieProgress] = useState<SyncProgressUpdate | null>(null);
  const [dexieLastSyncedAt, setDexieLastSyncedAt] = useState<number | null>(null);
  const [oneWaySyncMode, setOneWaySyncMode] = useState<OneWaySyncMode | null>(null);
  const [oneWayCloudSummary, setOneWayCloudSummary] = useState<{
    vocabCount: number;
    folderCount: number;
  } | null>(null);
  const [isExecutingOneWaySync, setIsExecutingOneWaySync] = useState<boolean>(false);

  const dexieReadyRef = useRef<boolean>(false);
  const dexieSyncInFlightRef = useRef<boolean>(false);
  const syncRequestedWhileBusyRef = useRef<boolean>(false);
  const lastSyncedExtrasSigRef = useRef<string | null>(null);
  const lastForegroundSyncAtRef = useRef<number>(0);
  const prevDexieWordsRef = useRef<SavedWord[]>([]);
  const prevDexieFoldersRef = useRef<Folder[]>([]);
  const currentUserRef = useRef<User | null>(null);
  const [hasPreSyncSnapshot, setHasPreSyncSnapshot] = useState<boolean>(() => {
    try {
      return Boolean(localStorage.getItem("thao_mochi_pre_sync_backup"));
    } catch {
      return false;
    }
  });

  const latestSyncDataRef = React.useRef<SyncDatasetPayload>({
    savedWords: [],
    folders: [],
    historicalMissingWords: [],
    customDict: {},
    savedLessons: [],
    tombstones: createEmptyTombstones(),
  });
  const syncClientIdRef = React.useRef<string>(getOrCreateSyncClientId());
  const baseDataHashRef = React.useRef<string | null>(null);
  const baseGravesHashRef = React.useRef<string | null>(null);
  const isConflictPausedRef = React.useRef<boolean>(false);
  const isApplyingRemoteRef = React.useRef<boolean>(false);
  const realtimeUnsubRef = React.useRef<(() => void) | null>(null);
  const syncAbortControllerRef = React.useRef<AbortController | null>(null);
  const autoSyncAbortControllerRef = React.useRef<AbortController | null>(null);
  const backupFileInputRef = React.useRef<HTMLInputElement | null>(null);

  // Removed fake interval, progress is now updated by callbacks
  
  const handleStopSync = () => {
    if (syncAbortControllerRef.current) {
      syncAbortControllerRef.current.abort();
      syncAbortControllerRef.current = null;
    }
    if (autoSyncAbortControllerRef.current) {
      autoSyncAbortControllerRef.current.abort();
      autoSyncAbortControllerRef.current = null;
    }
    resetSyncTimer();
    setSyncStatus(activeConflict ? 'conflict' : 'idle');
  };

  const handleSwitchAccount = async () => {
    if (isSigningIn) return;
    setAuthError(null);
    setIsSigningIn(true);
    setRememberLogin(rememberLogin);
    try {
      await logout();
      await googleSignIn();
    } catch (error: any) {
      setAuthError(`Đổi tài khoản thất bại${error?.code ? ` (${error.code})` : ''}: ${error?.message || 'Vui lòng thử lại.'}`);
    } finally {
      setIsSigningIn(false);
    }
  };

  const handleGoogleSignIn = async () => {
    if (isSigningIn) return;
    setAuthError(null);
    setIsSigningIn(true);
    setRememberLogin(rememberLogin);
    try {
      await googleSignIn();
    } catch (error: any) {
      const code = error?.code || '';
      if (code === 'auth/unauthorized-domain') {
        const currentHost = typeof window !== 'undefined' ? window.location.hostname : 'localhost';
        setAuthError(
          `Tên miền "${currentHost}" chưa được cấp quyền trong Authorized domains của Firebase Auth. Hãy thêm "${currentHost}" vào Firebase Console → Authentication → Settings → Authorized domains, hoặc dùng cấu hình dự án Firebase riêng trong firebase-applet-config.json.`
        );
      } else if (code === 'auth/popup-blocked') {
        setAuthError('Trình duyệt đang chặn cửa sổ bật lên (popup). Hãy cho phép popup cho trang này rồi bấm thử lại.');
      } else if (code === 'auth/network-request-failed') {
        setAuthError('Không thể kết nối tới Google/Firebase. Vui lòng kiểm tra lại kết nối mạng.');
      } else if (code === 'auth/operation-not-allowed') {
        setAuthError('Đăng nhập Google chưa được bật trong Firebase Authentication của dự án.');
      } else {
        setAuthError(`Đăng nhập thất bại${code ? ` (${code})` : ''}: ${error?.message || 'Vui lòng thử lại.'}`);
      }
    } finally {
      setIsSigningIn(false);
    }
  };


  const isLoopingRef = React.useRef(false);
  const paragraphSpeakingSessionRef = React.useRef(0);
  const [audioElapsedSec, setAudioElapsedSec] = useState<number>(0);
  const [audioDurationSec, setAudioDurationSec] = useState<number>(0);
  const [scrubTimeSec, setScrubTimeSec] = useState<number | null>(null);
  const isScrubbingRef = React.useRef(false);
  const realSegmentDurationsRef = React.useRef<Map<string, number>>(new Map());
  const activeSpeechPlanRef = React.useRef<SpeechPlanSegment[]>([]);
  const [activeSpeechPlan, setActiveSpeechPlan] = useState<SpeechPlanSegment[]>([]);
  const activeSegmentIdxRef = React.useRef<number>(-1);
  
  const setIsLoopingParagraph = (val: boolean) => {
    isLoopingRef.current = val;
    setIsLoopingParagraphState(val);
  };
  const [speakingCharIndex, setSpeakingCharIndex] = useState<number | null>(null);
  const [mispronouncedWords, setMispronouncedWords] = useState<string[]>([]);
  const [isFullscreen, setIsFullscreen] = useState<boolean>(false);
  
  // Wordbook / saved words
  const [savedWords, setSavedWords] = useState<SavedWord[]>([]);
  const [folders, setFolders] = useState<Folder[]>([]);

  const sortedFolders = React.useMemo(() => {
    return [...folders].sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' }));
  }, [folders]);

  // Saved lessons
  const [savedLessons, setSavedLessons] = useState<SavedLesson[]>([]);

  // Historical missing words explicitly tracked
  const [historicalMissingWords, setHistoricalMissingWords] = useState<Token[]>([]);
  const [selectedMissingWords, setSelectedMissingWords] = useState<string[]>([]);
  const [isLookingUpMerged, setIsLookingUpMerged] = useState(false);
  
  // Custom dictionary edits mapping (persists across document segmentations)
  const [customDict, setCustomDict] = useState<Record<string, Partial<Token>>>({});
  
  // Streak simulator
  const [streakDays, setStreakDays] = useState<number>(12);
  const [practiceFolderId, setPracticeFolderId] = useState<string | 'all' | 'uncategorized' | null>(null);
  const [practiceWordId, setPracticeWordId] = useState<string | null>(null);
  const [practiceTrigger, setPracticeTrigger] = useState<{timestamp: number, type: 'cloze' | 'ordering'}>({timestamp: 0, type: 'cloze'});

  // Tab indicator for source entry (Dán chữ vs Upload File)
  const [mainTab, setMainTab] = useState<"home" | "vocabulary" | "practice" | "chat" | "notebook" | "account" | "lessons">("home");
  const mainTabRef = useRef(mainTab);
  mainTabRef.current = mainTab;
  const [studyMode, setStudyMode] = useState<"reader" | "listening_room">("reader");
  const [isListeningRoomMaximized, setIsListeningRoomMaximized] = useState(false);
  const [isChatWindowOpen, setIsChatWindowOpen] = useState(false);
  const [isNavVisible, setIsNavVisible] = useState(true);
  const lastScrollYRef = useRef(0);
  const bottomNavRef = useRef<HTMLElement | null>(null);
  const navOpenedByHoverRef = useRef<boolean>(false);
  const navHoverHideTimerRef = useRef<number | null>(null);
  const [inputSourceTab, setInputSourceTab] = useState<"paste" | "file" | "dict" | "practice_docs" | "missing_words">("paste");
  const [isInlineEditing, setIsInlineEditing] = useState(false);
  const [isEditingTitle, setIsEditingTitle] = useState(false);
  const [editingTitleValue, setEditingTitleValue] = useState("");
  const [isSaveLessonModalOpen, setIsSaveLessonModalOpen] = useState(false);
  const [isRadicalModalOpen, setIsRadicalModalOpen] = useState(false);
  const [radicalModalWord, setRadicalModalWord] = useState<string>("是");
  const [isInputExpanded, setIsInputExpanded] = useState<boolean>(false);
  const [highlightedRadicalWords, setHighlightedRadicalWords] = useState<string[]>([]);
  const [radicalModalSource, setRadicalModalSource] = useState<'text' | 'vocabulary'>('text');

  const handleOpenRadicalBreakdown = (word: string, source: 'text' | 'vocabulary' = 'text') => {
    const trimmed = word.trim();
    if (!trimmed) return;
    setRadicalModalWord(trimmed);
    setRadicalModalSource(source);
    if (source === 'text') {
      setHighlightedRadicalWords(prev => {
        if (!prev.includes(trimmed)) {
          return [...prev, trimmed];
        }
        return prev;
      });
    }
    setIsRadicalModalOpen(true);
  };
  const [viewingLessonId, setViewingLessonId] = useState<string | null>(null);
  const [activeFolderId, setActiveFolderId] = useState<string | null>(null);
  const [lessonStudyMode, setLessonStudyMode] = useState<"reader" | "listening_room">("reader");
  const [lessonTokens, setLessonTokens] = useState<Token[]>([]);
  const [isLessonLoading, setIsLessonLoading] = useState<boolean>(false);
  const [lessonErrorMessage, setLessonErrorMessage] = useState<string | null>(null);
  const [isLessonInlineEditing, setIsLessonInlineEditing] = useState<boolean>(false);
  const [lessonEditText, setLessonEditText] = useState<string>("");
  const [isLessonEditingTitle, setIsLessonEditingTitle] = useState<boolean>(false);
  const [lessonEditingTitleValue, setLessonEditingTitleValue] = useState<string>("");
  
  const isDraggingRef = useRef(false);
  const initialLoadCompletedRef = useRef(false);
  const autoSyncTimeoutRef = useRef<NodeJS.Timeout | null>(null);
  const isFlashcardOpenRef = useRef(false);
  const suppressFlashcardAutoSyncRef = useRef(false);
  const suppressedFlashcardDataHashRef = useRef<string | null>(null);
  const [hasPendingFlashcardSync, setHasPendingFlashcardSync] = useState<boolean>(false);
  const analyzeRequestIdRef = useRef<number>(0);
  const lessonAnalyzeRequestIdRef = useRef<number>(0);
  const defaultLessonTokensRef = useRef<Token[]>([]);

  const isInsideLessonStudy = mainTab === 'lessons' && !!viewingLessonId;

  const isHomeReaderPinned = mainTab === 'home' && studyMode === 'reader';

  const isCurrentlyInListeningRoom =
    (mainTab === 'home' && studyMode === 'listening_room') ||
    (isInsideLessonStudy && lessonStudyMode === 'listening_room');

  const isCurrentlyInReaderLayout =
    (isHomeReaderPinned && !isInputExpanded && (tokens.length > 0 || isLoading)) ||
    (isInsideLessonStudy && lessonStudyMode === 'reader');

  const isEffectiveNavVisible =
    (isNavVisible || isHomeReaderPinned) && !isInsideLessonStudy && !isListeningRoomMaximized;

  const normalizeChineseForMatch = (s: string) => (s || "").replace(/[^\u4e00-\u9fa50-9]/g, "");
  const sanitizeSavedLessons = (lessonsList: SavedLesson[]): SavedLesson[] => {
    if (!Array.isArray(lessonsList)) return [];
    return lessonsList.map((l) => {
      if (l.tokens && l.tokens.length > 0 && l.text) {
        const textZh = normalizeChineseForMatch(l.text);
        const tokensZh = normalizeChineseForMatch(l.tokens.map((t) => t.text).join(""));
        if (textZh && tokensZh !== textZh) {
          const copy = { ...l };
          delete copy.tokens;
          return copy;
        }
      }
      return l;
    });
  };

  const [voices, setVoices] = useState<{ id: string, name: string, uri: string, gender: string }[]>([]);
  const [selectedVoice, setSelectedVoice] = useState<string>("");
  const [confirmAction, setConfirmAction] = useState<{title: string, message: string, onConfirm: () => void} | null>(null);

  useEffect(() => {
    window.scrollTo(0, 0);
  }, [mainTab]);

  // Initialize auth and load from cloud or local
  
  const handleSendToLearning = (text: string) => {
    // 1. Dọn dẹp Markdown để chỉ lấy văn bản thô tiếng Trung (nếu muốn)
    // Nhưng text ở đây thường là raw Markdown content. Text area có thể tự render hoặc xử lý text thô.
    let cleanText = text;
    // Dọn các ký tự markdown ** nếu có
    cleanText = cleanText.replace(/\*\*(.*?)\*\*/g, '$1').replace(/\*\*\*\*/g, '');
    
    setMainTab('home');
    setInputSourceTab('paste');
    setCustomText(cleanText);
    setIsChatWindowOpen(false);
  };

  const handleSaveLessonFromChat = (text: string, folderId: string | null = null, newFolderName?: string, lessonTitle?: string) => {
    let targetFolderId = folderId;
    
    if (newFolderName) {
      const newFolder = {
        id: `folder-${Date.now()}`,
        name: newFolderName,
        createdAt: Date.now()
      };
      const updatedFolders = [...folders, newFolder];
      setFolders(updatedFolders);
      localStorage.setItem("saved_chinese_folders", JSON.stringify(updatedFolders));
      targetFolderId = newFolder.id;
    }

    let cleanText = text;
    cleanText = cleanText.replace(/\*\*(.*?)\*\*/g, '$1').replace(/\*\*\*\*/g, '');

    const newSavedLesson: SavedLesson = {
      id: `lesson-${Date.now()}`,
      title: lessonTitle?.trim() || `Bài đọc ${new Date().toLocaleDateString('vi-VN')}`,
      text: cleanText,
      folderId: targetFolderId,
      savedAt: Date.now()
    };

    const updatedLessons = [newSavedLesson, ...savedLessons];
    setSavedLessons(updatedLessons);
    localStorage.setItem("saved_chinese_lessons", JSON.stringify(updatedLessons));
  };

  const readStorageJson = <T,>(key: string, fallback: T): T => {
    try {
      const raw = localStorage.getItem(key);
      return raw ? JSON.parse(raw) : fallback;
    } catch {
      return fallback;
    }
  };

  const TOMBSTONE_STORAGE_KEY = "thao_mochi_sync_tombstones";
  const PRE_SYNC_BACKUP_KEY = "thao_mochi_pre_sync_backup";
  const getBaseHashStorageKey = (uid: string) => `thao_mochi_sync_base_${uid}`;

  const clearPendingFlashcardManualSync = () => {
    suppressFlashcardAutoSyncRef.current = false;
    suppressedFlashcardDataHashRef.current = null;
    setHasPendingFlashcardSync(false);
  };

  const markPendingFlashcardManualSync = () => {
    suppressFlashcardAutoSyncRef.current = true;
    if (autoSyncTimeoutRef.current) {
      clearTimeout(autoSyncTimeoutRef.current);
      autoSyncTimeoutRef.current = null;
    }
    setHasPendingFlashcardSync(true);
  };

  const persistBaseHashes = (uid: string | undefined, dataHash: string, gravesHash: string) => {
    baseDataHashRef.current = dataHash;
    baseGravesHashRef.current = gravesHash;
    clearPendingFlashcardManualSync();
    if (!uid) return;
    try {
      localStorage.setItem(getBaseHashStorageKey(uid), JSON.stringify({ dataHash, gravesHash, savedAt: Date.now() }));
    } catch {}
  };

  const readStoredBaseHashes = (uid: string): { dataHash: string | null; gravesHash: string | null } => {
    try {
      const raw = localStorage.getItem(getBaseHashStorageKey(uid));
      if (!raw) return { dataHash: null, gravesHash: null };
      const parsed = JSON.parse(raw);
      return {
        dataHash: typeof parsed?.dataHash === "string" ? parsed.dataHash : null,
        gravesHash: typeof parsed?.gravesHash === "string" ? parsed.gravesHash : null,
      };
    } catch {
      return { dataHash: null, gravesHash: null };
    }
  };

  const savePreSyncAutoBackup = (snapshot: SyncDatasetPayload, reasonLabel: string) => {
    try {
      const payload = {
        savedAt: Date.now(),
        reason: reasonLabel,
        dataset: {
          ...snapshot,
          savedLessons: (snapshot.savedLessons || []).map((l) => {
            const copy = { ...l };
            delete copy.tokens;
            return copy;
          }),
        },
      };
      localStorage.setItem(PRE_SYNC_BACKUP_KEY, JSON.stringify(payload));
      setHasPreSyncSnapshot(true);
    } catch {
      // Skip silently if localStorage quota is tight
    }
  };

  const mapLegacyKeyToCategory = (storageKey: string): keyof SyncTombstones => {
    if (storageKey === "deleted_folder_ids") return "folders";
    if (storageKey === "deleted_lesson_ids") return "lessons";
    return "words";
  };

  const loadTombstonesFromStorage = (): SyncTombstones => {
    try {
      const raw = localStorage.getItem(TOMBSTONE_STORAGE_KEY);
      const parsed = raw ? JSON.parse(raw) : undefined;
      return normalizeSyncTombstones(parsed);
    } catch {
      return createEmptyTombstones();
    }
  };

  const appendTombstoneIds = (storageKey: string, idsToAdd: string[]) => {
    const cleanIds = idsToAdd.filter(Boolean);
    if (cleanIds.length === 0) return;
    const category = mapLegacyKeyToCategory(storageKey);
    const now = Date.now();
    setSyncTombstones((prev) => {
      const next: SyncTombstones = {
        words: { ...prev.words },
        folders: { ...prev.folders },
        lessons: { ...prev.lessons },
      };
      cleanIds.forEach((id) => {
        next[category][id] = now;
      });
      const pruned = normalizeSyncTombstones(next, undefined, now);
      try {
        localStorage.setItem(TOMBSTONE_STORAGE_KEY, JSON.stringify(pruned));
      } catch {}
      return pruned;
    });
  };

  const removeTombstoneIds = (storageKey: string, idsToRemove: string[]) => {
    const cleanSet = new Set(idsToRemove.filter(Boolean));
    if (cleanSet.size === 0) return;
    const category = mapLegacyKeyToCategory(storageKey);
    setSyncTombstones((prev) => {
      let changed = false;
      const nextCat = { ...prev[category] };
      cleanSet.forEach((id) => {
        if (nextCat[id]) {
          delete nextCat[id];
          changed = true;
        }
      });
      if (!changed) return prev;
      const next: SyncTombstones = {
        ...prev,
        [category]: nextCat,
      };
      try {
        localStorage.setItem(TOMBSTONE_STORAGE_KEY, JSON.stringify(next));
      } catch {}
      return next;
    });
  };

  latestSyncDataRef.current = {
    savedWords,
    folders,
    historicalMissingWords,
    customDict,
    savedLessons,
    tombstones: syncTombstones,
  };

  const buildCurrentLocalDataset = (overrideTombstones?: SyncTombstones): SyncDatasetPayload => ({
    savedWords: latestSyncDataRef.current.savedWords,
    folders: latestSyncDataRef.current.folders,
    historicalMissingWords: latestSyncDataRef.current.historicalMissingWords,
    customDict: latestSyncDataRef.current.customDict,
    savedLessons: latestSyncDataRef.current.savedLessons,
    tombstones: overrideTombstones || latestSyncDataRef.current.tombstones,
  });

  const applyDatasetToApp = (
    dataset: SyncDatasetPayload,
    nextTombstones: SyncTombstones,
    uid?: string
  ) => {
    const sanitizedLessons = sanitizeSavedLessons(dataset.savedLessons || []);
    const cleanPayload: SyncDatasetPayload = {
      savedWords: dataset.savedWords || [],
      folders: dataset.folders || [],
      historicalMissingWords: dataset.historicalMissingWords || [],
      customDict: dataset.customDict || {},
      savedLessons: sanitizedLessons,
      tombstones: nextTombstones,
    };

    isApplyingRemoteRef.current = true;
    const nextDataHash = computeSyncDataHash(cleanPayload, { excludeSampleWords: true });
    const nextGravesHash = computeTombstonesHash(nextTombstones);
    persistBaseHashes(uid, nextDataHash, nextGravesHash);

    setSavedWords(cleanPayload.savedWords);
    localStorage.setItem("saved_chinese_words", JSON.stringify(cleanPayload.savedWords));

    setFolders(cleanPayload.folders);
    localStorage.setItem("saved_chinese_folders", JSON.stringify(cleanPayload.folders));

    setHistoricalMissingWords(cleanPayload.historicalMissingWords);
    localStorage.setItem("historical_missing_words", JSON.stringify(cleanPayload.historicalMissingWords));

    setCustomDict(cleanPayload.customDict);
    localStorage.setItem("custom_chinese_dictionary", JSON.stringify(cleanPayload.customDict));

    setSavedLessons(sanitizedLessons);
    localStorage.setItem("saved_chinese_lessons", JSON.stringify(sanitizedLessons));

    setSyncTombstones(nextTombstones);
    try {
      localStorage.setItem(TOMBSTONE_STORAGE_KEY, JSON.stringify(nextTombstones));
    } catch {}

    latestSyncDataRef.current = cleanPayload;
    setSyncWordCount(cleanPayload.savedWords.length);
    setSyncLessonCount(sanitizedLessons.length);
    setSyncLessonProgress(sanitizedLessons.length);

    setTimeout(() => {
      isApplyingRemoteRef.current = false;
    }, 60);
  };

  const formatSyncDuration = (seconds: number): string => {
    if (seconds < 60) return `${seconds.toFixed(1)} giây`;
    const mins = Math.floor(seconds / 60);
    const secs = Math.round(seconds % 60);
    return `${mins} phút ${secs < 10 ? `0${secs}` : secs} giây`;
  };

  const startSyncTracking = (
    mode: 'pushing' | 'pulling',
    estimatedWords: number,
    estimatedLessons: number
  ) => {
    const now = Date.now();
    syncStartedAtRef.current = now;
    setSyncElapsedSec(0);
    setLastSyncDurationSec(null);
    setSyncProgress(0);
    setSyncWordCount(Math.max(0, estimatedWords));
    setSyncLessonProgress(0);
    setSyncLessonCount(Math.max(0, estimatedLessons));
    setSyncStatus(mode);
  };

  const completeSyncTracking = (finalStatus: 'success_push' | 'success_pull') => {
    const elapsed =
      syncStartedAtRef.current !== null
        ? Math.max(0.1, (Date.now() - syncStartedAtRef.current) / 1000)
        : Math.max(0.1, syncElapsedSec);
    syncStartedAtRef.current = null;
    setSyncElapsedSec(elapsed);
    setLastSyncDurationSec(elapsed);
    setSyncStatus(finalStatus);
  };

  const resetSyncTimer = () => {
    syncStartedAtRef.current = null;
  };

  useEffect(() => {
    if (syncStatus !== 'pushing' && syncStatus !== 'pulling') return;
    if (syncStartedAtRef.current === null) {
      syncStartedAtRef.current = Date.now();
      setSyncElapsedSec(0);
    }
    const updateElapsed = () => {
      if (syncStartedAtRef.current !== null) {
        setSyncElapsedSec(Math.max(0, (Date.now() - syncStartedAtRef.current) / 1000));
      }
    };
    updateElapsed();
    const timer = window.setInterval(updateElapsed, 150);
    return () => window.clearInterval(timer);
  }, [syncStatus]);

  const pauseAutoPushForConflict = (conflict: SyncConflictReport) => {
    if (autoSyncTimeoutRef.current) {
      clearTimeout(autoSyncTimeoutRef.current);
      autoSyncTimeoutRef.current = null;
    }
    if (autoSyncAbortControllerRef.current) {
      autoSyncAbortControllerRef.current.abort();
      autoSyncAbortControllerRef.current = null;
    }
    resetSyncTimer();
    isConflictPausedRef.current = true;
    setActiveConflict(conflict);
    setDeferredConflict(conflict);
    setSyncStatus('conflict');
  };

  const pushDatasetToCloud = async (
    uid: string,
    payload: SyncDatasetPayload,
    tombstones: SyncTombstones,
    signal?: AbortSignal,
    forceFullChunks: boolean = false
  ) => {
    const cleanDataHash = computeSyncDataHash(payload, { excludeSampleWords: true });
    const cleanGravesHash = computeTombstonesHash(tombstones);
    await syncDataToFirestore(
      {
        ...payload,
        tombstones,
      },
      signal,
      (progress, total) => {
        setSyncProgress(progress);
        setSyncWordCount(total);
      },
      (done, total) => {
        setSyncLessonProgress(done);
        setSyncLessonCount(total);
      },
      {
        clientId: syncClientIdRef.current,
        forceFullChunks,
        tombstones,
      }
    );
    persistBaseHashes(uid, cleanDataHash, cleanGravesHash);
  };

  const processIncomingCloudData = async (
    user: User,
    cloudData: Record<string, any>,
    source: 'initial' | 'realtime' | 'manual',
    signal?: AbortSignal
  ): Promise<'synced_pull' | 'synced_push' | 'unchanged' | 'conflict'> => {
    const localFromDiskOrRef: SyncDatasetPayload =
      source === 'initial'
        ? {
            savedWords: readStorageJson<SavedWord[]>("saved_chinese_words", []),
            folders: readStorageJson<Folder[]>("saved_chinese_folders", []),
            historicalMissingWords: readStorageJson<Token[]>("historical_missing_words", []),
            customDict: readStorageJson<Record<string, Partial<Token>>>("custom_chinese_dictionary", {}),
            savedLessons: readStorageJson<SavedLesson[]>("saved_chinese_lessons", []),
            tombstones: loadTombstonesFromStorage(),
          }
        : buildCurrentLocalDataset();

    const cloudGraves = normalizeSyncTombstones(cloudData.tombstones || cloudData.syncMeta?.graves);
    const rawCloudPayload: SyncDatasetPayload = {
      savedWords: Array.isArray(cloudData.savedWords) ? cloudData.savedWords : [],
      folders: [...(cloudData.folders || []), ...(cloudData.lessonFolders || [])],
      historicalMissingWords: cloudData.historicalMissingWords || [],
      customDict: cloudData.customDict || {},
      savedLessons: Array.isArray(cloudData.savedLessons) ? cloudData.savedLessons : [],
      tombstones: cloudGraves,
    };

    const storedBase =
      source === 'initial'
        ? readStoredBaseHashes(user.uid).dataHash
        : baseDataHashRef.current;

    const conflict = detectSyncConflict({
      local: localFromDiskOrRef,
      cloud: rawCloudPayload,
      baseDataHash: storedBase,
      source,
    });

    if (conflict) {
      pauseAutoPushForConflict(conflict);
      return 'conflict';
    }

    const combinedGraves = mergeTombstones(localFromDiskOrRef.tombstones, rawCloudPayload.tombstones);
    const cloudHasContent =
      rawCloudPayload.savedWords.length > 0 ||
      rawCloudPayload.folders.length > 0 ||
      rawCloudPayload.savedLessons.length > 0 ||
      rawCloudPayload.historicalMissingWords.length > 0 ||
      Object.keys(rawCloudPayload.customDict || {}).length > 0;

    const strippedLocal: SyncDatasetPayload = {
      ...localFromDiskOrRef,
      savedWords: cloudHasContent
        ? localFromDiskOrRef.savedWords.filter((w) => !isUntouchedSampleWord(w))
        : localFromDiskOrRef.savedWords,
    };

    const { dataset: effLocal } = applyTombstonesToDataset(strippedLocal, combinedGraves);
    const { dataset: effCloud } = applyTombstonesToDataset(rawCloudPayload, combinedGraves);

    const localHash = computeSyncDataHash(effLocal, { excludeSampleWords: true });
    const cloudHash = computeSyncDataHash(effCloud, { excludeSampleWords: true });
    const gravesHash = computeTombstonesHash(combinedGraves);
    const cloudRawHash = computeSyncDataHash(rawCloudPayload, { excludeSampleWords: true });
    const cloudRawGravesHash = computeTombstonesHash(rawCloudPayload.tombstones);

    const localIsEmpty =
      effLocal.savedWords.length === 0 &&
      effLocal.folders.length === 0 &&
      effLocal.savedLessons.length === 0 &&
      effLocal.historicalMissingWords.length === 0 &&
      Object.keys(effLocal.customDict).length === 0;
    const cloudIsEmpty = !cloudHasContent;

    // Case 1: Cloud empty -> upload local
    if (cloudIsEmpty) {
      await pushDatasetToCloud(user.uid, effLocal, combinedGraves, signal);
      applyDatasetToApp(effLocal, combinedGraves, user.uid);
      return 'synced_push';
    }

    // Case 2: Cloud unchanged while local modified -> fast-forward push local to Cloud
    if (
      storedBase &&
      cloudHash === storedBase &&
      localHash !== storedBase &&
      (source !== 'realtime' || !suppressedFlashcardDataHashRef.current)
    ) {
      await pushDatasetToCloud(user.uid, effLocal, combinedGraves, signal);
      applyDatasetToApp(effLocal, combinedGraves, user.uid);
      return 'synced_push';
    }

    // Case 3: Identical data and no unpushed tombstones
    if (
      localHash === cloudHash &&
      source !== 'initial' &&
      baseDataHashRef.current === cloudHash &&
      baseGravesHashRef.current === gravesHash &&
      gravesHash === cloudRawGravesHash
    ) {
      return 'unchanged';
    }

    // Case 4: Fast-forward pull Cloud (or clean initial apply when local empty/base)
    const { folders: cleanFolders, idRemap: folderIdRemap } = mergeFoldersWithRemap(
      [],
      effCloud.folders,
      Object.keys(combinedGraves.folders)
    );
    const cleanWords = migrateKnownWordsToSuspended(
      remapSavedWordsFolders(effCloud.savedWords, folderIdRemap, Object.keys(combinedGraves.folders))
    ).words;
    const cleanLessons = remapLessonsFolders(effCloud.savedLessons, folderIdRemap, Object.keys(combinedGraves.folders));

    const nextDataset: SyncDatasetPayload = {
      savedWords: cleanWords,
      folders: cleanFolders,
      historicalMissingWords: effCloud.historicalMissingWords,
      customDict: effCloud.customDict,
      savedLessons: cleanLessons,
      tombstones: combinedGraves,
    };

    const currentLocalHash = computeSyncDataHash(localFromDiskOrRef, { excludeSampleWords: true });
    const currentGravesHash = computeTombstonesHash(localFromDiskOrRef.tombstones);
    const nextHash = computeSyncDataHash(nextDataset, { excludeSampleWords: true });
    const nextGravesHash = computeTombstonesHash(combinedGraves);

    if (source === 'initial' || currentLocalHash !== nextHash || currentGravesHash !== nextGravesHash || !localIsEmpty) {
      applyDatasetToApp(nextDataset, combinedGraves, user.uid);
    } else {
      persistBaseHashes(user.uid, nextHash, nextGravesHash);
    }

    // Propagate cleaned tombstones or unified folders back to Cloud if Cloud lacked local graves or duplicate cleanup
    if (nextHash !== cloudRawHash || nextGravesHash !== cloudRawGravesHash) {
      await pushDatasetToCloud(user.uid, nextDataset, combinedGraves, signal);
      return 'synced_push';
    }

    return currentLocalHash !== nextHash ? 'synced_pull' : 'unchanged';
  };

  const getFolderDescendantsSafe = (rootId: string): string[] => {
    const visited = new Set<string>();
    const queue = [rootId];
    const descendants: string[] = [];
    while (queue.length > 0) {
      const curr = queue.shift()!;
      if (visited.has(curr)) continue;
      visited.add(curr);
      const children = folders.filter(f => f.parentId === curr).map(f => f.id);
      for (const childId of children) {
        if (!visited.has(childId)) {
          descendants.push(childId);
          queue.push(childId);
        }
      }
    }
    return descendants;
  };

  const applyDexieStateToReact = (
    vocabs: SavedWord[],
    nextFolders: Folder[]
  ) => {
    isApplyingRemoteRef.current = true;
    prevDexieWordsRef.current = vocabs;
    prevDexieFoldersRef.current = nextFolders;
    setSavedWords(vocabs);
    setFolders(nextFolders);
    setSyncWordCount(vocabs.length);
    setTimeout(() => {
      isApplyingRemoteRef.current = false;
    }, 60);
  };

  const buildSyncExtras = (): SyncAppExtras => {
    const data = latestSyncDataRef.current;
    return {
      savedLessons: data.savedLessons,
      customDict: data.customDict,
      historicalMissingWords: data.historicalMissingWords,
      tombstones: data.tombstones || createEmptyTombstones(),
    };
  };

  // Writes the lessons/dictionary/tombstones returned by a sync back into React state + localStorage.
  // `snapshot` is what was handed to the sync; anything edited while it was running is merged, not overwritten.
  const applySyncExtrasToApp = (
    extras: SyncAppExtras,
    snapshot: SyncAppExtras,
    options?: { replaceTombstones?: boolean }
  ) => {
    const current = buildSyncExtras();
    const editedDuringSync =
      computeSyncExtrasSignature(current) !== computeSyncExtrasSignature(snapshot);
    const currentLessonsById = new Map(current.savedLessons.map((l) => [l.id, l]));

    const nextTombstones = options?.replaceTombstones
      ? extras.tombstones
      : mergeTombstones(current.tombstones, extras.tombstones);
    let nextLessons: SavedLesson[];
    let nextDict = extras.customDict;
    let nextMissing = extras.historicalMissingWords;

    if (editedDuringSync) {
      nextLessons = (mergeLessons(current.savedLessons, extras.savedLessons, []) as SavedLesson[]).filter((l) => {
        const delTs = nextTombstones.lessons[l.id] || 0;
        return !(delTs > 0 && delTs >= getLessonActivityTimestamp(l));
      });
      nextDict = mergeCustomDict(extras.customDict, current.customDict);
      nextMissing = mergeMissingWords(current.historicalMissingWords, extras.historicalMissingWords);
    } else {
      nextLessons = extras.savedLessons.map((l) => {
        const local = currentLessonsById.get(l.id);
        return !l.tokens?.length && local?.tokens?.length && local.text === l.text
          ? { ...l, tokens: local.tokens }
          : l;
      });
    }
    nextLessons = sanitizeSavedLessons(nextLessons);

    const nextExtras: SyncAppExtras = {
      savedLessons: nextLessons,
      customDict: nextDict,
      historicalMissingWords: nextMissing,
      tombstones: nextTombstones,
    };
    const extrasChanged =
      computeSyncExtrasSignature(nextExtras) !== computeSyncExtrasSignature(current);
    const gravesChanged =
      computeTombstonesHash(nextTombstones) !== computeTombstonesHash(current.tombstones);

    lastSyncedExtrasSigRef.current = computeSyncExtrasSignature(extras);
    if (!extrasChanged && !gravesChanged) return;

    isApplyingRemoteRef.current = true;
    latestSyncDataRef.current = { ...latestSyncDataRef.current, ...nextExtras };
    if (extrasChanged) {
      setSavedLessons(nextLessons);
      setCustomDict(nextDict);
      setHistoricalMissingWords(nextMissing);
      try {
        localStorage.setItem("saved_chinese_lessons", JSON.stringify(nextLessons));
        localStorage.setItem("custom_chinese_dictionary", JSON.stringify(nextDict));
        localStorage.setItem("historical_missing_words", JSON.stringify(nextMissing));
      } catch (err) {
        console.warn("Không thể lưu bài học vào localStorage:", err);
      }
    }
    if (gravesChanged) {
      setSyncTombstones(nextTombstones);
      try {
        localStorage.setItem(TOMBSTONE_STORAGE_KEY, JSON.stringify(nextTombstones));
      } catch {}
    }
    setTimeout(() => {
      isApplyingRemoteRef.current = false;
    }, 60);
  };

  const refreshPendingSyncCount = async () => {
    try {
      const pending = await getPendingChangesCount();
      setPendingSyncCount(pending.total);
    } catch {}
  };

  const runDeltaSync = async (uid: string, options?: { silent?: boolean }) => {
    if (!uid) return;
    if (dexieSyncInFlightRef.current) {
      syncRequestedWhileBusyRef.current = true;
      return;
    }
    if (typeof navigator !== "undefined" && navigator.onLine === false) {
      if (!options?.silent) {
        setSyncError("Thiết bị đang mất mạng (offline). Thay đổi vẫn được lưu an toàn trong IndexedDB.");
      }
      return;
    }

    dexieSyncInFlightRef.current = true;
    syncRequestedWhileBusyRef.current = false;
    let syncSucceeded = false;
    setSyncError(null);
    if (!options?.silent) setSyncNotice(null);

    startSyncTracking("pulling", savedWords.length || 50, savedLessons.length);
    setDexieProgress({
      phase: "pulling",
      message: "Đang kiểm tra thay đổi từ Cloud...",
      processed: 0,
      total: 0,
    });

    try {
      const extrasSnapshot = buildSyncExtras();
      const result = await syncDelta(uid, {
        localExtras: extrasSnapshot,
        hasPendingExtras:
          lastSyncedExtrasSigRef.current !== null &&
          lastSyncedExtrasSigRef.current !== computeSyncExtrasSignature(extrasSnapshot),
        onProgress: (prog) => {
          setDexieProgress(prog);
          if (prog.phase === "pushing") setSyncStatus("pushing");
          else if (prog.phase === "pulling" || prog.phase === "merging") setSyncStatus("pulling");
          if (prog.total > 0) {
            setSyncWordCount(prog.total);
            setSyncProgress(prog.processed);
          }
        },
      });

      const active = await loadActiveOfflineData();
      const cleanWords: SavedWord[] = active.vocabularies.map(
        ({ syncStatus: _s, isDeleted: _d, ...rest }) => rest as SavedWord
      );
      const cleanFolders: Folder[] = active.folders.map(
        ({ syncStatus: _s, isDeleted: _d, ...rest }) => rest as Folder
      );
      applyDexieStateToReact(cleanWords, cleanFolders);
      if (result.extras) applySyncExtrasToApp(result.extras, extrasSnapshot);
      syncSucceeded = true;
      await refreshPendingSyncCount();
      setDexieLastSyncedAt(result.lastSyncedAt);
      setLastSyncTime(new Date(result.lastSyncedAt));
      clearPendingFlashcardManualSync();

      const pulledLessons = result.pulledLessons || 0;
      const totalMoved =
        result.pushedVocabs +
        result.pushedFolders +
        result.pulledVocabs +
        result.pulledFolders +
        pulledLessons;

      if (!options?.silent || totalMoved > 0) {
        setSyncNotice(
          totalMoved > 0
            ? `Đồng bộ xong: đẩy ${result.pushedVocabs + result.pushedFolders} mục, tải ${result.pulledVocabs + result.pulledFolders} mục, ${pulledLessons} bài học mới từ Cloud.`
            : "Mọi dữ liệu trên máy đã đồng bộ mới nhất với Cloud."
        );
      }

      completeSyncTracking(
        result.pushedVocabs + result.pushedFolders + (result.pushedLessons || 0) > 0 ? "success_push" : "success_pull"
      );
      setTimeout(() => {
        setSyncStatus((prev) =>
          prev === "success_pull" || prev === "success_push" ? "idle" : prev
        );
        setDexieProgress(null);
        setSyncNotice(null);
      }, 3500);
    } catch (error: any) {
      resetSyncTimer();
      setSyncStatus("idle");
      setDexieProgress(null);
      const msg =
        error?.message === "QuotaExceeded" || error?.code === "resource-exhausted"
          ? "Đã đạt giới hạn Firestore miễn phí trong ngày. Thay đổi vẫn được lưu offline trong IndexedDB."
          : `Đồng bộ thất bại: ${error?.message || "Lỗi mạng hoặc quyền truy cập."}`;
      if (!options?.silent) {
        setSyncError(msg);
      } else {
        console.warn("Silent background sync skipped/failed:", error?.message || error);
      }
    } finally {
      dexieSyncInFlightRef.current = false;
      // Re-run once if edits arrived while this sync was in flight
      const hasUnsyncedExtras =
        lastSyncedExtrasSigRef.current !== null &&
        lastSyncedExtrasSigRef.current !== computeSyncExtrasSignature(buildSyncExtras());
      if (syncSucceeded && (syncRequestedWhileBusyRef.current || hasUnsyncedExtras)) {
        syncRequestedWhileBusyRef.current = false;
        setTimeout(() => {
          if (currentUserRef.current?.uid === uid) void runDeltaSync(uid, { silent: true });
        }, 1500);
      }
    }
  };

  // Debounced background sync whenever lessons / dictionary / lesson deletions change locally
  useEffect(() => {
    const uid = currentUser?.uid;
    if (!uid || !dexieReadyRef.current || lastSyncedExtrasSigRef.current === null) return;
    if (isApplyingRemoteRef.current) return;
    const sig = computeSyncExtrasSignature({
      savedLessons,
      customDict,
      historicalMissingWords,
      tombstones: syncTombstones,
    });
    if (sig === lastSyncedExtrasSigRef.current) return;
    const timer = setTimeout(() => {
      void runDeltaSync(uid, { silent: true });
    }, 3000);
    return () => clearTimeout(timer);
  }, [savedLessons, customDict, historicalMissingWords, syncTombstones, currentUser]);

  // Pull changes made on other devices when the app returns to the foreground
  useEffect(() => {
    const handleVisibility = () => {
      if (document.visibilityState !== "visible") return;
      const user = currentUserRef.current;
      if (!user || !dexieReadyRef.current) return;
      const now = Date.now();
      if (now - lastForegroundSyncAtRef.current < 90_000) return;
      lastForegroundSyncAtRef.current = now;
      void runDeltaSync(user.uid, { silent: true });
    };
    document.addEventListener("visibilitychange", handleVisibility);
    return () => document.removeEventListener("visibilitychange", handleVisibility);
  }, []);

  useEffect(() => {
    const handleOnline = () => {
      setIsOnline(true);
      setSyncError(null);
      if (currentUserRef.current && dexieReadyRef.current) {
        void runDeltaSync(currentUserRef.current.uid, { silent: true });
      }
    };
    const handleOffline = () => {
      setIsOnline(false);
    };
    window.addEventListener("online", handleOnline);
    window.addEventListener("offline", handleOffline);
    return () => {
      window.removeEventListener("online", handleOnline);
      window.removeEventListener("offline", handleOffline);
    };
  }, []);

  useEffect(() => {
    void processRedirectSignIn().catch((error) => {
      const code = error?.code || '';
      if (code !== 'auth/popup-closed-by-user') {
        setAuthError(`Đăng nhập chuyển hướng thất bại${code ? ` (${code})` : ''}: ${error?.message || 'Vui lòng thử lại.'}`);
      }
    });

    const unsubscribe = initAuth(
      async (user) => {
        currentUserRef.current = user;
        setCurrentUser(user);
        setAuthError(null);
        setSyncError(null);
        setSyncNotice(null);
        setRealtimeConnected(true);
        isConflictPausedRef.current = false;
        setActiveConflict(null);
        setDeferredConflict(null);

        try {
          const lastTs = await getLastSyncedAt(user.uid);
          if (lastTs > 0) {
            setDexieLastSyncedAt(lastTs);
            setLastSyncTime(new Date(lastTs));
          }
        } catch {}

        initialLoadCompletedRef.current = true;
        if (dexieReadyRef.current && (typeof navigator === "undefined" || navigator.onLine)) {
          void runDeltaSync(user.uid, { silent: true });
        }
      },
      () => {
        currentUserRef.current = null;
        setRealtimeConnected(false);
        setCurrentUser(null);
        setDexieLastSyncedAt(null);
        setDexieProgress(null);
        setActiveConflict(null);
        setDeferredConflict(null);
        isConflictPausedRef.current = false;
        initialLoadCompletedRef.current = true;
      }
    );
    return () => {
      unsubscribe();
    };
  }, []);

  // Offline-first IndexedDB persistence: writes every add/edit/delete/suspend/move locally
  // without making continuous Firestore writes on every interaction.
  const dexieWriteQueueRef = useRef<Promise<void>>(Promise.resolve());
  useEffect(() => {
    if (!dexieReadyRef.current) return;
    if (isApplyingRemoteRef.current) {
      prevDexieWordsRef.current = savedWords;
      prevDexieFoldersRef.current = folders;
      return;
    }

    const prevWords = prevDexieWordsRef.current;
    const prevFolders = prevDexieFoldersRef.current;
    prevDexieWordsRef.current = savedWords;
    prevDexieFoldersRef.current = folders;

    dexieWriteQueueRef.current = dexieWriteQueueRef.current
      .then(async () => {
        await syncStateDiffToDexie(prevWords, savedWords, prevFolders, folders);
        await refreshPendingSyncCount();
      })
      .catch((err) => {
        console.warn("IndexedDB write error:", err);
      });
  }, [savedWords, folders]);

  // Initialize and load saved words (LocalStorage preview + Dexie Offline Store hydration)
  useEffect(() => {
    const saved = localStorage.getItem("saved_chinese_words");
    const hasInitializedSamples = localStorage.getItem("has_initialized_samples");
    let initialPreviewWords: SavedWord[] = [];

    if (saved) {
      try {
        initialPreviewWords = JSON.parse(saved);
        setSavedWords(initialPreviewWords);
      } catch (e) {
        console.error("Lỗi đọc dữ liệu từ vựng đã lưu:", e);
      }
    }

    const sampleWords: SavedWord[] = !saved && !hasInitializedSamples ? [
        {
          id: 'sample-1',
          text: "学习",
          pinyin: "xuéxí",
          translation: "Học tập",
          partOfSpeech: "Động từ",
          hskLevel: "HSK 1",
          savedAt: Date.now() - 0,
          isKnown: false,
          intervalZhVi: 0,
          repetitionCountZhVi: 0,
          easinessFactorZhVi: 2.5,
          nextReviewDateZhVi: 0
        },
        {
          id: 'sample-2',
          text: "词汇",
          pinyin: "cíhuì",
          translation: "Từ vựng",
          partOfSpeech: "Danh từ",
          hskLevel: "HSK 4",
          savedAt: Date.now() - 1000000,
          isKnown: false,
          intervalZhVi: 0,
          repetitionCountZhVi: 0,
          easinessFactorZhVi: 2.5,
          nextReviewDateZhVi: 0
        },
        {
          id: 'sample-3',
          text: "朋友",
          pinyin: "péngyou",
          translation: "Bạn bè",
          partOfSpeech: "Danh từ",
          hskLevel: "HSK 1",
          savedAt: Date.now() - 2000000,
          isKnown: false,
          intervalZhVi: 0,
          repetitionCountZhVi: 0,
          easinessFactorZhVi: 2.5,
          nextReviewDateZhVi: 0
        },
        {
          id: 'sample-4',
          text: "喜欢",
          pinyin: "xǐhuan",
          translation: "Thích",
          partOfSpeech: "Động từ",
          hskLevel: "HSK 1",
          savedAt: Date.now() - 3000000,
          isKnown: false,
          intervalZhVi: 0,
          repetitionCountZhVi: 0,
          easinessFactorZhVi: 2.5,
          nextReviewDateZhVi: 0
        },
        {
          id: 'sample-5',
          text: "工作",
          pinyin: "gōngzuò",
          translation: "Công việc",
          partOfSpeech: "Danh từ, Động từ",
          hskLevel: "HSK 2",
          savedAt: Date.now() - 4000000,
          isKnown: false,
          intervalZhVi: 0,
          repetitionCountZhVi: 0,
          easinessFactorZhVi: 2.5,
          nextReviewDateZhVi: 0
        },
        {
          id: 'sample-6',
          text: "时间",
          pinyin: "shíjiān",
          translation: "Thời gian",
          partOfSpeech: "Danh từ",
          hskLevel: "HSK 2",
          savedAt: Date.now() - 5000000,
          isKnown: false,
          intervalZhVi: 0,
          repetitionCountZhVi: 0,
          easinessFactorZhVi: 2.5,
          nextReviewDateZhVi: 0
        },
        {
          id: 'sample-7',
          text: "知道",
          pinyin: "zhīdào",
          translation: "Biết",
          partOfSpeech: "Động từ",
          hskLevel: "HSK 2",
          savedAt: Date.now() - 6000000,
          isKnown: false,
          intervalZhVi: 0,
          repetitionCountZhVi: 0,
          easinessFactorZhVi: 2.5,
          nextReviewDateZhVi: 0
        },
        {
          id: 'sample-8',
          text: "现在",
          pinyin: "xiànzài",
          translation: "Bây giờ",
          partOfSpeech: "Danh từ",
          hskLevel: "HSK 1",
          savedAt: Date.now() - 7000000,
          isKnown: false,
          intervalZhVi: 0,
          repetitionCountZhVi: 0,
          easinessFactorZhVi: 2.5,
          nextReviewDateZhVi: 0
        },
        {
          id: 'sample-9',
          text: "问题",
          pinyin: "wèntí",
          translation: "Vấn đề",
          partOfSpeech: "Danh từ",
          hskLevel: "HSK 2",
          savedAt: Date.now() - 8000000,
          isKnown: false,
          intervalZhVi: 0,
          repetitionCountZhVi: 0,
          easinessFactorZhVi: 2.5,
          nextReviewDateZhVi: 0
        },
        {
          id: 'sample-10',
          text: "觉得",
          pinyin: "juéde",
          translation: "Cảm thấy",
          partOfSpeech: "Động từ",
          hskLevel: "HSK 2",
          savedAt: Date.now() - 9000000,
          isKnown: false,
          intervalZhVi: 0,
          repetitionCountZhVi: 0,
          easinessFactorZhVi: 2.5,
          nextReviewDateZhVi: 0
        },
        {
          id: 'sample-11',
          text: "意思",
          pinyin: "yìsi",
          translation: "Ý nghĩa",
          partOfSpeech: "Danh từ",
          hskLevel: "HSK 2",
          savedAt: Date.now() - 10000000,
          isKnown: false,
          intervalZhVi: 0,
          repetitionCountZhVi: 0,
          easinessFactorZhVi: 2.5,
          nextReviewDateZhVi: 0
        },
        {
          id: 'sample-12',
          text: "准备",
          pinyin: "zhǔnbèi",
          translation: "Chuẩn bị",
          partOfSpeech: "Động từ",
          hskLevel: "HSK 2",
          savedAt: Date.now() - 11000000,
          isKnown: false,
          intervalZhVi: 0,
          repetitionCountZhVi: 0,
          easinessFactorZhVi: 2.5,
          nextReviewDateZhVi: 0
        },
        {
          id: 'sample-13',
          text: "希望",
          pinyin: "xīwàng",
          translation: "Hy vọng",
          partOfSpeech: "Động từ",
          hskLevel: "HSK 2",
          savedAt: Date.now() - 12000000,
          isKnown: false,
          intervalZhVi: 0,
          repetitionCountZhVi: 0,
          easinessFactorZhVi: 2.5,
          nextReviewDateZhVi: 0
        },
        {
          id: 'sample-14',
          text: "开始",
          pinyin: "kāishǐ",
          translation: "Bắt đầu",
          partOfSpeech: "Động từ",
          hskLevel: "HSK 2",
          savedAt: Date.now() - 13000000,
          isKnown: false,
          intervalZhVi: 0,
          repetitionCountZhVi: 0,
          easinessFactorZhVi: 2.5,
          nextReviewDateZhVi: 0
        },
        {
          id: 'sample-15',
          text: "帮助",
          pinyin: "bāngzhù",
          translation: "Giúp đỡ",
          partOfSpeech: "Động từ",
          hskLevel: "HSK 2",
          savedAt: Date.now() - 14000000,
          isKnown: false,
          intervalZhVi: 0,
          repetitionCountZhVi: 0,
          easinessFactorZhVi: 2.5,
          nextReviewDateZhVi: 0
        },
        {
          id: 'sample-16',
          text: "生活",
          pinyin: "shēnghuó",
          translation: "Cuộc sống",
          partOfSpeech: "Danh từ",
          hskLevel: "HSK 3",
          savedAt: Date.now() - 15000000,
          isKnown: false,
          intervalZhVi: 0,
          repetitionCountZhVi: 0,
          easinessFactorZhVi: 2.5,
          nextReviewDateZhVi: 0
        }
      ] : [];

    const savedFolders = localStorage.getItem("saved_chinese_folders");
    if (savedFolders) {
      try {
        setFolders(JSON.parse(savedFolders));
      } catch (e) {
        console.error("Lỗi đọc dữ liệu thư mục:", e);
      }
    }

    void initializeOfflineStore(sampleWords)
      .then(async ({ vocabularies, folders: offlineFolders }) => {
        const cleanWords: SavedWord[] = vocabularies.map(
          ({ syncStatus: _s, isDeleted: _d, ...rest }) => rest as SavedWord
        );
        const cleanFolders: Folder[] = offlineFolders.map(
          ({ syncStatus: _s, isDeleted: _d, ...rest }) => rest as Folder
        );
        applyDexieStateToReact(cleanWords, cleanFolders);
        dexieReadyRef.current = true;
        await refreshPendingSyncCount();
        if (currentUserRef.current && (typeof navigator === "undefined" || navigator.onLine)) {
          void runDeltaSync(currentUserRef.current.uid, { silent: true });
        }
      })
      .catch((err) => {
        console.error("Dexie initialization fallback:", err);
        if (sampleWords.length > 0 && !saved) {
          setSavedWords(sampleWords);
          localStorage.setItem("saved_chinese_words", JSON.stringify(sampleWords));
        }
        dexieReadyRef.current = true;
      });

    const savedMissing = localStorage.getItem("historical_missing_words");
    if (savedMissing) {
      try {
        const parsed = JSON.parse(savedMissing) as Token[];
        const filtered = parsed.filter(t => /[\u4e00-\u9fa5]/.test(t.text));
        setHistoricalMissingWords(filtered);
        if (filtered.length !== parsed.length) {
          localStorage.setItem("historical_missing_words", JSON.stringify(filtered));
        }
      } catch (e) {
        console.error("Lỗi đọc dữ liệu từ vựng chưa nội dung:", e);
      }
    }

    const savedDict = localStorage.getItem("custom_chinese_dictionary");
    if (savedDict) {
      try {
        setCustomDict(JSON.parse(savedDict));
      } catch (e) {
        console.error("Lỗi đọc dữ liệu từ điển tùy chỉnh:", e);
      }
    }
    
    const savedLessonsStr = localStorage.getItem("saved_chinese_lessons");
    if (savedLessonsStr) {
      try {
        const parsedLessons = JSON.parse(savedLessonsStr);
        const sanitized = sanitizeSavedLessons(parsedLessons);
        setSavedLessons(sanitized);
        if (JSON.stringify(sanitized) !== savedLessonsStr) {
          localStorage.setItem("saved_chinese_lessons", JSON.stringify(sanitized));
        }
      } catch (e) {
        console.error("Lỗi đọc dữ liệu bài học đã lưu:", e);
      }
    }

    const lessonFoldersStr = localStorage.getItem("saved_lesson_folders");
    if (lessonFoldersStr) {
      try {
        const lf = JSON.parse(lessonFoldersStr);
        if (lf.length > 0) {
          setFolders(prev => {
            const newFolders = [...prev, ...lf];
            localStorage.setItem("saved_chinese_folders", JSON.stringify(newFolders));
            return newFolders;
          });
          localStorage.removeItem("saved_lesson_folders");
        }
      } catch (e) {
        console.error("Lỗi đọc dữ liệu thư mục bài học:", e);
      }
    }
    
    // Automatically segment the first sample lesson on load
    handleAnalyzeText(SAMPLE_LESSONS[0].text);
  }, []);

  // Load voices for text-to-speech (chỉ 2 giọng chuẩn: Xiaoxiao & Yunxi)
  useEffect(() => {
    const loadVoices = () => {
      const zhVoices = getCuratedChineseVoices();
      setVoices(zhVoices);
      
      setSelectedVoice((currentSelected) => {
        if (currentSelected?.toLowerCase().includes('yunxi')) {
          setGlobalVoiceURI('zh-CN-YunxiNeural');
          return 'zh-CN-YunxiNeural';
        }
        setGlobalVoiceURI('zh-CN-XiaoxiaoNeural');
        return 'zh-CN-XiaoxiaoNeural';
      });
    };

    loadVoices();
    
    if (typeof window !== "undefined" && window.speechSynthesis) {
      window.speechSynthesis.addEventListener('voiceschanged', loadVoices);
      return () => window.speechSynthesis.removeEventListener('voiceschanged', loadVoices);
    }
  }, []);

  // Chuyển đổi 1 lần: tạm hoãn toàn bộ từ "Đã biết" (bao gồm cả khi còn sót từ Cloud/backup cũ) và chuyển qua mục "Chưa biết"
  useEffect(() => {
    const MIGRATION_KEY = "migrated_known_to_suspended_unknown_v2";
    const hasRealWords = savedWords.some((w) => !isUntouchedSampleWord(w));
    if (!hasRealWords) return;

    try {
      if (localStorage.getItem(MIGRATION_KEY)) return;
      const now = Date.now();
      localStorage.setItem(MIGRATION_KEY, String(now));
      const { words: migratedWords, changedCount } = migrateKnownWordsToSuspended(savedWords, now);
      if (changedCount === 0) return;

      localStorage.setItem("saved_chinese_words", JSON.stringify(migratedWords));
      setSavedWords(migratedWords);
    } catch (err) {
      console.error("Không thể chuyển đổi từ đã biết sang tạm hoãn / chưa biết:", err);
    }
  }, [savedWords]);

  useEffect(() => {
    if (selectedVoice) {
      setGlobalVoiceURI(selectedVoice);
    }
  }, [selectedVoice]);

  // Reset scroll offset when entering fixed-viewport reader/listening layout (prevents iOS/mobile blank fixed layer)
  useEffect(() => {
    if (isCurrentlyInReaderLayout || isCurrentlyInListeningRoom) {
      window.scrollTo(0, 0);
    }
  }, [isCurrentlyInReaderLayout, isCurrentlyInListeningRoom, viewingLessonId]);

  // Quản lý hiển thị thanh điều hướng dưới (Bottom Nav):
  // 1. Cố định luôn hiển thị ở tab Học tập (Phân tích & Đọc); ẩn khi vào phòng luyện nghe, bài học hoặc tab từ vựng/bài học
  useEffect(() => {
    if (isHomeReaderPinned) {
      setIsNavVisible(true);
    } else if (isCurrentlyInListeningRoom || isInsideLessonStudy || mainTab === 'vocabulary' || mainTab === 'lessons') {
      setIsNavVisible(false);
    }
  }, [isHomeReaderPinned, isCurrentlyInListeningRoom, isInsideLessonStudy, mainTab]);

  // 2. Xử lý ấn chuột bất kỳ đâu => Ẩn thanh tab; chỉ khi cuộn lên mới hiện ra (ở tab Học tập Đọc: luôn cố định; ở tab Từ vựng & Bài học: chỉ hiện khi ấn vào vùng trigger đáy)
  useEffect(() => {
    if (isHomeReaderPinned) {
      return;
    }

    let touchStartY = 0;
    const isAutoRevealDisabled =
      isCurrentlyInListeningRoom || isInsideLessonStudy || mainTab === 'vocabulary' || mainTab === 'lessons';

    const handleGlobalPointerDown = (e: PointerEvent) => {
      const target = e.target as HTMLElement | null;
      // Nếu ấn vào thanh tab, vùng trigger đáy hoặc thanh phát âm thì giữ nguyên vị trí không làm giật cụm điều khiển
      if (bottomNavRef.current && target && bottomNavRef.current.contains(target)) {
        return;
      }
      if (target && target.closest && (target.closest('[data-bottom-nav-trigger]') || target.closest('[data-audio-player-bar]'))) {
        return;
      }
      setIsNavVisible(false);
    };

    window.addEventListener('pointerdown', handleGlobalPointerDown, { capture: true });

    if (isAutoRevealDisabled) {
      return () => {
        window.removeEventListener('pointerdown', handleGlobalPointerDown, { capture: true });
      };
    }

    const handleWheel = (e: WheelEvent) => {
      // Bỏ qua nếu đang giữ Ctrl/Cmd (đang zoom sóng âm) hoặc Shift (cuộn ngang)
      if (e.ctrlKey || e.metaKey || e.shiftKey) return;
      // Bỏ qua nếu đang cuộn ngang rõ rệt
      if (Math.abs(e.deltaX) > Math.abs(e.deltaY) && Math.abs(e.deltaX) > 4) return;

      if (e.deltaY < -8) {
        // Lăn chuột lên => Hiện thanh tab dưới
        setIsNavVisible(true);
      } else if (e.deltaY > 8) {
        // Lăn chuột xuống => Ẩn thanh tab dưới
        setIsNavVisible(false);
      }
    };

    const handleScroll = () => {
      const currentScrollY = window.scrollY;
      if (currentScrollY > lastScrollYRef.current && currentScrollY > 60) {
        setIsNavVisible(false);
      } else if (currentScrollY < lastScrollYRef.current) {
        setIsNavVisible(true);
      }
      lastScrollYRef.current = currentScrollY;
    };

    const handleTouchStart = (e: TouchEvent) => {
      if (e.touches && e.touches[0]) {
        touchStartY = e.touches[0].clientY;
      }
    };

    const handleTouchMove = (e: TouchEvent) => {
      if (!e.touches || !e.touches[0]) return;
      const currentY = e.touches[0].clientY;
      const diff = currentY - touchStartY;
      if (diff > 25) {
        // Vuốt xuống (cuộn lên xem phần trên) => Hiện thanh tab
        setIsNavVisible(true);
      } else if (diff < -25) {
        // Vuốt lên (cuộn xuống) => Ẩn thanh tab
        setIsNavVisible(false);
      }
    };

    window.addEventListener('wheel', handleWheel, { passive: true });
    window.addEventListener('scroll', handleScroll, { passive: true });
    window.addEventListener('touchstart', handleTouchStart, { passive: true });
    window.addEventListener('touchmove', handleTouchMove, { passive: true });

    return () => {
      window.removeEventListener('pointerdown', handleGlobalPointerDown, { capture: true });
      window.removeEventListener('wheel', handleWheel);
      window.removeEventListener('scroll', handleScroll);
      window.removeEventListener('touchstart', handleTouchStart);
      window.removeEventListener('touchmove', handleTouchMove);
    };
  }, [isHomeReaderPinned, isCurrentlyInListeningRoom, isInsideLessonStudy, mainTab]);

  // Phím tắt P toàn cục: Ẩn/Hiện Pinyin khi xem văn bản
  useEffect(() => {
    const handleGlobalKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement;
      if (target) {
        const tagName = target.tagName ? target.tagName.toUpperCase() : '';
        if (
          tagName === 'INPUT' ||
          tagName === 'TEXTAREA' ||
          tagName === 'SELECT' ||
          target.isContentEditable
        ) {
          return;
        }
      }

      const hasOpenOverlay =
        Boolean(confirmAction) ||
        isSaveLessonModalOpen ||
        isRadicalModalOpen ||
        isChatWindowOpen ||
        Boolean(document.querySelector('[role="dialog"]'));
      if (hasOpenOverlay) return;

      if (!e.ctrlKey && !e.metaKey && !e.altKey && (e.key === 'p' || e.key === 'P')) {
        // Nếu đang ở phòng luyện nghe hoặc tab ôn tập, component con tự xử lý
        if (isCurrentlyInListeningRoom || mainTab === 'practice') return;
        e.preventDefault();
        setShowPinyin(prev => !prev);
      }
    };

    window.addEventListener('keydown', handleGlobalKeyDown);
    return () => window.removeEventListener('keydown', handleGlobalKeyDown);
  }, [isCurrentlyInListeningRoom, mainTab, confirmAction, isSaveLessonModalOpen, isRadicalModalOpen, isChatWindowOpen]);

  // Save to local storage whenever list changes
  const saveWordsList = (updated: SavedWord[]) => {
    setSavedWords(updated);
    localStorage.setItem("saved_chinese_words", JSON.stringify(updated));
  };

  // Trigger Delta Sync (Offline-first Dexie <-> Firestore)
  const handleAnkiSyncNow = async () => {
    if (!currentUser) {
      setSyncError("Vui lòng đăng nhập Google trước khi đồng bộ.");
      setMainTab("account");
      return;
    }
    if (!isOnline) {
      setSyncError("Thiết bị đang mất mạng (offline). Dữ liệu vẫn được lưu trong IndexedDB và sẽ tự đồng bộ khi có mạng.");
      return;
    }
    await runDeltaSync(currentUser.uid, { silent: false });
  };

  const openOneWaySyncModal = (mode: OneWaySyncMode) => {
    if (!currentUser) {
      setSyncError("Vui lòng đăng nhập Google trước khi thực hiện đồng bộ.");
      return;
    }
    if (!isOnline) {
      setSyncError("Không thể thực hiện đồng bộ một chiều khi đang mất mạng (offline).");
      return;
    }
    setOneWayCloudSummary(null);
    setOneWaySyncMode(mode);
    void getCloudSnapshotSummary(currentUser.uid)
      .then((summary) => {
        setOneWayCloudSummary({
          vocabCount: summary.vocabCount,
          folderCount: summary.folderCount,
        });
      })
      .catch(() => {});
  };

  const handleConfirmOneWaySync = async (mode: OneWaySyncMode) => {
    if (!currentUser || isExecutingOneWaySync) return;
    setIsExecutingOneWaySync(true);
    setSyncError(null);
    setSyncNotice(null);
    const trackingMode = mode === "force_upload" ? "pushing" : "pulling";
    startSyncTracking(trackingMode, savedWords.length || 50, savedLessons.length);

    try {
      const onProg = (prog: SyncProgressUpdate) => {
        setDexieProgress(prog);
        if (prog.total > 0) {
          setSyncWordCount(prog.total);
          setSyncProgress(prog.processed);
        }
      };

      const extrasSnapshot = buildSyncExtras();
      const result =
        mode === "force_upload"
          ? await forceUpload(currentUser.uid, { onProgress: onProg, localExtras: extrasSnapshot })
          : await forceDownload(currentUser.uid, { onProgress: onProg });

      const active = await loadActiveOfflineData();
      const cleanWords: SavedWord[] = active.vocabularies.map(
        ({ syncStatus: _s, isDeleted: _d, ...rest }) => rest as SavedWord
      );
      const cleanFolders: Folder[] = active.folders.map(
        ({ syncStatus: _s, isDeleted: _d, ...rest }) => rest as Folder
      );
      applyDexieStateToReact(cleanWords, cleanFolders);
      if (result.extras) {
        applySyncExtrasToApp(
          result.extras,
          mode === "force_download" ? buildSyncExtras() : extrasSnapshot,
          { replaceTombstones: mode === "force_download" }
        );
      }
      await refreshPendingSyncCount();
      setDexieLastSyncedAt(result.lastSyncedAt);
      setLastSyncTime(new Date(result.lastSyncedAt));
      clearPendingFlashcardManualSync();

      setSyncNotice(
        mode === "force_upload"
          ? "Đã tải toàn bộ dữ liệu từ máy này ghi đè lên Cloud."
          : "Đã xóa dữ liệu cục bộ cũ và tải toàn bộ dữ liệu từ Cloud về máy."
      );
      completeSyncTracking(mode === "force_upload" ? "success_push" : "success_pull");
      setOneWaySyncMode(null);
      setTimeout(() => {
        setSyncStatus((prev) =>
          prev === "success_pull" || prev === "success_push" ? "idle" : prev
        );
        setDexieProgress(null);
        setSyncNotice(null);
      }, 4500);
    } catch (error: any) {
      resetSyncTimer();
      setSyncStatus("idle");
      setDexieProgress(null);
      const msg =
        error?.message === "QuotaExceeded" || error?.code === "resource-exhausted"
          ? "Đã đạt giới hạn Firestore miễn phí trong ngày."
          : `Đồng bộ một chiều thất bại: ${error?.message || "Lỗi mạng."}`;
      setErrorMessage(msg);
      setSyncError(msg);
    } finally {
      setIsExecutingOneWaySync(false);
    }
  };

  const handleResolveSyncConflict = async (choice: ConflictResolutionChoice) => {
    if (!activeConflict || !currentUser || isResolvingConflict) return;
    const conflict = activeConflict;
    setIsResolvingConflict(true);
    setSyncError(null);
    setSyncNotice(null);
    syncAbortControllerRef.current = new AbortController();

    try {
      if (choice === 'keep_local') {
        startSyncTracking('pushing', conflict.localSnapshot.savedWords.length, conflict.localSnapshot.savedLessons.length);
        const graves = conflict.localSnapshot.tombstones || syncTombstones;
        await pushDatasetToCloud(currentUser.uid, conflict.localSnapshot, graves, syncAbortControllerRef.current.signal, true);
        applyDatasetToApp(conflict.localSnapshot, graves, currentUser.uid);
        completeSyncTracking('success_push');
        setSyncNotice('Đã giữ bản trên máy này và cập nhật toàn bộ lên Cloud.');
      } else if (choice === 'keep_cloud') {
        startSyncTracking('pulling', conflict.cloudSnapshot.savedWords.length, conflict.cloudSnapshot.savedLessons.length);
        savePreSyncAutoBackup(conflict.localSnapshot, 'Trước khi giữ bản từ Cloud');
        const cloudGraves = conflict.cloudSnapshot.tombstones || syncTombstones;
        const { dataset: migratedCloud } = migrateDatasetKnownWordsToSuspended(conflict.cloudSnapshot);
        applyDatasetToApp(migratedCloud, cloudGraves, currentUser.uid);
        await pushDatasetToCloud(currentUser.uid, migratedCloud, cloudGraves, syncAbortControllerRef.current.signal, false);
        completeSyncTracking('success_pull');
        setSyncNotice('Đã giữ bản trên Cloud và lưu bản dự phòng dữ liệu cũ trên máy.');
      } else {
        startSyncTracking(
          'pushing',
          Math.max(conflict.localSnapshot.savedWords.length, conflict.cloudSnapshot.savedWords.length),
          Math.max(conflict.localSnapshot.savedLessons.length, conflict.cloudSnapshot.savedLessons.length)
        );
        savePreSyncAutoBackup(conflict.localSnapshot, 'Trước khi gộp tự động 2 thiết bị');
        const { merged, tombstones: mergedGraves } = mergeSyncDatasets(conflict.localSnapshot, conflict.cloudSnapshot);
        const { dataset: migratedMerged } = migrateDatasetKnownWordsToSuspended(merged);
        await pushDatasetToCloud(currentUser.uid, migratedMerged, mergedGraves, syncAbortControllerRef.current.signal, false);
        applyDatasetToApp(migratedMerged, mergedGraves, currentUser.uid);
        completeSyncTracking('success_push');
        setSyncNotice('Đã gộp thông minh dữ liệu của cả 2 thiết bị và đồng bộ xong.');
      }

      isConflictPausedRef.current = false;
      setActiveConflict(null);
      setDeferredConflict(null);
      setLastSyncTime(new Date());
      setTimeout(() => {
        setSyncStatus((prev) => (prev === 'success_pull' || prev === 'success_push' ? 'idle' : prev));
        setSyncNotice(null);
      }, 4500);
    } catch (error: any) {
      resetSyncTimer();
      if (error?.message !== "Aborted") {
        const msg = error?.message === "QuotaExceeded"
          ? "Không thể hoàn tất xử lý xung đột do hết hạn mức Cloud hôm nay."
          : `Xử lý xung đột thất bại: ${error?.message || "Lỗi mạng."}`;
        setErrorMessage(msg);
        setSyncError(msg);
      }
      setSyncStatus('conflict');
    } finally {
      setIsResolvingConflict(false);
      syncAbortControllerRef.current = null;
    }
  };

  const executeForcePushToCloud = async () => {
    if (!currentUser) return;
    setSyncError(null);
    setSyncNotice(null);
    startSyncTracking('pushing', savedWords.length, savedLessons.length);
    syncAbortControllerRef.current = new AbortController();
    try {
      const localDataset = buildCurrentLocalDataset();
      await pushDatasetToCloud(currentUser.uid, localDataset, syncTombstones, syncAbortControllerRef.current.signal, true);
      isConflictPausedRef.current = false;
      setActiveConflict(null);
      setDeferredConflict(null);
      setSyncProgress(savedWords.length);
      setSyncWordCount(savedWords.length);
      setSyncLessonCount(savedLessons.length);
      setSyncLessonProgress(savedLessons.length);
      setLastSyncTime(new Date());
      setSyncNotice('Đã tải toàn bộ dữ liệu từ máy này lên Cloud.');
      completeSyncTracking('success_push');
      setTimeout(() => {
        setSyncStatus((prev) => (prev === 'success_push' ? 'idle' : prev));
        setSyncNotice(null);
      }, 4500);
    } catch (error: any) {
      resetSyncTimer();
      if (error?.message === "Aborted") {
        setSyncStatus(isConflictPausedRef.current ? 'conflict' : 'idle');
        return;
      }
      console.warn("Lỗi tải lên:", error.message);
      if (error?.message === "QuotaExceeded") {
        const msg = "Đã đạt giới hạn dung lượng đồng bộ Cloud miễn phí hằng ngày. Dữ liệu của bạn vẫn được lưu an toàn trên máy này.";
        setErrorMessage(msg);
        setSyncError(msg);
      } else {
        const msg = "Tải lên thất bại: " + (error?.message || "Lỗi mạng.");
        setErrorMessage(msg);
        setSyncError(msg);
      }
      setSyncStatus(isConflictPausedRef.current ? 'conflict' : 'idle');
    } finally {
      syncAbortControllerRef.current = null;
    }
  };

  const handlePushToCloud = () => {
    openOneWaySyncModal('force_upload');
  };

  const executeForcePullFromCloud = async () => {
    if (!currentUser) return;
    setSyncError(null);
    setSyncNotice(null);
    startSyncTracking('pulling', savedWords.length > 0 ? savedWords.length : 50, savedLessons.length);
    syncAbortControllerRef.current = new AbortController();
    try {
      const cloudData = await fetchDataFromFirestore(
        syncAbortControllerRef.current.signal,
        (progress, total) => {
          setSyncProgress(progress);
          setSyncWordCount(total);
        },
        {
          includeLegacyWordsSubcollection: true,
          onStats: (stats) => setCloudStats(stats),
          onLessonProgress: (done, total) => {
            setSyncLessonProgress(done);
            setSyncLessonCount(total);
          },
        }
      );
      if (!cloudData) {
        throw new Error("Không có dữ liệu trên cloud.");
      }

      savePreSyncAutoBackup(buildCurrentLocalDataset(), 'Trước khi tải từ Cloud về máy');

      const cloudGraves = normalizeSyncTombstones(cloudData.tombstones || cloudData.syncMeta?.graves);
      const { folders: nextFolders, idRemap: folderIdRemap } = mergeFoldersWithRemap(
        [],
        [...(cloudData.folders || []), ...(cloudData.lessonFolders || [])],
        Object.keys(cloudGraves.folders)
      );
      const cleanCloudDataset: SyncDatasetPayload = applyTombstonesToDataset(
        {
          savedWords: remapSavedWordsFolders(cloudData.savedWords || [], folderIdRemap, Object.keys(cloudGraves.folders)),
          folders: nextFolders,
          historicalMissingWords: cloudData.historicalMissingWords || [],
          customDict: cloudData.customDict || {},
          savedLessons: remapLessonsFolders(cloudData.savedLessons || [], folderIdRemap, Object.keys(cloudGraves.folders)),
          tombstones: cloudGraves,
        },
        cloudGraves
      ).dataset;

      const { dataset: migratedCloudDataset, changedCount } = migrateDatasetKnownWordsToSuspended(cleanCloudDataset);
      isConflictPausedRef.current = false;
      setActiveConflict(null);
      setDeferredConflict(null);
      applyDatasetToApp(migratedCloudDataset, cloudGraves, currentUser.uid);
      if (changedCount > 0) {
        await pushDatasetToCloud(currentUser.uid, migratedCloudDataset, cloudGraves, syncAbortControllerRef.current.signal, false);
      }
      setLastSyncTime(new Date());
      setSyncNotice('Đã tải bản từ Cloud thay thế máy này (đã lưu bản dự phòng trước đó).');
      completeSyncTracking('success_pull');
      setTimeout(() => {
        setSyncStatus((prev) => (prev === 'success_pull' ? 'idle' : prev));
        setSyncNotice(null);
      }, 4500);
    } catch (error: any) {
      resetSyncTimer();
      setSyncStatus(isConflictPausedRef.current ? 'conflict' : 'idle');
      if (error.message === "Aborted") return;
      console.warn("Lỗi tải về:", error.message);
      if (error?.message === "QuotaExceeded") {
        const msg = "Đã đạt giới hạn dung lượng đồng bộ Cloud miễn phí hằng ngày. Dữ liệu của bạn vẫn được lưu an toàn trên máy này.";
        setErrorMessage(msg);
        setSyncError(msg);
      } else {
        const msg = "Tải về thất bại: " + (error?.message || "Lỗi mạng.");
        setErrorMessage(msg);
        setSyncError(msg);
      }
    } finally {
      syncAbortControllerRef.current = null;
    }
  };

  const handlePullFromCloud = () => {
    openOneWaySyncModal('force_download');
  };

  const handleRestorePreSyncBackup = () => {
    try {
      const raw = localStorage.getItem(PRE_SYNC_BACKUP_KEY);
      if (!raw) {
        setBackupMessage("Không tìm thấy bản dự phòng trước đồng bộ.");
        return;
      }
      const parsed = JSON.parse(raw);
      if (!parsed?.dataset) {
        setBackupMessage("Bản dự phòng không hợp lệ.");
        return;
      }
      const restored = parsed.dataset as SyncDatasetPayload;
      setConfirmAction({
        title: "Khôi phục dữ liệu trước khi đồng bộ",
        message: `Khôi phục trạng thái lúc ${new Date(parsed.savedAt).toLocaleString('vi-VN')} (${restored.savedWords?.length || 0} từ, ${restored.savedLessons?.length || 0} bài học)?`,
        onConfirm: () => {
          const graves = restored.tombstones || syncTombstones;
          const sanitized = sanitizeSavedLessons(restored.savedLessons || []);
          const restoredWords = migrateKnownWordsToSuspended(restored.savedWords || []).words;
          setSavedWords(restoredWords);
          localStorage.setItem("saved_chinese_words", JSON.stringify(restoredWords));
          setFolders(restored.folders || []);
          localStorage.setItem("saved_chinese_folders", JSON.stringify(restored.folders || []));
          setHistoricalMissingWords(restored.historicalMissingWords || []);
          localStorage.setItem("historical_missing_words", JSON.stringify(restored.historicalMissingWords || []));
          setCustomDict(restored.customDict || {});
          localStorage.setItem("custom_chinese_dictionary", JSON.stringify(restored.customDict || {}));
          setSavedLessons(sanitized);
          localStorage.setItem("saved_chinese_lessons", JSON.stringify(sanitized));
          setSyncTombstones(graves);
          localStorage.setItem(TOMBSTONE_STORAGE_KEY, JSON.stringify(graves));
          setBackupMessage("Đã khôi phục bản trước khi đồng bộ. Đang đồng bộ lại lên Cloud...");
        },
      });
    } catch {
      setBackupMessage("Không thể đọc bản dự phòng trước đồng bộ.");
    }
  };

  const handleExportJsonBackup = () => {
    setBackupMessage(null);
    const payload = {
      version: 1,
      exportedAt: new Date().toISOString(),
      savedWords,
      folders,
      savedLessons: savedLessons.map((l) => {
        const copy = { ...l };
        delete copy.tokens;
        return copy;
      }),
      customDict,
      historicalMissingWords,
    };
    const blob = new Blob([JSON.stringify(payload, null, 2)], { type: "application/json;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `thao-mochi-backup-${new Date().toISOString().slice(0, 10)}.json`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
    setBackupMessage(`Đã xuất file sao lưu (${savedWords.length} từ, ${folders.length} thư mục, ${savedLessons.length} bài học).`);
  };

  const handleImportJsonBackup = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    setBackupMessage(null);
    try {
      const rawText = await file.text();
      const parsed = JSON.parse(rawText);
      if (!parsed || typeof parsed !== "object" || !Array.isArray(parsed.savedWords)) {
        throw new Error("File JSON không đúng định dạng sao lưu của HAOHSK.");
      }

      // Clear tombstones for items explicitly present inside the imported backup so backup restores them reliably
      const importedWordKeys = (parsed.savedWords || []).flatMap((w: SavedWord) => [w?.id, w?.text].filter(Boolean) as string[]);
      const importedFolderIds = (parsed.folders || []).map((f: Folder) => f?.id).filter(Boolean) as string[];
      const importedLessonIds = (parsed.savedLessons || []).map((l: SavedLesson) => l?.id).filter(Boolean) as string[];
      const importedFolderSet = new Set(importedFolderIds);
      const deletedFolderIds = Object.keys(syncTombstones.folders).filter(id => !importedFolderSet.has(id));
      const deletedLessonIds: string[] = [];
      removeTombstoneIds("deleted_word_ids", importedWordKeys);
      removeTombstoneIds("deleted_folder_ids", importedFolderIds);
      removeTombstoneIds("deleted_lesson_ids", importedLessonIds);

      // Khi khôi phục từ file backup, dữ liệu từ file backup là nguồn chuẩn xác tuyệt đối (giữ nguyên isKnown, folderId,...)
      const backupWordMap = new Map<string, SavedWord>();
      (parsed.savedWords || []).forEach((w: SavedWord) => {
        if (w && typeof w === "object") {
          if (w.id) backupWordMap.set(w.id, w);
          if (w.text) backupWordMap.set(w.text, w);
        }
      });
      const localOnlyWords = savedWords.filter(w => !backupWordMap.has(w.id) && !backupWordMap.has(w.text));
      const { folders: nextFolders, idRemap: folderIdRemap } = mergeFoldersWithRemap(parsed.folders || [], folders, deletedFolderIds);
      const nextWords = migrateKnownWordsToSuspended(
        remapSavedWordsFolders(
          [...(parsed.savedWords || []), ...localOnlyWords],
          folderIdRemap,
          deletedFolderIds
        )
      ).words;
      const nextMissing = mergeMissingWords(historicalMissingWords, parsed.historicalMissingWords || []);
      const nextDict = mergeCustomDict(customDict, parsed.customDict || {});
      const nextLessons = sanitizeSavedLessons(
        remapLessonsFolders(
          mergeLessons(savedLessons, parsed.savedLessons || [], deletedLessonIds),
          folderIdRemap,
          deletedFolderIds
        )
      );

      setSavedWords(nextWords);
      localStorage.setItem("saved_chinese_words", JSON.stringify(nextWords));

      setFolders(nextFolders);
      localStorage.setItem("saved_chinese_folders", JSON.stringify(nextFolders));

      setHistoricalMissingWords(nextMissing);
      localStorage.setItem("historical_missing_words", JSON.stringify(nextMissing));

      setCustomDict(nextDict);
      localStorage.setItem("custom_chinese_dictionary", JSON.stringify(nextDict));

      setSavedLessons(nextLessons);
      localStorage.setItem("saved_chinese_lessons", JSON.stringify(nextLessons));

      setBackupMessage(`Đã khôi phục thành công! Tổng hiện có ${nextWords.length} từ, ${nextFolders.length} thư mục, ${nextLessons.length} bài học.`);
    } catch (err: any) {
      setBackupMessage(`Khôi phục thất bại: ${err?.message || "Không đọc được file."}`);
    } finally {
      if (backupFileInputRef.current) {
        backupFileInputRef.current.value = "";
      }
    }
  };

  const handleSaveTitle = () => {
    if (!editingTitleValue.trim()) {
      setIsEditingTitle(false);
      return;
    }
    const newTitle = editingTitleValue.trim();
    setSelectedLesson(prev => ({ ...prev, title: newTitle }));
    setIsEditingTitle(false);
  };

  const handleSaveLessonTitle = () => {
    if (!lessonEditingTitleValue.trim() || !viewingLessonId) {
      setIsLessonEditingTitle(false);
      return;
    }
    const newTitle = lessonEditingTitleValue.trim();
    const updated = savedLessons.map(l => l.id === viewingLessonId ? { ...l, title: newTitle, updatedAt: Date.now() } : l);
    setSavedLessons(updated);
    localStorage.setItem("saved_chinese_lessons", JSON.stringify(updated));
    setIsLessonEditingTitle(false);
  };

  const resetHomeToDefaultPassage = () => {
    setSelectedLesson(SAMPLE_LESSONS[0]);
    setCustomText("");
    setIsInputExpanded(false);
    setIsInlineEditing(false);
    setIsEditingTitle(false);
    setErrorMessage(null);
    if (defaultLessonTokensRef.current.length > 0) {
      setTokens(defaultLessonTokensRef.current);
      setIsLoading(false);
    } else {
      handleAnalyzeText(SAMPLE_LESSONS[0].text);
    }
  };

  const handleAnalyzeText = async (textToAnalyze: string, precomputedTokens?: Token[]) => {
    if (!textToAnalyze.trim()) {
      setTokens([]);
      return;
    }

    // Lọc chỉ giữ lại tiếng Trung, số, khoảng trắng và dấu câu (loại bỏ các ngôn ngữ khác)
    const filteredText = textToAnalyze.replace(/[^\u4e00-\u9fa5\u3000-\u303F\uFF00-\uFFEF\s\n\r0-9\p{P}]/gu, '');
    
    if (!filteredText.trim()) {
      setTokens([]);
      setErrorMessage("Văn bản không chứa tiếng Trung.");
      return;
    }

    const isDefaultSample = normalizeChineseForMatch(filteredText) === normalizeChineseForMatch(SAMPLE_LESSONS[0].text);
    const requestId = ++analyzeRequestIdRef.current;
    setIsLoading(true);
    setErrorMessage(null);
    setActiveToken(null);
    
    try {
      const targetZh = normalizeChineseForMatch(filteredText);
      const precomputedZh = precomputedTokens && precomputedTokens.length > 0
        ? normalizeChineseForMatch(precomputedTokens.map((t) => t.text).join(""))
        : "";

      const applySyncedDictionaries = (rawList: Token[]): Token[] => {
        const savedDictStr = localStorage.getItem("custom_chinese_dictionary") || "{}";
        let parsedDict: Record<string, Partial<Token>> = {};
        try {
          const parsed = JSON.parse(savedDictStr);
          if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
            parsedDict = parsed;
          }
        } catch (_) {}

        let currentSavedList: SavedWord[] = Array.isArray(savedWords) ? savedWords : [];
        if (currentSavedList.length === 0) {
          try {
            const rawSaved = localStorage.getItem("saved_chinese_words");
            const parsedSaved = rawSaved ? JSON.parse(rawSaved) : [];
            if (Array.isArray(parsedSaved)) currentSavedList = parsedSaved;
          } catch (_) {}
        }
        const savedMap = new Map<string, SavedWord>();
        for (const sw of currentSavedList) {
          if (sw?.text && !savedMap.has(sw.text)) savedMap.set(sw.text, sw);
        }

        return (Array.isArray(rawList) ? rawList : [])
          .filter((t): t is Token => Boolean(t && typeof t === "object" && typeof t.text === "string"))
          .map((t: Token) =>
            mergeTokenWithDictionaries(t, savedMap.get(t.text), parsedDict[t.text])
          );
      };

      if (precomputedTokens && precomputedTokens.length > 0 && targetZh && precomputedZh === targetZh) {
        const enriched = applySyncedDictionaries(precomputedTokens);

        if (isDefaultSample) {
          defaultLessonTokensRef.current = enriched;
        }
        setTokens(enriched);
        setIsLoading(false);
        void prewarmSentenceTranslationsForTokens(enriched).catch(() => {});
        return;
      }

      setTokens([]);

      const savedDictStr = localStorage.getItem("custom_chinese_dictionary") || "{}";
      let parsedDict: Record<string, Partial<Token>> = {};
      try {
        parsedDict = JSON.parse(savedDictStr);
      } catch (_) {}
      const customDictKeys = Object.keys(parsedDict);

      const response = await fetch("/api/segment", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ text: filteredText, customDictKeys }),
      });

      const contentType = response.headers.get("content-type") || "";
      const isJson = contentType.includes("application/json");

      if (!response.ok) {
        let errMsg = "Gặp lỗi khi phân tích văn bản.";
        if (isJson) {
          try {
            const errorData = await response.json();
            errMsg = errorData.error || errMsg;
          } catch (_) {}
        }
        throw new Error(errMsg);
      }

      if (!isJson) {
        const rawText = await response.text();
        throw new Error(`Phản hồi từ máy chủ không hợp lệ. Content-Type: ${contentType}. Body: ${rawText.slice(0, 100)}`);
      }

      const data = await response.json();
      
      if (data.isOfflineFallback) {
        if (data.offlineReason === "no_key") {
          setErrorMessage("Cảnh báo: Bạn chưa cấu hình GEMINI_API_KEY ở nền tảng. Một số từ sẽ bị thiếu Pinyin và vắng nghĩa tiếng Việt (do ứng dụng buộc phải chạy bằng bộ từ điển ngoại tuyến thu gọn).");
        } else {
          setErrorMessage("Cảnh báo: Hệ thống AI đang quá tải hoặc phản hồi chậm. Đang tạm thời sử dụng từ điển ngoại tuyến thu gọn.");
        }
      }

      if (data && data.tokens && Array.isArray(data.tokens)) {
        const enriched = applySyncedDictionaries(data.tokens);
        if (requestId !== analyzeRequestIdRef.current) return;
        try {
          await prewarmSentenceTranslationsForTokens(enriched, undefined, 12000);
        } catch {}
        if (requestId !== analyzeRequestIdRef.current) return;
        if (isDefaultSample) {
          defaultLessonTokensRef.current = enriched;
        }
        setTokens(enriched);
      } else {
        throw new Error("Dữ liệu phản hồi sai định dạng mong đợi.");
      }
    } catch (err: any) {
      if (requestId !== analyzeRequestIdRef.current) return;
      console.warn("Lỗi phân tích đoạn văn:", err?.message || err);
      setErrorMessage(err.message || "Không thể kết nối đến máy chủ phân tích tiếng Trung.");
    } finally {
      if (requestId === analyzeRequestIdRef.current) {
        setIsLoading(false);
      }
    }
  };

  // Phân tích văn bản dành riêng cho tab Bài học (không ghi đè đoạn văn mặc định ở mục Học tập)
  const handleAnalyzeLessonText = async (textToAnalyze: string, precomputedTokens?: Token[]) => {
    if (!textToAnalyze.trim()) {
      setLessonTokens([]);
      return;
    }

    const filteredText = textToAnalyze.replace(/[^\u4e00-\u9fa5\u3000-\u303F\uFF00-\uFFEF\s\n\r0-9\p{P}]/gu, '');
    if (!filteredText.trim()) {
      setLessonTokens([]);
      setLessonErrorMessage("Văn bản không chứa tiếng Trung.");
      return;
    }

    const requestId = ++lessonAnalyzeRequestIdRef.current;
    setIsLessonLoading(true);
    setLessonErrorMessage(null);
    setActiveToken(null);

    try {
      const targetZh = normalizeChineseForMatch(filteredText);
      const precomputedZh = precomputedTokens && precomputedTokens.length > 0
        ? normalizeChineseForMatch(precomputedTokens.map((t) => t.text).join(""))
        : "";

      const applySyncedDictionaries = (rawList: Token[]): Token[] => {
        const savedDictStr = localStorage.getItem("custom_chinese_dictionary") || "{}";
        let parsedDict: Record<string, Partial<Token>> = {};
        try {
          const parsed = JSON.parse(savedDictStr);
          if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
            parsedDict = parsed;
          }
        } catch (_) {}

        let currentSavedList: SavedWord[] = Array.isArray(savedWords) ? savedWords : [];
        if (currentSavedList.length === 0) {
          try {
            const rawSaved = localStorage.getItem("saved_chinese_words");
            const parsedSaved = rawSaved ? JSON.parse(rawSaved) : [];
            if (Array.isArray(parsedSaved)) currentSavedList = parsedSaved;
          } catch (_) {}
        }
        const savedMap = new Map<string, SavedWord>();
        for (const sw of currentSavedList) {
          if (sw?.text && !savedMap.has(sw.text)) savedMap.set(sw.text, sw);
        }

        return (Array.isArray(rawList) ? rawList : [])
          .filter((t): t is Token => Boolean(t && typeof t === "object" && typeof t.text === "string"))
          .map((t: Token) =>
            mergeTokenWithDictionaries(t, savedMap.get(t.text), parsedDict[t.text])
          );
      };

      if (precomputedTokens && precomputedTokens.length > 0 && targetZh && precomputedZh === targetZh) {
        const enriched = applySyncedDictionaries(precomputedTokens);

        setLessonTokens(enriched);
        setIsLessonLoading(false);
        void prewarmSentenceTranslationsForTokens(enriched).catch(() => {});
        return;
      }

      setLessonTokens([]);

      const savedDictStr = localStorage.getItem("custom_chinese_dictionary") || "{}";
      let parsedDict: Record<string, Partial<Token>> = {};
      try {
        parsedDict = JSON.parse(savedDictStr);
      } catch (_) {}
      const customDictKeys = Object.keys(parsedDict);

      const response = await fetch("/api/segment", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ text: filteredText, customDictKeys }),
      });

      const contentType = response.headers.get("content-type") || "";
      const isJson = contentType.includes("application/json");

      if (!response.ok) {
        let errMsg = "Gặp lỗi khi phân tích bài học.";
        if (isJson) {
          try {
            const errorData = await response.json();
            errMsg = errorData.error || errMsg;
          } catch (_) {}
        }
        throw new Error(errMsg);
      }

      if (!isJson) {
        const rawText = await response.text();
        throw new Error(`Phản hồi từ máy chủ không hợp lệ. Content-Type: ${contentType}. Body: ${rawText.slice(0, 100)}`);
      }

      const data = await response.json();
      if (data && data.tokens && Array.isArray(data.tokens)) {
        const enriched = applySyncedDictionaries(data.tokens);
        if (requestId !== lessonAnalyzeRequestIdRef.current) return;
        try {
          await prewarmSentenceTranslationsForTokens(enriched, undefined, 12000);
        } catch {}
        if (requestId !== lessonAnalyzeRequestIdRef.current) return;
        setLessonTokens(enriched);
      } else {
        throw new Error("Dữ liệu phản hồi sai định dạng mong đợi.");
      }
    } catch (err: any) {
      if (requestId !== lessonAnalyzeRequestIdRef.current) return;
      console.warn("Lỗi phân tích bài học:", err?.message || err);
      setLessonErrorMessage(err.message || "Không thể kết nối đến máy chủ phân tích tiếng Trung.");
    } finally {
      if (requestId === lessonAnalyzeRequestIdRef.current) {
        setIsLessonLoading(false);
      }
    }
  };

  // Handle switching lessons
  const handleSelectLesson = (lesson: Lesson) => {
    setSelectedLesson(lesson);
    setCustomText("");
    handleAnalyzeText(lesson.text);
  };

  // Submit custom paragraph
  const handleAnalyzeCustomText = (e: React.FormEvent) => {
    e.preventDefault();
    if (!customText.trim()) return;
    
    const customLesson: Lesson = {
      id: "custom-lesson",
      title: "Văn bản tự nhập",
      level: "Học đường",
      description: "Đoạn văn tiếng Trung do bạn tự cung cấp và phân tích.",
      text: customText
    };
    setSelectedLesson(customLesson);
    setIsInputExpanded(false);
    handleAnalyzeText(customText);
  };

  // Handle text loaded from an uploaded file
  const handleFileTextLoaded = (text: string, fileName: string) => {
    setCustomText(text);
    const fileLesson: Lesson = {
      id: `file-lesson-${Date.now()}`,
      title: fileName || "Tệp tin tải lên",
      level: "Tập tin",
      description: `Nội dung từ tệp tin "${fileName}"`,
      text: text
    };
    setSelectedLesson(fileLesson);
    setIsInputExpanded(false);
    handleAnalyzeText(text);
  };

  const activeReaderTokens = (mainTab === 'lessons' && viewingLessonId) ? lessonTokens : tokens;
  const activeReaderPlainText = activeReaderTokens.map((t) => t?.text || "").join("");

  const activeSentenceTimeline = useMemo(
    () => buildReaderSentenceTimeline(activeReaderTokens, activeSpeechPlan),
    [activeReaderTokens, activeSpeechPlan]
  );

  const activeSentenceIndexInTimeline = useMemo(
    () =>
      resolveActiveSentenceTimelineIndex(
        activeSentenceTimeline,
        speakingCharIndex,
        audioElapsedSec
      ),
    [activeSentenceTimeline, speakingCharIndex, audioElapsedSec]
  );

  useEffect(() => {
    const plan = buildParagraphSpeechPlan(
      activeReaderTokens,
      selectedVoice,
      realSegmentDurationsRef.current
    );
    activeSpeechPlanRef.current = plan.segments;
    setActiveSpeechPlan([...plan.segments]);
    setAudioDurationSec(computeTotalTimelineDuration(plan.segments));
    if (!paragraphSpeaking) {
      setAudioElapsedSec(0);
    }
  }, [activeReaderPlainText, selectedVoice]);

  const stopParagraphSpeech = () => {
    paragraphSpeakingSessionRef.current++;
    activeSegmentIdxRef.current = -1;
    cancelSpeech();
    setParagraphSpeaking(false);
    setParagraphPaused(false);
    setSpeakingCharIndex(null);
    setAudioElapsedSec(0);
    setScrubTimeSec(null);
  };

  const startParagraphPlayback = async (
    startGlobalSec: number = 0,
    initialCharIndexOverride?: number,
    playbackEndSec?: number,
    playbackEndCharIndex?: number
  ) => {
    const playbackRate = slowReadingRef.current ? 0.65 : READER_SPEECH_RATE;
    const activeReadTokens = (mainTab === 'lessons' && viewingLessonId) ? lessonTokens : tokens;
    if (activeReadTokens.length === 0) return;

    const plan = buildParagraphSpeechPlan(
      activeReadTokens,
      selectedVoice,
      realSegmentDurationsRef.current
    );
    if (plan.segments.length === 0) return;

    activeSpeechPlanRef.current = plan.segments;
    setActiveSpeechPlan([...plan.segments]);
    setAudioDurationSec(computeTotalTimelineDuration(plan.segments));

    const seekInfo = resolveSeekTargetInPlan(plan.segments, startGlobalSec);
    const initialSegIdx = seekInfo ? seekInfo.segmentIndex : 0;
    const initialOffsetSec = seekInfo ? seekInfo.localOffsetSec : 0;
    const initialGlobalSec = seekInfo ? seekInfo.clampedGlobalSec : 0;

    const sessionId = ++paragraphSpeakingSessionRef.current;
    setParagraphSpeaking(true);
    setParagraphPaused(false);
    setAudioElapsedSec(initialGlobalSec);
    setSpeakingCharIndex(
      initialCharIndexOverride !== undefined
        ? initialCharIndexOverride
        : plan.segments[initialSegIdx].firstActualCharIndex
    );

    let shouldLoop = true;
    let startTurnIdx = initialSegIdx;
    let firstTurnOffsetSec = initialOffsetSec;
    let reachedPlaybackEnd = false;

    const finishBoundedPlayback = () => {
      if (reachedPlaybackEnd || paragraphSpeakingSessionRef.current !== sessionId) return;
      reachedPlaybackEnd = true;
      const completedSessionId = ++paragraphSpeakingSessionRef.current;
      activeSegmentIdxRef.current = -1;
      void fadeOutSpeech(90);
      setSpeakingCharIndex(null);
      setAudioElapsedSec(playbackEndSec ?? audioDurationSec);
      setParagraphSpeaking(false);
      setParagraphPaused(false);
      setScrubTimeSec(null);

      if (isLoopingRef.current && showSentenceSegmentsRef.current) {
        window.setTimeout(() => {
          if (
            paragraphSpeakingSessionRef.current === completedSessionId &&
            isLoopingRef.current &&
            showSentenceSegmentsRef.current
          ) {
            setAudioElapsedSec(startGlobalSec);
            void startParagraphPlayback(
              startGlobalSec,
              initialCharIndexOverride,
              playbackEndSec,
              playbackEndCharIndex
            );
          }
        }, 100);
      }
    };

    while (shouldLoop && paragraphSpeakingSessionRef.current === sessionId) {
      for (let i = startTurnIdx; i < plan.segments.length; i++) {
        if (paragraphSpeakingSessionRef.current !== sessionId) break;

        while (isManuallyPaused && paragraphSpeakingSessionRef.current === sessionId) {
          await new Promise((r) => setTimeout(r, 100));
        }
        if (paragraphSpeakingSessionRef.current !== sessionId) break;

        const seg = plan.segments[i];
        activeSegmentIdxRef.current = i;

        for (let nextOffset = 1; nextOffset <= plan.segments.length; nextOffset++) {
          const nextIdx = i + nextOffset;
          if (nextIdx >= plan.segments.length && !isLoopingRef.current) break;
          const candidateSeg = plan.segments[nextIdx % plan.segments.length];
          if (candidateSeg && candidateSeg.optimizedText.trim()) {
            prefetchMandarinSpeech(candidateSeg.optimizedText, candidateSeg.voiceURI);
            break;
          }
        }

        let hasReceivedBoundary = false;
        let fallbackIndex = 0;
        const fallbackMs = 240 / playbackRate;
        let fallbackTimer: any = null;

        const segStartGlobal = getSegmentStartSec(plan.segments, i);
        const turnOffset = firstTurnOffsetSec;
        firstTurnOffsetSec = 0;

        if (turnOffset <= 0.01) {
          setSpeakingCharIndex(
            i === initialSegIdx && initialCharIndexOverride !== undefined
              ? initialCharIndexOverride
              : seg.firstActualCharIndex
          );
          setAudioElapsedSec(segStartGlobal);
        }

        await speakMandarin(
          seg.optimizedText,
          playbackRate,
          (charIndex) => {
            if (paragraphSpeakingSessionRef.current !== sessionId) return;
            hasReceivedBoundary = true;
            const actualCharIndex =
              seg.charMap.get(charIndex) ?? (seg.firstActualCharIndex + charIndex);
            setSpeakingCharIndex(actualCharIndex);
            if (
              playbackEndCharIndex !== undefined &&
              actualCharIndex >= playbackEndCharIndex
            ) {
              finishBoundedPlayback();
            }
          },
          seg.voiceURI,
          () => {
            fallbackTimer = setInterval(() => {
              if (paragraphSpeakingSessionRef.current !== sessionId) {
                clearInterval(fallbackTimer);
                return;
              }
              if (!hasReceivedBoundary) {
                setSpeakingCharIndex((prevIndex) => {
                  if (isManuallyPaused) return prevIndex;
                  fallbackIndex++;
                  const actualIdx = seg.charMap.get(fallbackIndex);
                  if (actualIdx !== undefined) return actualIdx;
                  return fallbackIndex >= seg.optimizedText.length
                    ? (seg.charMap.get(seg.optimizedText.length - 1) ?? prevIndex)
                    : prevIndex;
                });
              }
            }, fallbackMs);
          },
          false,
          {
            startTimeSec: turnOffset > 0 ? turnOffset : undefined,
            onProgress: (curSegSec, realSegDurSec) => {
              if (paragraphSpeakingSessionRef.current !== sessionId) return;
              if (realSegDurSec > 0) {
                const durKey = `${seg.voiceURI}:${seg.optimizedText}`;
                if (Math.abs((seg.realDurationSec || 0) - realSegDurSec) > 0.05) {
                  seg.realDurationSec = realSegDurSec;
                  realSegmentDurationsRef.current.set(durKey, realSegDurSec);
                  setAudioDurationSec(computeTotalTimelineDuration(plan.segments));
                  setActiveSpeechPlan([...plan.segments]);
                }
              }
              const currentSegStart = getSegmentStartSec(plan.segments, i);
              const currentGlobalSec = currentSegStart + Math.max(0, curSegSec);
              if (playbackEndSec !== undefined && currentGlobalSec >= playbackEndSec - 0.055) {
                finishBoundedPlayback();
                return;
              }
              if (!isScrubbingRef.current) {
                setAudioElapsedSec(currentGlobalSec);
              }
            },
          }
        );

        if (fallbackTimer) clearInterval(fallbackTimer);
        if (paragraphSpeakingSessionRef.current !== sessionId || reachedPlaybackEnd) break;

        if (seg.gapAfterSec > 0 && i < plan.segments.length - 1) {
          const gapStart = Date.now();
          const segEndGlobal = getSegmentStartSec(plan.segments, i) + getSegmentResolvedDuration(seg);
          while (Date.now() - gapStart < seg.gapAfterSec * 1000) {
            if (paragraphSpeakingSessionRef.current !== sessionId) break;
            if (isManuallyPaused) {
              await new Promise((r) => setTimeout(r, 100));
              continue;
            }
            const gapElapsedSec = segEndGlobal + Math.min(seg.gapAfterSec, (Date.now() - gapStart) / 1000);
            if (playbackEndSec !== undefined && gapElapsedSec >= playbackEndSec - 0.055) {
              finishBoundedPlayback();
              break;
            }
            if (!isScrubbingRef.current) {
              setAudioElapsedSec(gapElapsedSec);
            }
            await new Promise((r) => setTimeout(r, 50));
          }
        }
      }

      startTurnIdx = 0;
      firstTurnOffsetSec = 0;
      if (!isLoopingRef.current || isManuallyPaused || paragraphSpeakingSessionRef.current !== sessionId) {
        shouldLoop = false;
      }
    }

    if (!reachedPlaybackEnd && paragraphSpeakingSessionRef.current === sessionId) {
      activeSegmentIdxRef.current = -1;
      setSpeakingCharIndex(null);
      setAudioElapsedSec(0);
      if (!paragraphPaused) {
        setParagraphSpeaking(false);
      }
    }
  };

  // Speaking whole paragraph (Play / Pause / Resume)
  const handleSpeakFullParagraph = async () => {
    unlockAudioPlayback();
    const activeReadTokens = (mainTab === 'lessons' && viewingLessonId) ? lessonTokens : tokens;
    if (activeReadTokens.length === 0) return;

    if (paragraphSpeaking && paragraphPaused) {
      resumeSpeech();
      setParagraphPaused(false);
      return;
    }

    if (paragraphSpeaking && !paragraphPaused) {
      if (speakingCharIndex !== null) {
        const pausedTime = resolveTimeForCharIndex(
          activeSpeechPlanRef.current,
          speakingCharIndex
        );
        if (pausedTime !== null) {
          setAudioElapsedSec(pausedTime);
          setScrubTimeSec(null);
        }
      }
      pauseSpeech();
      setParagraphPaused(true);
      return;
    }

    await startParagraphPlayback(
      audioElapsedSec > 0 ? audioElapsedSec : 0,
      speakingCharIndex !== null ? speakingCharIndex : undefined
    );
  };

  const handleSetPlaybackPosition = (targetGlobalSec: number, charIndex: number) => {
    const planSegments = activeSpeechPlanRef.current;
    if (planSegments.length === 0) return;
    const seekInfo = resolveSeekTargetInPlan(planSegments, targetGlobalSec);
    if (!seekInfo) return;

    // Dừng hẳn phát hiện tại nhưng giữ lại vị trí để nút Phát bắt đầu từ đúng từ đã bấm
    paragraphSpeakingSessionRef.current++;
    activeSegmentIdxRef.current = -1;
    cancelSpeech();
    setParagraphSpeaking(false);
    setParagraphPaused(false);
    setScrubTimeSec(null);
    setSpeakingCharIndex(charIndex);
    setAudioElapsedSec(seekInfo.clampedGlobalSec);
  };

  const handleSeekParagraph = async (targetGlobalSec: number, initialCharIndex?: number) => {
    unlockAudioPlayback();
    const planSegments = activeSpeechPlanRef.current;
    if (planSegments.length === 0) return;
    const seekInfo = resolveSeekTargetInPlan(planSegments, targetGlobalSec);
    if (!seekInfo) return;

    if (paragraphSpeaking && activeSegmentIdxRef.current === seekInfo.segmentIndex) {
      const jumped = seekCurrentSpeech(seekInfo.localOffsetSec);
      if (jumped) {
        if (paragraphPaused || isManuallyPaused) {
          resumeSpeech();
          setParagraphPaused(false);
        }
        if (initialCharIndex !== undefined) {
          setSpeakingCharIndex(initialCharIndex);
        }
        setAudioElapsedSec(seekInfo.clampedGlobalSec);
        return;
      }
    }

    await startParagraphPlayback(seekInfo.clampedGlobalSec, initialCharIndex);
  };

  const handleToggleSlowReading = () => {
    if (paragraphSpeaking && !paragraphPaused) return;
    if (paragraphSpeaking && paragraphPaused) {
      paragraphSpeakingSessionRef.current++;
      activeSegmentIdxRef.current = -1;
      cancelSpeech();
      setParagraphSpeaking(false);
      setParagraphPaused(false);
    }
    const next = !slowReadingRef.current;
    slowReadingRef.current = next;
    setIsSlowReading(next);
  };

  const handleStepSentence = async (direction: -1 | 1) => {
    if (activeSentenceTimeline.length === 0) return;
    const currentPos = activeSentenceIndexInTimeline;
    let targetPos: number;
    if (direction > 0) {
      if (currentPos === -1) {
        targetPos = activeSentenceTimeline.length > 1 ? 1 : 0;
      } else {
        targetPos = Math.min(activeSentenceTimeline.length - 1, currentPos + 1);
      }
    } else {
      targetPos = currentPos <= 0 ? 0 : currentPos - 1;
    }

    const targetEntry = activeSentenceTimeline[targetPos];
    if (!targetEntry) return;
    await handleSeekParagraph(targetEntry.startSec, targetEntry.firstContentCharIndex);
  };

  const handlePlaySentenceSegment = async (index: number) => {
    const entry = activeSentenceTimeline[index];
    if (!entry) return;
    setSelectedSentenceSegment(index);
    const endSec = activeSentenceTimeline[index + 1]?.startSec ?? audioDurationSec;
    if (endSec <= entry.startSec) return;
    unlockAudioPlayback();

    paragraphSpeakingSessionRef.current++;
    cancelSpeech();
    const sessionId = paragraphSpeakingSessionRef.current;
    const activeTokens = (mainTab === 'lessons' && viewingLessonId) ? lessonTokens : tokens;
    const rawText = activeTokens.map((token) => token?.text || '').join('');
    const sentenceRawText = rawText.slice(entry.firstContentCharIndex, entry.lastCharEndIndex);
    const { optimizedText, charMap } = buildOptimizedSpeechSegment(
      sentenceRawText,
      entry.firstContentCharIndex
    );
    if (!optimizedText.trim()) return;

    const sourceSegment = activeSpeechPlanRef.current.find(
      (segment) =>
        entry.firstContentCharIndex >= segment.rawStartIndex &&
        entry.firstContentCharIndex < segment.rawEndIndex
    );
    const sentenceVoice = sourceSegment?.voiceURI || selectedVoice;
    const playbackRate = slowReadingRef.current ? 0.65 : READER_SPEECH_RATE;

    setParagraphSpeaking(true);
    setParagraphPaused(false);
    setSpeakingCharIndex(entry.firstContentCharIndex);
    setAudioElapsedSec(entry.startSec);

    do {
      if (
        paragraphSpeakingSessionRef.current !== sessionId ||
        !showSentenceSegmentsRef.current
      ) {
        break;
      }

      await speakMandarin(
        optimizedText,
        playbackRate,
        (charIndex) => {
          if (paragraphSpeakingSessionRef.current !== sessionId) return;
          setSpeakingCharIndex(charMap.get(charIndex) ?? entry.firstContentCharIndex);
        },
        sentenceVoice,
        undefined,
        false,
        {
          onProgress: (localSec) => {
            if (paragraphSpeakingSessionRef.current !== sessionId) return;
            setAudioElapsedSec(Math.min(endSec, entry.startSec + Math.max(0, localSec)));
          },
        }
      );

      if (
        paragraphSpeakingSessionRef.current !== sessionId ||
        !isLoopingRef.current ||
        !showSentenceSegmentsRef.current
      ) {
        break;
      }
      setAudioElapsedSec(entry.startSec);
      await new Promise((resolve) => window.setTimeout(resolve, 70));
    } while (
      paragraphSpeakingSessionRef.current === sessionId &&
      isLoopingRef.current &&
      showSentenceSegmentsRef.current
    );

    if (paragraphSpeakingSessionRef.current === sessionId) {
      setParagraphSpeaking(false);
      setParagraphPaused(false);
      setSpeakingCharIndex(null);
      setAudioElapsedSec(endSec);
    }
  };

  const renderAudioTransportControls = (
    disabled: boolean,
    _hasContent: boolean,
    extraControl?: React.ReactNode
  ) => (
    <div className="flex items-center gap-1 sm:gap-1.5 flex-nowrap shrink-0">
      {/* Voice Selection */}
      {!/(?:^|\n)\s*(?:男|女)\s*[:：]/m.test(activeReaderPlainText) && (
      <select
        value={selectedVoice?.toLowerCase().includes("yunxi") ? "zh-CN-YunxiNeural" : "zh-CN-XiaoxiaoNeural"}
        onChange={(e) => {
          const newUri = e.target.value;
          setSelectedVoice(newUri);
          setGlobalVoiceURI(newUri);
          stopParagraphSpeech();
          speakMandarin("你好，这是我的声音。", 1.0, undefined, newUri);
        }}
        disabled={disabled}
        className="px-1 sm:px-2.5 py-0.5 sm:py-1.5 rounded-lg sm:rounded-xl text-[10.5px] sm:text-xs font-semibold border transition bg-slate-100 hover:bg-slate-200/70 text-slate-700 border-slate-200 outline-none cursor-pointer disabled:opacity-50 h-7 sm:min-h-[36px] w-[62px] sm:w-auto sm:max-w-[155px] truncate shrink-0"
        title="Chọn giọng đọc chuẩn"
      >
        <option value="zh-CN-XiaoxiaoNeural">Nữ (Xiaoxiao)</option>
        <option value="zh-CN-YunxiNeural">Nam (Yunxi)</option>
      </select>
      )}

      {extraControl}
    </div>
  );

  const renderInlineTextEditor = (params: {
    textareaId: string;
    value: string;
    onChange: (val: string) => void;
    onCancel: () => void;
    onSave: () => void;
  }) => (
    <div className="w-full flex-1 min-h-0 flex flex-col gap-2.5 sm:gap-3 animate-in fade-in zoom-in-95 overflow-hidden">
      <textarea
        id={params.textareaId}
        className="w-full flex-1 min-h-[120px] p-3.5 sm:p-5 text-base sm:text-xl bg-white border border-slate-200 rounded-2xl sm:rounded-3xl resize-none focus:outline-none focus:border-indigo-500 focus:ring-4 focus:ring-indigo-500/10 text-slate-800 leading-relaxed shadow-inner"
        value={params.value}
        onChange={(e) => params.onChange(e.target.value)}
        placeholder="Chỉnh sửa văn bản tiếng Trung tại đây..."
      />
      <div className="shrink-0 flex items-center justify-end gap-2.5 sm:gap-3 pr-12 sm:pr-14 pt-0.5">
        <button
          type="button"
          onClick={params.onCancel}
          className="px-4 sm:px-5 py-2 sm:py-2.5 text-slate-600 hover:text-slate-900 font-semibold bg-slate-100 hover:bg-slate-200 rounded-xl transition cursor-pointer text-sm"
        >
          Hủy
        </button>
        <button
          type="button"
          onClick={params.onSave}
          className="px-5 sm:px-6 py-2 sm:py-2.5 bg-indigo-600 hover:bg-indigo-700 text-white font-semibold rounded-xl transition shadow-sm flex items-center gap-2 cursor-pointer text-sm"
        >
          <Sparkles className="w-4 h-4" />
          <span>Lưu &amp; Phân tích</span>
        </button>
      </div>
    </div>
  );

  const renderAudioTimeBar = (disabled: boolean) => {
    const displayElapsed = scrubTimeSec !== null ? scrubTimeSec : audioElapsedSec;
    const safeMax = Math.max(audioDurationSec, displayElapsed, 0.1);
    const progressPct = audioDurationSec > 0 ? Math.min(100, Math.max(0, (displayElapsed / safeMax) * 100)) : 0;

    const currentSentencePos = activeSentenceIndexInTimeline;
    const totalSentences = activeSentenceTimeline.length;
    const canStepBack =
      !disabled &&
      totalSentences > 0 &&
      (currentSentencePos > 0 || (currentSentencePos === 0 && (paragraphSpeaking || audioElapsedSec > 0.2)));
    const canStepForward =
      !disabled &&
      totalSentences > 1 &&
      (currentSentencePos === -1 || currentSentencePos < totalSentences - 1);
    const isPlayingActive = paragraphSpeaking && !paragraphPaused;
    const selectedSentenceGender =
      selectedSentenceSegment !== null
        ? activeSentenceTimeline[selectedSentenceSegment]?.gender || 'other'
        : 'other';

    return (
      <div
        data-audio-player-bar="true"
        className="flex flex-col gap-1.5 px-3 py-2 rounded-2xl bg-slate-50/95 backdrop-blur-xs border border-slate-200/80 shadow-xs"
      >
        {/* Thanh thời gian ở trên */}
        <div className="flex items-center gap-2.5 sm:gap-3">
          <span className="text-[11px] font-mono tabular-nums font-medium text-slate-500 w-10 text-right shrink-0 select-none">
            {formatAudioTime(displayElapsed)}
          </span>

          <div className="relative flex-1 flex items-center h-5 group">
            <div className="relative w-full h-1.5 bg-slate-200 rounded-full overflow-hidden">
              {showSentenceSegments && audioDurationSec > 0 && activeSentenceTimeline.map((entry, index) => {
                const nextStart = activeSentenceTimeline[index + 1]?.startSec ?? audioDurationSec;
                const leftPct = Math.min(100, Math.max(0, (entry.startSec / audioDurationSec) * 100));
                const widthPct = Math.min(100 - leftPct, Math.max(0, ((nextStart - entry.startSec) / audioDurationSec) * 100));
                const filledPct = selectedSentenceSegment === index
                  ? Math.min(100, Math.max(0, ((displayElapsed - entry.startSec) / (nextStart - entry.startSec)) * 100))
                  : 0;
                return (
                  <span
                    key={`${entry.rowIndex}-${entry.startSec}`}
                    className={`absolute inset-y-0 overflow-hidden border-r border-white/90 ${
                      selectedSentenceSegment === index
                        ? activeSentenceTimeline[index]?.gender === 'female'
                          ? 'bg-pink-200/90'
                          : activeSentenceTimeline[index]?.gender === 'male'
                            ? 'bg-blue-200/90'
                            : 'bg-indigo-200/90'
                        : 'bg-slate-300/90'
                    }`}
                    style={{ left: `${leftPct}%`, width: `${widthPct}%` }}
                  >
                    {selectedSentenceSegment === index && (
                      <span
                        className={`absolute inset-y-0 left-0 ${
                          activeSentenceTimeline[index]?.gender === 'female'
                            ? 'bg-pink-600'
                            : activeSentenceTimeline[index]?.gender === 'male'
                              ? 'bg-blue-600'
                              : 'bg-indigo-600'
                        }`}
                        style={{ width: `${filledPct}%` }}
                      />
                    )}
                  </span>
                );
              })}
              {showSentenceSegments && audioDurationSec > 0 && activeSentenceTimeline.map((entry, index) => {
                const nextStart = activeSentenceTimeline[index + 1]?.startSec ?? audioDurationSec;
                const leftPct = Math.min(100, Math.max(0, (entry.startSec / audioDurationSec) * 100));
                const widthPct = Math.min(100 - leftPct, Math.max(0, ((nextStart - entry.startSec) / audioDurationSec) * 100));
                return (
                  <button
                    key={`sentence-hit-${entry.rowIndex}-${entry.startSec}`}
                    type="button"
                    onClick={() => { void handlePlaySentenceSegment(index); }}
                    className="absolute inset-y-[-7px] z-20 cursor-pointer"
                    style={{ left: `${leftPct}%`, width: `${widthPct}%` }}
                    title={`Phát riêng câu ${index + 1}: ${formatAudioTime(entry.startSec)} - ${formatAudioTime(nextStart)}`}
                    aria-label={`Phát riêng câu ${index + 1}`}
                  />
                );
              })}
              <div
                className={`absolute inset-y-0 left-0 bg-indigo-600 rounded-full ${showSentenceSegments ? 'hidden' : ''}`}
                style={{ width: `${progressPct}%` }}
              />
            </div>
            <input
              type="range"
              min={0}
              max={audioDurationSec > 0 ? audioDurationSec : 1}
              step={0.1}
              value={Math.min(displayElapsed, audioDurationSec > 0 ? audioDurationSec : 1)}
              disabled={disabled || audioDurationSec <= 0 || showSentenceSegments}
              aria-label="Thanh thời gian phát âm"
              onPointerDown={() => {
                isScrubbingRef.current = true;
              }}
              onChange={(e) => {
                const val = Number(e.target.value);
                if (isScrubbingRef.current) {
                  setScrubTimeSec(val);
                } else {
                  void handleSeekParagraph(val);
                }
              }}
              onPointerUp={(e) => {
                if (isScrubbingRef.current) {
                  isScrubbingRef.current = false;
                  const val = Number((e.target as HTMLInputElement).value);
                  setScrubTimeSec(null);
                  void handleSeekParagraph(val);
                }
              }}
              onTouchEnd={(e) => {
                if (isScrubbingRef.current) {
                  isScrubbingRef.current = false;
                  const val = Number((e.target as HTMLInputElement).value);
                  setScrubTimeSec(null);
                  void handleSeekParagraph(val);
                }
              }}
              onBlur={() => {
                if (isScrubbingRef.current) {
                  isScrubbingRef.current = false;
                  const val = scrubTimeSec;
                  setScrubTimeSec(null);
                  if (val !== null) void handleSeekParagraph(val);
                }
              }}
              className="absolute inset-0 w-full h-full opacity-0 cursor-pointer disabled:cursor-not-allowed z-10"
            />
            <div
              className={`pointer-events-none absolute top-1/2 -translate-y-1/2 -translate-x-1/2 w-3 h-3 rounded-full bg-indigo-600 shadow-sm ring-2 ring-white transition-transform duration-100 group-hover:scale-125 ${showSentenceSegments ? 'hidden' : ''}`}
              style={{ left: `${progressPct}%` }}
            />
            {showSentenceSegments && selectedSentenceSegment !== null && (() => {
              const entry = activeSentenceTimeline[selectedSentenceSegment];
              const nextStart = activeSentenceTimeline[selectedSentenceSegment + 1]?.startSec ?? audioDurationSec;
              if (!entry || audioDurationSec <= 0 || nextStart <= entry.startSec) return null;
              const cursorSec = Math.min(nextStart, Math.max(entry.startSec, displayElapsed));
              return (
                <span
                  className={`pointer-events-none absolute top-1/2 -translate-y-1/2 -translate-x-1/2 w-3 h-3 rounded-full shadow-sm ring-2 ring-white z-30 ${
                    selectedSentenceGender === 'female'
                      ? 'bg-pink-600'
                      : selectedSentenceGender === 'male'
                        ? 'bg-blue-600'
                        : 'bg-indigo-600'
                  }`}
                  style={{ left: `${(cursorSec / audioDurationSec) * 100}%` }}
                />
              );
            })()}
            {showSentenceSegments && audioDurationSec > 0 && activeSentenceTimeline.slice(1).map((entry, index) => (
              <button
                key={`sentence-boundary-${entry.rowIndex}`}
                type="button"
                onClick={() => { void handlePlaySentenceSegment(index + 1); }}
                className="absolute top-1/2 -translate-y-1/2 -translate-x-1/2 w-2.5 h-4 flex items-center justify-center cursor-pointer z-10"
                style={{ left: `${(entry.startSec / audioDurationSec) * 100}%` }}
                title={`Đến câu ${index + 2} • ${formatAudioTime(entry.startSec)}`}
                aria-label={`Chuyển đến câu ${index + 2}`}
              >
                <span className="w-0.5 h-3 rounded-full bg-white shadow-[0_0_0_1px_rgba(79,70,229,0.35)]" />
              </button>
            ))}
          </div>

          <span className="text-[11px] font-mono tabular-nums font-medium text-slate-500 w-10 text-left shrink-0 select-none">
            {formatAudioTime(audioDurationSec)}
          </span>
        </div>

        {/* Hàng nút điều khiển đặt giữa bên dưới thanh thời gian: [Lùi] [Nghe / Dừng phát] [Tiến] [Lặp lại] */}
        <div className="flex items-center justify-center gap-4 sm:gap-6">
          <button
            type="button"
            onClick={() => setShowSentenceSegments((visible) => {
              if (paragraphSpeaking) stopParagraphSpeech();
              setSelectedSentenceSegment(null);
              showSentenceSegmentsRef.current = !visible;
              return !visible;
            })}
            disabled={disabled || activeSentenceTimeline.length < 2 || audioDurationSec <= 0}
            className={`w-8 h-8 rounded-full flex items-center justify-center transition cursor-pointer disabled:opacity-35 disabled:cursor-not-allowed ${
              showSentenceSegments
                ? "bg-indigo-100 text-indigo-700 ring-1 ring-indigo-300"
                : "text-slate-600 hover:text-indigo-600 hover:bg-indigo-50/80"
            }`}
            title={showSentenceSegments ? "Gộp lại thanh thời gian" : "Tách thanh thời gian theo từng câu"}
            aria-label={showSentenceSegments ? "Gộp lại thanh thời gian" : "Tách thanh thời gian theo từng câu"}
            aria-pressed={showSentenceSegments}
          >
            <Scissors className="w-4 h-4" />
          </button>
          <button
            type="button"
            onClick={handleToggleSlowReading}
            disabled={disabled || activeReaderTokens.length === 0 || (paragraphSpeaking && !paragraphPaused)}
            className={`w-8 h-8 rounded-full flex items-center justify-center transition cursor-pointer disabled:opacity-35 disabled:cursor-not-allowed ${
              isSlowReading
                ? "bg-indigo-100 text-indigo-700 ring-1 ring-indigo-300"
                : "text-slate-600 hover:text-indigo-600 hover:bg-indigo-50/80"
            }`}
            title={isSlowReading ? "Đọc chậm 0.65x đang bật (nhấn để tắt)" : "Bật đọc chậm 0.65x"}
            aria-label={isSlowReading ? "Tắt chế độ đọc chậm" : "Bật chế độ đọc chậm"}
          >
            <Snail className="w-4 h-4" />
          </button>
          <button
            type="button"
            onClick={() => { void handleStepSentence(-1); }}
            disabled={!canStepBack}
            className="w-8 h-8 rounded-full flex items-center justify-center text-slate-700 hover:text-indigo-600 hover:bg-indigo-50/80 transition cursor-pointer disabled:opacity-35 disabled:cursor-not-allowed disabled:hover:bg-transparent disabled:hover:text-slate-700"
            title="Lùi về đoạn trước"
            aria-label="Lùi về đoạn trước"
          >
            <SkipBack className="w-4 h-4 fill-current" />
          </button>

          <button
            type="button"
            onClick={handleSpeakFullParagraph}
            disabled={disabled || activeReaderTokens.length === 0}
            className={`w-9 h-9 shrink-0 rounded-full flex items-center justify-center transition shadow-2xs cursor-pointer disabled:opacity-50 ${
              isPlayingActive
                ? "bg-amber-500 hover:bg-amber-600 text-white"
                : "bg-indigo-600 hover:bg-indigo-700 text-white"
            }`}
            title={
              isPlayingActive
                ? "Tạm dừng phát"
                : paragraphSpeaking && paragraphPaused
                ? "Tiếp tục phát"
                : "Nghe phát toàn bài"
            }
            aria-label={
              isPlayingActive
                ? "Tạm dừng phát"
                : paragraphSpeaking && paragraphPaused
                ? "Tiếp tục phát"
                : "Nghe phát"
            }
          >
            {isPlayingActive ? (
              <Pause className="w-4 h-4 fill-current" />
            ) : (
              <Play className="w-4 h-4 fill-current ml-0.5" />
            )}
          </button>

          <button
            type="button"
            onClick={() => { void handleStepSentence(1); }}
            disabled={!canStepForward}
            className="w-8 h-8 rounded-full flex items-center justify-center text-slate-700 hover:text-indigo-600 hover:bg-indigo-50/80 transition cursor-pointer disabled:opacity-35 disabled:cursor-not-allowed disabled:hover:bg-transparent disabled:hover:text-slate-700"
            title="Tiến tới đoạn tiếp theo"
            aria-label="Tiến tới đoạn tiếp theo"
          >
            <SkipForward className="w-4 h-4 fill-current" />
          </button>

          <button
            type="button"
            onClick={() => setIsLoopingParagraph(!isLoopingParagraph)}
            disabled={disabled || activeReaderTokens.length === 0}
            className={`w-8 h-8 rounded-full flex items-center justify-center transition cursor-pointer disabled:opacity-35 disabled:cursor-not-allowed ${
              isLoopingParagraph
                ? "bg-indigo-100 text-indigo-700 ring-1 ring-indigo-300"
                : "text-slate-600 hover:text-indigo-600 hover:bg-indigo-50/80"
            }`}
            title={isLoopingParagraph ? "Đang bật lặp lại (Nhấp để tắt)" : "Lặp lại đoạn văn"}
            aria-label={isLoopingParagraph ? "Đang bật lặp lại" : "Lặp lại đoạn văn"}
          >
            <Repeat className="w-4 h-4" />
          </button>
        </div>
      </div>
    );
  };

  // Check if a specific word is saved
  const isWordSaved = (token: Token) => {
    return savedWords.some(w => w.text === token.text);
  };

  // Toggle saving a vocab
  const handleToggleSaveWord = (token: Token) => {
    if (token.type !== "word") return;
    
    const exists = savedWords.some(w => w.text === token.text);
    if (exists) {
      setConfirmAction({
        title: "Xác nhận bỏ lưu",
        message: "Bạn có chắc chắn muốn bỏ lưu từ này khỏi danh sách?",
        onConfirm: () => {
          setSavedWords(prev => {
            const removed = prev.filter(w => w.text === token.text);
            appendTombstoneIds("deleted_word_ids", [
              token.text,
              ...removed.map(w => w.id)
            ]);
            const updated = prev.filter(w => w.text !== token.text);
            localStorage.setItem("saved_chinese_words", JSON.stringify(updated));
            return updated;
          });
        }
      });
      return;
    }

    setSavedWords(prev => {
      let updated: SavedWord[];
      if (exists) {
        // Fallback for types
        updated = prev;
      } else {
        // Find if dictionary has this latest token
        const savedDictStr = localStorage.getItem("custom_chinese_dictionary") || "{}";
        let latestDict: Record<string, Partial<Token>> = {};
        try { latestDict = JSON.parse(savedDictStr); } catch (_) {}
        const customEntry = latestDict[token.text];
        
        const newSavedWord: SavedWord = {
          id: `saved-${Date.now()}-${token.text}`,
          text: token.text,
          pinyin: customEntry?.pinyin || token.pinyin || "",
          translation: customEntry?.translation || token.translation || "Chưa có nghĩa dịch",
          partOfSpeech: customEntry?.partOfSpeech || token.partOfSpeech,
          hskLevel: customEntry?.hskLevel || token.hskLevel || getHskLevel(token.text),
          example: customEntry?.example || token.example,
          savedAt: Date.now(),
          isKnown: false
        };
        removeTombstoneIds("deleted_word_ids", [token.text]);
        updated = [newSavedWord, ...prev];
      }
      localStorage.setItem("saved_chinese_words", JSON.stringify(updated));
      return updated;
    });
  };

  const handleMarkKnown = (token: Token) => {
    if (token.type !== "word") return;
    
    setSavedWords(prev => {
      const existingIdx = prev.findIndex(w => w.text === token.text);
      let updated: SavedWord[];
      if (existingIdx >= 0) {
        updated = [...prev];
        updated[existingIdx] = { ...updated[existingIdx], isKnown: !updated[existingIdx].isKnown, lastModified: Date.now() };
      } else {
        const savedDictStr = localStorage.getItem("custom_chinese_dictionary") || "{}";
        let latestDict: Record<string, Partial<Token>> = {};
        try { latestDict = JSON.parse(savedDictStr); } catch (_) {}
        const customEntry = latestDict[token.text];
        
        const newSavedWord: SavedWord = {
          id: `saved-${Date.now()}-${token.text}`,
          text: token.text,
          pinyin: customEntry?.pinyin || token.pinyin || "",
          translation: customEntry?.translation || token.translation || "Chưa có nghĩa dịch",
          partOfSpeech: customEntry?.partOfSpeech || token.partOfSpeech,
          hskLevel: customEntry?.hskLevel || token.hskLevel || getHskLevel(token.text),
          example: customEntry?.example || token.example,
          savedAt: Date.now(),
          isKnown: true
        };
        removeTombstoneIds("deleted_word_ids", [token.text]);
        updated = [newSavedWord, ...prev];
      }
      localStorage.setItem("saved_chinese_words", JSON.stringify(updated));
      return updated;
    });
  };

  const handleRemoveSavedWord = (id: string | string[]) => {
    setConfirmAction({
      title: "Xác nhận xóa",
      message: Array.isArray(id) ? `Bạn có chắc chắn muốn xóa ${id.length} từ này khỏi danh sách?` : "Bạn có chắc chắn muốn xóa từ này khỏi danh sách?",
      onConfirm: () => {
        setSavedWords(prev => {
          const targetIdSet = new Set(Array.isArray(id) ? id : [id]);
          const removedItems = prev.filter(w => targetIdSet.has(w.id));
          const updated = prev.filter(w => !targetIdSet.has(w.id));
          localStorage.setItem("saved_chinese_words", JSON.stringify(updated));
          
          appendTombstoneIds("deleted_word_ids", [
            ...Array.from(targetIdSet),
            ...removedItems.map(w => w.text)
          ]);
          
          return updated;
        });
      }
    });
  };

  const missingWords = React.useMemo(() => {
    // Determine if a part of speech indicates a proper noun, person name, or number
    const isExcludedWord = (text: string, pos?: string) => {
      // Exclude if text is strictly numbers
      if (/^\d+$/.test(text)) return true;
      // Exclude if text does not contain any Chinese characters
      if (!/[\u4e00-\u9fa5]/.test(text)) return true;
      
      if (!pos) return false;
      const lowerPos = pos.toLowerCase();
      // Exclude proper nouns and numbers (m = numeral)
      return (
        lowerPos === 'nr' || 
        lowerPos === 'm' || 
        lowerPos.includes("tên riêng") || 
        lowerPos.includes("proper noun") || 
        lowerPos.includes("đại từ nhân xưng") ||
        lowerPos.includes("số") ||
        lowerPos.includes("số từ")
      );
    };

    const isMissing = (text: string) => {
      return !customDict[text] || !customDict[text].translation || customDict[text].translation === "(Chưa cấp nghĩa)";
    };

    const missingFromTokens = [...tokens, ...lessonTokens].filter(
      (t) => t.type === "word" && isMissing(t.text) && !isExcludedWord(t.text, t.partOfSpeech)
    );

    const missingFromSaved = savedWords.filter(
      (sw) => isMissing(sw.text) && !isExcludedWord(sw.text, sw.partOfSpeech)
    ).map(sw => ({
      type: "word" as const,
      text: sw.text,
      pinyin: sw.pinyin || "?",
      translation: sw.translation,
      partOfSpeech: sw.partOfSpeech,
      hskLevel: sw.hskLevel,
    }));

    const unique = new Map<string, Token>();
    missingFromTokens.forEach((t) => unique.set(t.text, t));
    missingFromSaved.forEach((t) => unique.set(t.text, t));
    
    return Array.from(unique.values());
  }, [tokens, lessonTokens, customDict, savedWords]);

  useEffect(() => {
    if (missingWords.length > 0) {
      setHistoricalMissingWords(prev => {
        let changed = false;
        const newMap = new Map<string, Token>();
        prev.forEach(t => newMap.set(t.text, t));
        missingWords.forEach(t => {
          if (!newMap.has(t.text)) {
            newMap.set(t.text, t);
            changed = true;
          }
        });
        if (changed) {
          const updated = Array.from(newMap.values());
          localStorage.setItem("historical_missing_words", JSON.stringify(updated));
          return updated;
        }
        return prev;
      });
    }
  }, [missingWords]);

  useEffect(() => {
    const savedValidSet = new Set(
      savedWords.filter(w => isValidTranslation(w.translation)).map(w => w.text)
    );
    setHistoricalMissingWords(prev => {
      const next = prev.filter(t => {
        // Also clean up any historical garbage that doesn't contain Chinese characters
        if (!/[\u4e00-\u9fa5]/.test(t.text)) return false;
        if (savedValidSet.has(t.text)) return false;
        return !isValidTranslation(customDict[t.text]?.translation);
      });
      if (next.length !== prev.length) {
        localStorage.setItem("historical_missing_words", JSON.stringify(next));
        return next;
      }
      return prev;
    });
  }, [customDict, savedWords]);

  // Cache fetched tokens into the opened saved lesson ONLY if they match that lesson's text
  useEffect(() => {
    if (lessonTokens.length > 0 && viewingLessonId && !isLessonLoading) {
      const tokensZh = normalizeChineseForMatch(lessonTokens.map(t => t.text).join(''));
      setSavedLessons(prev => {
        const targetLesson = prev.find(l => l.id === viewingLessonId);
        if (!targetLesson) return prev;
        const lessonZh = normalizeChineseForMatch(targetLesson.text);
        if (!lessonZh || tokensZh !== lessonZh) return prev;

        const existingTokensZh = targetLesson.tokens && targetLesson.tokens.length > 0
          ? normalizeChineseForMatch(targetLesson.tokens.map(t => t.text).join(''))
          : '';
        if (!targetLesson.tokens || targetLesson.tokens.length === 0 || existingTokensZh !== lessonZh) {
          const updated = prev.map(l => 
            l.id === viewingLessonId ? { ...l, tokens: lessonTokens } : l
          );
          localStorage.setItem("saved_chinese_lessons", JSON.stringify(updated));
          return updated;
        }
        return prev;
      });
    }
  }, [lessonTokens, viewingLessonId, isLessonLoading]);

  // Hủy đọc và xóa trạng thái phát âm khi chuyển bài hoặc chuyển tab
  useEffect(() => {
    stopParagraphSpeech();
  }, [viewingLessonId, mainTab]);

  const handleSelectSavedWordPreview = (token: Token) => {
    if (activeToken && activeToken.text === token.text) {
      setActiveToken(null);
    } else {
      const savedMatch = savedWords.find(w => w.text === token.text);
      const enrichedToken = mergeTokenWithDictionaries(token, savedMatch, customDict[token.text]);
      setActiveToken(enrichedToken);
      if (enrichedToken && enrichedToken.type === "word") {
        speakMandarin(enrichedToken.text, 1.0);
      }
    }
  };

  
  const toggleMissingWordSelection = (text: string) => {
    setSelectedMissingWords(prev => prev.includes(text) ? prev.filter(t => t !== text) : [...prev, text]);
  };

  const handleMergeAndLookup = async (wordsToProcess?: string[]) => {
    const targets = wordsToProcess || selectedMissingWords;
    if (targets.length < 1) return;
    const mergedText = targets.join("");
    
    // Clear selection immediately for UX
    const partsToRemove = [...targets];
    setSelectedMissingWords(prev => prev.filter(w => !targets.includes(w)));
    setIsLookingUpMerged(true);

    try {
      const response = await fetch("/api/lookup-word", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ word: mergedText })
      });
      if (response.ok) {
        const result = await response.json();
        const canPersistLookup =
          !result.isOfflineFallback &&
          Boolean(result.translation) &&
          result.translation !== "(Chuẩn bị bổ sung nghĩa)";

        // Remove parts from historical missing
        setHistoricalMissingWords(prev => {
          const next = prev.filter(t => !partsToRemove.includes(t.text));
          try {
            localStorage.setItem("historical_missing_words", JSON.stringify(next));
          } catch {}
          return next;
        });

        if (canPersistLookup) {
          // Add to custom dictionary (never overwrite a real translation with "?")
          setCustomDict(prev => {
            const existing = prev[mergedText];
            if (
              result.translation === "?" &&
              existing?.translation &&
              existing.translation !== "?" &&
              existing.translation !== "(Chuẩn bị bổ sung nghĩa)"
            ) {
              return prev;
            }
            const next = { ...prev, [mergedText]: result };
            try {
              localStorage.setItem("custom_chinese_dictionary", JSON.stringify(next));
            } catch {}
            return next;
          });

          // Save to saved words
          setSavedWords(prev => {
            const exists = prev.some(w => w.text === mergedText);
            if (exists) return prev;
            const next = [
              ...prev,
              {
                ...result,
                id: typeof result.id === "string" && result.id ? result.id : crypto.randomUUID(),
                savedAt: typeof result.savedAt === "number" ? result.savedAt : Date.now(),
                isKnown: false,
                folderId: null
              }
            ];
            try {
              localStorage.setItem("saved_chinese_words", JSON.stringify(next));
            } catch {}
            return next;
          });
          removeTombstoneIds("deleted_word_ids", [mergedText]);
        }

        setActiveToken(result);
      }
    } catch (e) {
      console.warn("Tra từ ghép thất bại:", e);
    } finally {
      setIsLookingUpMerged(false);
    }
  };

  const handleBulkDeleteMissing = (wordsToProcess?: string[]) => {
    const targets = wordsToProcess || selectedMissingWords;
    if (targets.length === 0) return;
    setConfirmAction({
      title: "Xác nhận xóa",
      message: `Bạn có chắc chắn muốn xóa ${targets.length} từ đã chọn?`,
      onConfirm: () => {
         setHistoricalMissingWords(prev => {
            const next = prev.filter(t => !targets.includes(t.text));
            localStorage.setItem("historical_missing_words", JSON.stringify(next));
            return next;
         });
         setSelectedMissingWords(prev => prev.filter(w => !targets.includes(w)));
      }
    });
  };

  const syncWordPatchAcrossApp = (wordText: string, rawPatch: Partial<Token>) => {
    const cleanPatch: Partial<Token> = {
      ...(isValidPinyin(rawPatch.pinyin) ? { pinyin: rawPatch.pinyin.trim() } : {}),
      ...(isValidTranslation(rawPatch.translation) ? { translation: rawPatch.translation.trim() } : {}),
      ...(rawPatch.partOfSpeech ? { partOfSpeech: rawPatch.partOfSpeech } : {}),
      ...(rawPatch.hskLevel ? { hskLevel: rawPatch.hskLevel } : {}),
      ...(rawPatch.example ? { example: rawPatch.example } : {}),
    };
    if (Object.keys(cleanPatch).length === 0) return;

    // 1. Update active reader tokens (Home & Lessons)
    setTokens(prev => {
      let changed = false;
      const next = prev.map(t => {
        if (t.text === wordText && t.type === "word") {
          changed = true;
          return { ...t, ...cleanPatch };
        }
        return t;
      });
      return changed ? next : prev;
    });

    setLessonTokens(prev => {
      let changed = false;
      const next = prev.map(t => {
        if (t.text === wordText && t.type === "word") {
          changed = true;
          return { ...t, ...cleanPatch };
        }
        return t;
      });
      return changed ? next : prev;
    });

    // 2. Keep cached saved lesson tokens synced
    setSavedLessons(prev => {
      let anyChanged = false;
      const updated = prev.map(lesson => {
        if (!lesson.tokens || lesson.tokens.length === 0) return lesson;
        let lessonChanged = false;
        const nextToks = lesson.tokens.map(t => {
          if (t.text === wordText && t.type === "word") {
            lessonChanged = true;
            return { ...t, ...cleanPatch };
          }
          return t;
        });
        if (!lessonChanged) return lesson;
        anyChanged = true;
        return { ...lesson, tokens: nextToks };
      });
      if (anyChanged) {
        localStorage.setItem("saved_chinese_lessons", JSON.stringify(updated));
        return updated;
      }
      return prev;
    });

    // 3. Persist in customDictionary mapping
    setCustomDict(prev => {
      const existing = prev[wordText] || {};
      const synced = resolveSyncedWordData(wordText, {
        extraEntry: cleanPatch,
        customEntry: existing,
      });
      const newDict = {
        ...prev,
        [wordText]: {
          ...existing,
          ...(synced.pinyin ? { pinyin: synced.pinyin } : {}),
          ...(synced.translation ? { translation: synced.translation } : {}),
          ...(synced.partOfSpeech ? { partOfSpeech: synced.partOfSpeech } : {}),
          ...(synced.hskLevel ? { hskLevel: synced.hskLevel } : {}),
          ...(synced.example ? { example: synced.example } : {}),
        }
      };
      localStorage.setItem("custom_chinese_dictionary", JSON.stringify(newDict));
      return newDict;
    });

    // 4. Remove from historical missing words if translation is now valid
    if (cleanPatch.translation) {
      setHistoricalMissingWords(prev => {
        const exists = prev.some(t => t.text === wordText);
        if (exists) {
          const next = prev.filter(t => t.text !== wordText);
          localStorage.setItem("historical_missing_words", JSON.stringify(next));
          return next;
        }
        return prev;
      });
    }
  };

  const handleUpdateToken = (updatedToken: Token) => {
    syncWordPatchAcrossApp(updatedToken.text, updatedToken);

    // Keep active drawer token up-to-date
    if (activeToken && activeToken.text === updatedToken.text) {
      setActiveToken(updatedToken);
    }

    // Keep Saved word library updated if present
    setSavedWords(prevSaved => {
      let changed = false;
      const updatedSaved = prevSaved.map(sw => {
        if (sw.text === updatedToken.text) {
          changed = true;
          return {
            ...sw,
            pinyin: isValidPinyin(updatedToken.pinyin) ? updatedToken.pinyin : sw.pinyin,
            translation: isValidTranslation(updatedToken.translation) ? updatedToken.translation : sw.translation,
            partOfSpeech: updatedToken.partOfSpeech || sw.partOfSpeech,
            hskLevel: updatedToken.hskLevel || sw.hskLevel,
            example: updatedToken.example || sw.example,
            lastModified: Date.now(),
          };
        }
        return sw;
      });
      if (changed) {
        localStorage.setItem("saved_chinese_words", JSON.stringify(updatedSaved));
        return updatedSaved;
      }
      return prevSaved;
    });
  };

  const handleDeleteFolder = (id: string) => {
    const idsToDelete = [id, ...getFolderDescendantsSafe(id)];
    const idsToDeleteSet = new Set(idsToDelete);
    const now = Date.now();

    const updatedFolders = folders.filter(f => !idsToDeleteSet.has(f.id));
    setFolders(updatedFolders);
    localStorage.setItem("saved_chinese_folders", JSON.stringify(updatedFolders));
    appendTombstoneIds("deleted_folder_ids", idsToDelete);
    
    // Clear folderId from words that were in any of these deleted folders
    const updatedWords = savedWords.map(w => w.folderId && idsToDeleteSet.has(w.folderId) ? { ...w, folderId: null, folderUpdatedAt: now, lastModified: now } : w);
    saveWordsList(updatedWords);

    // Clear folderId from lessons that were in any of these deleted folders
    const updatedLessons = savedLessons.map(l => l.folderId && idsToDeleteSet.has(l.folderId) ? { ...l, folderId: null, updatedAt: now } : l);
    setSavedLessons(updatedLessons);
    localStorage.setItem("saved_chinese_lessons", JSON.stringify(updatedLessons));
  };

  const wordsForPractice = practiceWordId
    ? savedWords.filter(w => w.id === practiceWordId)
    : practiceFolderId === 'all' || !practiceFolderId
    ? savedWords
    : practiceFolderId === 'uncategorized'
    ? savedWords.filter(w => !w.folderId)
    : (() => {
        const folderScope = new Set([practiceFolderId, ...getFolderDescendantsSafe(practiceFolderId)]);
        return savedWords.filter(w => w.folderId ? folderScope.has(w.folderId) : false);
      })();

  const dueReviewCount = React.useMemo(() => {
    const now = Date.now();
    return savedWords.filter(w => !w.isKnown && !w.isSuspended && (!w.nextReviewDateZhVi || w.nextReviewDateZhVi <= now)).length;
  }, [savedWords]);

  const isSyncingNow = syncStatus === 'pushing' || syncStatus === 'pulling';
  const totalSyncUnits = syncWordCount + syncLessonCount;
  const completedSyncUnits =
    Math.min(syncProgress, syncWordCount) + Math.min(syncLessonProgress, syncLessonCount);
  const syncCompletionPercent =
    syncStatus === 'success_push' || syncStatus === 'success_pull'
      ? 100
      : totalSyncUnits > 0
        ? Math.min(99, Math.round((completedSyncUnits / totalSyncUnits) * 100))
        : 0;
  const syncRemainingEtaSec =
    isSyncingNow && syncCompletionPercent >= 5 && syncCompletionPercent < 100 && syncElapsedSec >= 0.4
      ? Math.max(0.2, (syncElapsedSec * (100 - syncCompletionPercent)) / syncCompletionPercent)
      : null;

  return (
    <div className={`bg-slate-50 text-slate-800 flex flex-col font-sans ${mainTab === 'vocabulary' || mainTab === 'practice' || mainTab === 'chat' || mainTab === 'notebook' || isCurrentlyInListeningRoom || isCurrentlyInReaderLayout ? 'fixed inset-0 overflow-hidden' : 'min-h-[100dvh]'}`} id="interactive-app-root">
      
      {/* Harmonized Top Header with Desktop Navigation (3-Zone Top Bar Contract) */}
      <header className="shrink-0 bg-white/95 backdrop-blur-md border-b border-slate-200/80 px-3 sm:px-6 md:px-8 h-12 sm:h-14 flex items-center justify-between gap-4 lg:gap-8 sticky top-0 z-50 shadow-2xs" id="app-header">
        {/* Zone 1: Brand Title */}
        <button
          type="button"
          onClick={() => {
            resetHomeToDefaultPassage();
            setMainTab('home');
          }}
          className="flex items-center gap-2.5 shrink-0 cursor-pointer group text-left"
        >
          <div className="w-8 h-8 sm:w-9 sm:h-9 bg-indigo-600 rounded-xl flex items-center justify-center text-white font-bold text-base sm:text-lg shadow-sm shadow-indigo-600/20 group-hover:bg-indigo-700 transition-colors">
            H
          </div>
          <span className="text-sm sm:text-base lg:text-lg font-extrabold text-slate-900 tracking-tight whitespace-nowrap">
            HAOHSK
          </span>
        </button>

        {/* Zone 3: Account & Anki-Style Offline-first Delta Cloud Sync */}
        <div className="flex items-center gap-2 shrink-0">
          <SyncNavButton
            isSignedIn={Boolean(currentUser)}
            isOnline={isOnline}
            isSyncing={isSyncingNow || Boolean(dexieProgress && (dexieProgress.phase === 'pushing' || dexieProgress.phase === 'pulling' || dexieProgress.phase === 'merging'))}
            pendingCount={pendingSyncCount}
            lastSyncedAt={dexieLastSyncedAt}
            progress={dexieProgress}
            error={syncError}
            onSyncClick={() => {
              void handleAnkiSyncNow();
            }}
            onSignInClick={() => setMainTab('account')}
          />
          {mainTab === 'account' && (
            <button
              type="button"
              onClick={() => setMainTab('account')}
              className="flex items-center gap-2 px-2.5 sm:px-3 py-1.5 rounded-xl text-xs sm:text-sm font-semibold border border-indigo-200 bg-indigo-50 text-indigo-700 transition-all cursor-pointer whitespace-nowrap shrink-0"
              title="Tài khoản & Đồng bộ Cloud kiểu Anki"
            >
              {currentUser?.photoURL ? (
                <img src={currentUser.photoURL} alt="Avatar" referrerPolicy="no-referrer" className="w-5 h-5 rounded-full object-cover" />
              ) : (
                <UserIcon className="w-4 h-4 text-slate-600" />
              )}
              <span className="hidden sm:inline truncate max-w-[110px]">
                {currentUser?.displayName ? currentUser.displayName.split(' ')[0] : 'Tài khoản'}
              </span>
            </button>
          )}
        </div>
      </header>

      {/* Main Container Layout */}
      <div className={`flex-1 w-full mx-auto flex flex-col ${
        isCurrentlyInListeningRoom
          ? (isEffectiveNavVisible ? 'gap-2 sm:gap-2.5 max-w-[1920px] px-2 sm:px-6 pt-1.5 sm:pt-2 pb-[68px] sm:pb-[76px] flex-1 min-h-0' : 'gap-2 sm:gap-2.5 max-w-[1920px] px-2 sm:px-6 pt-1.5 sm:pt-2 pb-2 sm:pb-3 flex-1 min-h-0')
          : mainTab === 'chat' || mainTab === 'notebook' || mainTab === 'vocabulary' || mainTab === 'practice'
          ? (isEffectiveNavVisible ? 'gap-2.5 sm:gap-4 max-w-[1920px] px-2.5 sm:px-6 pt-2 pb-[68px] sm:pb-[76px] flex-1 min-h-0 overflow-hidden' : 'gap-2.5 sm:gap-4 max-w-[1920px] px-2.5 sm:px-6 pt-2 pb-2 sm:pb-4 flex-1 min-h-0 overflow-hidden')
          : isCurrentlyInReaderLayout
          ? (isEffectiveNavVisible ? 'gap-1.5 sm:gap-2 max-w-[1920px] px-2.5 sm:px-6 pt-2 pb-[68px] sm:pb-[76px] flex-1 min-h-0 overflow-hidden' : 'gap-1.5 sm:gap-2 max-w-[1920px] px-2.5 sm:px-6 pt-2 pb-4 sm:pb-5 flex-1 min-h-0 overflow-hidden')
          : 'gap-2.5 sm:gap-4 max-w-[1920px] px-3 sm:px-6 pt-2 pb-20 sm:pb-24'
      }`}>
        
        {mainTab === 'home' && (
          <div className={`w-full ${studyMode === "listening_room" ? "space-y-2 flex-1 flex flex-col min-h-0" : isCurrentlyInReaderLayout ? "shrink-0 space-y-1.5" : "space-y-2.5 sm:space-y-3.5"}`}>
            {/* Header sub-tabs: Phân tích văn bản vs Phòng luyện nghe + Nút thu gọn/mở rộng khung nhập */}
            <div className="flex items-center justify-between gap-2 bg-white rounded-2xl p-1.5 border border-slate-200/80 shadow-2xs flex-wrap">
              <div className="grid grid-cols-2 sm:flex items-center gap-1 sm:gap-1.5 w-full sm:w-auto">
                <button
                  type="button"
                  onClick={() => setStudyMode("reader")}
                  className={`flex items-center justify-center gap-1.5 px-3 sm:px-4 py-2 rounded-xl text-xs sm:text-sm font-bold transition-all cursor-pointer whitespace-nowrap ${
                    studyMode === "reader"
                      ? "bg-indigo-600 text-white shadow-sm shadow-indigo-600/20"
                      : "text-slate-600 hover:bg-slate-100 hover:text-slate-900"
                  }`}
                >
                  <ScanText className="w-3.5 h-3.5 sm:w-4 sm:h-4 shrink-0" />
                  <span className="truncate">Phân tích & Đọc</span>
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setStudyMode("listening_room");
                    setTimeout(() => {
                      document.getElementById('listening-room-audacity-section')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
                    }, 100);
                  }}
                  className={`flex items-center justify-center gap-1.5 px-3 sm:px-4 py-2 rounded-xl text-xs sm:text-sm font-bold transition-all cursor-pointer whitespace-nowrap ${
                    studyMode === "listening_room"
                      ? "bg-indigo-600 text-white shadow-sm shadow-indigo-600/20"
                      : "text-slate-600 hover:bg-slate-100 hover:text-slate-900"
                  }`}
                >
                  <Headphones className="w-3.5 h-3.5 sm:w-4 sm:h-4 shrink-0" />
                  <span className="truncate">Phòng luyện nghe</span>
                </button>
              </div>

              {studyMode === "reader" && !isFullscreen && (
                <button
                  type="button"
                  onClick={() => setIsInputExpanded(prev => !prev)}
                  className={`w-full sm:w-auto flex items-center justify-center gap-1.5 px-3 py-1.5 rounded-xl text-xs font-semibold border transition cursor-pointer whitespace-nowrap ${
                    isInputExpanded
                      ? "bg-indigo-50 border-indigo-200 text-indigo-700"
                      : "bg-slate-100 hover:bg-slate-200/70 border-slate-200 text-slate-700"
                  }`}
                >
                  {isInputExpanded ? (
                    <>
                      <ChevronDown className="w-3.5 h-3.5 rotate-180 transition-transform" />
                      <span>Thu gọn khung nhập văn bản</span>
                    </>
                  ) : (
                    <>
                      <PlusCircle className="w-3.5 h-3.5 text-indigo-600" />
                      <span>Nhập / Tải văn bản mới</span>
                    </>
                  )}
                </button>
              )}
            </div>

            {studyMode === "listening_room" ? (() => {
              const activeLessonText = customText.trim() ? customText : selectedLesson.text;
              const activeLessonTitle = selectedLesson.title && selectedLesson.title !== "Văn bản tự nhập"
                ? selectedLesson.title
                : "Đoạn văn bài học";
              const activeLessonTokens = tokens.length > 0
                ? tokens
                : (selectedLesson.id === SAMPLE_LESSONS[0].id && !customText.trim() ? defaultLessonTokensRef.current : []);
              return (
              <div id="listening-room-audacity-section" className="w-full flex-1 flex flex-col min-h-0 animate-in fade-in slide-in-from-bottom-2 duration-300">
                <AudacityAudioPlayer 
                  lessonText={activeLessonText}
                  lessonTokens={activeLessonTokens}
                  isLoadingLesson={isLoading && activeLessonTokens.length === 0}
                  lessonTitle={activeLessonTitle}
                  initialTrackName={`Track 1 - ${activeLessonTitle}`}
                  selectedVoice={selectedVoice?.toLowerCase().includes('yunxi') ? 'zh-CN-YunxiNeural' : 'zh-CN-XiaoxiaoNeural'}
                  selectedVoiceName={selectedVoice?.toLowerCase().includes('yunxi') ? '云希 Online (Natural) - Chinese (Mandarin, Simplified)' : '晓晓 Online (Natural) - Chinese (Mandarin, Simplified)'}
                  selectedVoiceGender={selectedVoice?.toLowerCase().includes('yunxi') ? 'Nam' : 'Nữ'}
                  availableVoices={[
                    {
                      id: 'zh-CN-XiaoxiaoNeural',
                      name: '晓晓 Online (Natural) - Chinese (Mandarin, Simplified)',
                      uri: 'zh-CN-XiaoxiaoNeural',
                      gender: 'Nữ'
                    },
                    {
                      id: 'zh-CN-YunxiNeural',
                      name: '云希 Online (Natural) - Chinese (Mandarin, Simplified)',
                      uri: 'zh-CN-YunxiNeural',
                      gender: 'Nam'
                    }
                  ]}
                  onVoiceChange={(newUri) => {
                    setSelectedVoice(newUri);
                    setGlobalVoiceURI(newUri);
                  }}
                  onMaximizeChange={setIsListeningRoomMaximized}
                  onBackToReader={() => setStudyMode("reader")}
                  onClose={() => setStudyMode("reader")}
                  savedWords={savedWords}
                  customDict={customDict}
                  mispronouncedWords={mispronouncedWords}
                  onOpenRadicalBreakdown={handleOpenRadicalBreakdown}
                  onCloseRadicalBreakdown={() => setIsRadicalModalOpen(false)}
                  onToggleSave={handleToggleSaveWord}
                  onMarkKnown={handleMarkKnown}
                />
              </div>
              );
            })() : (
              <>
                {/* Top Side: Collapsible Input Area (only rendered when open so collapsed reader leaves clean centered title band) */}
                {!isFullscreen && (tokens.length === 0 || isInputExpanded) && (
                  <div className="w-full">
                    <div className="bg-white rounded-3xl p-4 sm:p-5 border border-slate-200/80 shadow-xs space-y-3.5 animate-in fade-in duration-200">
                      <div className="flex items-center justify-between border-b border-slate-100 pb-2.5">
                        <div className="flex items-center gap-2">
                          <ScanText className="w-4 h-4 text-indigo-600" />
                          <h2 className="text-sm sm:text-base font-bold text-slate-800">Nhập hoặc tải tài liệu tiếng Trung</h2>
                        </div>
                        {tokens.length > 0 && (
                          <button
                            type="button"
                            onClick={() => setIsInputExpanded(false)}
                            className="text-xs text-slate-600 hover:text-slate-900 px-2.5 py-1 rounded-lg bg-slate-100 hover:bg-slate-200/80 transition cursor-pointer flex items-center gap-1 font-semibold"
                          >
                            <X className="w-3.5 h-3.5" />
                            <span>Thu gọn</span>
                          </button>
                        )}
                      </div>

                      {/* Selector Tabs */}
                      <div className="grid grid-cols-2 gap-1.5 p-1 bg-slate-100 rounded-xl text-xs sm:text-sm font-semibold text-slate-600">
                        <button
                          type="button"
                          onClick={() => setInputSourceTab("paste")}
                          className={`py-2 px-3 rounded-lg transition-all duration-150 flex items-center justify-center gap-1.5 cursor-pointer ${
                            inputSourceTab === "paste"
                              ? "bg-white text-indigo-700 shadow-2xs border border-slate-200/60 font-bold"
                              : "hover:text-slate-900"
                          }`}
                          id="tab-paste-text"
                        >
                          <FileText className="w-3.5 h-3.5" />
                          <span>Dán văn bản</span>
                        </button>
                        <button
                          type="button"
                          onClick={() => setInputSourceTab("file")}
                          className={`py-2 px-3 rounded-lg transition-all duration-150 flex items-center justify-center gap-1.5 cursor-pointer ${
                            inputSourceTab === "file"
                              ? "bg-white text-indigo-700 shadow-2xs border border-slate-200/60 font-bold"
                              : "hover:text-slate-900"
                          }`}
                          id="tab-upload-file"
                        >
                          <Upload className="w-3.5 h-3.5" />
                          <span>Tải tệp tài liệu</span>
                        </button>
                      </div>

                      {inputSourceTab === "paste" ? (
                        <div className="space-y-3">
                          <form onSubmit={handleAnalyzeCustomText} className="space-y-2.5">
                            <textarea
                              value={customText}
                              onChange={(e) => setCustomText(e.target.value)}
                              placeholder="Nhập hoặc dán văn bản chữ Hán tại đây... (Ví dụ: 今天天气很好，我想去公园跑步。)"
                              rows={3}
                              className="w-full p-3.5 rounded-2xl bg-slate-50 text-slate-800 placeholder-slate-400 border border-slate-200 focus:outline-none focus:ring-2 focus:ring-indigo-500/20 focus:border-indigo-500 text-sm transition-all resize-none"
                              id="custom-text-textarea"
                            />
                            <button
                              type="submit"
                              disabled={isLoading || !customText.trim()}
                              className="w-full py-2.5 sm:py-3 bg-indigo-600 hover:bg-indigo-700 disabled:bg-slate-200 disabled:text-slate-400 text-white font-bold rounded-xl text-xs sm:text-sm shadow-sm shadow-indigo-600/15 active:scale-99 transition flex items-center justify-center gap-2 cursor-pointer"
                              id="btn-submit-custom-text"
                            >
                              <Sparkles className="w-4 h-4" />
                              <span>Phân tích văn bản</span>
                            </button>
                          </form>
                        </div>
                      ) : (
                        <div className="space-y-2.5">
                          <p className="text-xs text-slate-500">
                            Kéo thả tài liệu tiếng Trung (.docx, .txt, .md, .xlsx) hoặc ảnh chụp văn bản để tách từ tự động:
                          </p>
                          <FileUploader onTextLoaded={handleFileTextLoaded} />
                        </div>
                      )}
                    </div>
                  </div>
                )}
              </>
            )}
          </div>
        )}

        {mainTab === 'home' && studyMode === 'reader' && (
          <>
        {/* Centered Passage Title Strip directly between Sub-tabs and Reading Workspace */}
        {(tokens.length > 0 || isLoading) && (
          <div className="w-full shrink-0 flex items-center justify-center px-3 py-0.5" id="reader-centered-title-bar">
            {isEditingTitle ? (
              <div className="flex items-center justify-center gap-1.5 w-full max-w-md">
                <BookOpen className="w-4 h-4 shrink-0 text-indigo-600" />
                <input
                  type="text"
                  value={editingTitleValue}
                  onChange={(e) => setEditingTitleValue(e.target.value)}
                  className="flex-1 min-w-[140px] text-sm sm:text-base font-bold text-slate-800 bg-white border-2 border-indigo-500 rounded-xl px-3 py-1 outline-none text-center"
                  autoFocus
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') handleSaveTitle();
                    if (e.key === 'Escape') setIsEditingTitle(false);
                  }}
                />
                <button onClick={handleSaveTitle} className="p-1.5 shrink-0 bg-indigo-100 text-indigo-700 hover:bg-indigo-200 rounded-lg cursor-pointer" title="Lưu tiêu đề">
                  <Check className="w-4 h-4" />
                </button>
                <button onClick={() => setIsEditingTitle(false)} className="p-1.5 shrink-0 bg-slate-100 text-slate-700 hover:bg-slate-200 rounded-lg cursor-pointer" title="Hủy">
                  <X className="w-4 h-4" />
                </button>
              </div>
            ) : (
              <div className="inline-flex items-center justify-center gap-1.5 sm:gap-2 group min-w-0 max-w-full">
                <BookOpen className="w-4 h-4 sm:w-4.5 sm:h-4.5 shrink-0 text-indigo-600" />
                <span className="text-sm sm:text-base md:text-lg font-bold truncate max-w-[240px] sm:max-w-[460px] md:max-w-[640px] text-slate-900">
                  {selectedLesson.title === "Văn bản tự nhập" ? "Bài đọc hiện tại" : selectedLesson.title}
                </span>
                <span className="text-xs font-mono hidden sm:inline tabular-nums text-slate-400 shrink-0">
                  · {tokens.filter(w => w.type === "word").length} từ
                </span>
                <button
                  type="button"
                  onClick={() => {
                    setEditingTitleValue(selectedLesson.title === "Văn bản tự nhập" ? "Bài đọc hiện tại" : selectedLesson.title);
                    setIsEditingTitle(true);
                  }}
                  className="opacity-100 sm:opacity-0 sm:group-hover:opacity-100 p-1 shrink-0 text-slate-400 hover:text-indigo-600 hover:bg-indigo-50/70 rounded-lg transition-all cursor-pointer"
                  title="Đổi tiêu đề bài học"
                >
                  <Edit2 className="w-3.5 h-3.5" />
                </button>
              </div>
            )}
          </div>
        )}

        {/* Bottom Side: Reading Area (Mục Học tập) */}
        <div className={`w-full flex-1 min-h-0 flex flex-col transition-all duration-300 ${tokens.length === 0 && !isLoading ? 'hidden' : ''}`}>
          
          {/* Main Reading Workspace Panel */}
          <div className={`bg-white border-slate-200/80 text-slate-800 shadow-xs border p-3 sm:p-4 md:p-5 relative flex flex-col gap-2.5 rounded-3xl transition-colors duration-200 ${isCurrentlyInReaderLayout ? 'flex-1 min-h-0 overflow-hidden' : ''}`} id="reading-desk">

            {/* Control banner: Single unified toolbar row (1 row on desktop & mobile) */}
            <div className="shrink-0 flex items-center justify-center flex-nowrap gap-1 sm:gap-2 border-b border-slate-100 pb-2 sm:pb-2.5 w-full overflow-x-auto no-scrollbar">
              {renderAudioTransportControls(isInlineEditing, tokens.length > 0)}

              <div className="flex items-center gap-1 sm:gap-1.5 flex-nowrap shrink-0">
                {renderDisplayToggles(isInlineEditing, true)}

                <div className="hidden sm:block w-px h-5 bg-slate-200/80 mx-0.5" />

                {/* Save Lesson Button */}
                <button
                  onClick={() => setIsSaveLessonModalOpen(true)}
                  disabled={tokens.length === 0 || isInlineEditing}
                  className="flex items-center justify-center gap-1.5 w-7 h-7 sm:w-auto sm:px-2.5 sm:py-1.5 rounded-lg sm:rounded-xl border transition disabled:opacity-50 bg-slate-100 hover:bg-slate-200/70 text-slate-700 border-slate-200 cursor-pointer sm:min-h-[36px] text-xs font-semibold whitespace-nowrap shrink-0"
                  title="Lưu vào danh sách Bài học"
                >
                  <Bookmark className="w-3.5 h-3.5 shrink-0" />
                  <span className="hidden sm:inline">Lưu bài</span>
                </button>

                {/* Edit Text Button */}
                <button
                  onClick={() => {
                    setIsInlineEditing(true);
                    setCustomText(tokens.map(t => t.text).join(''));
                    setTimeout(() => {
                      document.getElementById("inline-edit-textarea")?.focus();
                    }, 100);
                  }}
                  disabled={tokens.length === 0}
                  className={`flex items-center justify-center w-7 h-7 sm:w-auto sm:p-2 rounded-lg sm:rounded-xl border transition sm:min-w-[36px] sm:min-h-[36px] cursor-pointer shrink-0 ${
                    isInlineEditing
                      ? 'bg-indigo-50 text-indigo-700 border-indigo-200'
                      : 'bg-slate-100 hover:bg-slate-200/70 text-slate-700 border-slate-200'
                  }`}
                  title="Chỉnh sửa nội dung bài đọc"
                >
                  <Edit2 className="w-3.5 h-3.5" />
                </button>

                {/* Fullscreen Toggle */}
                <button
                  onClick={() => setIsFullscreen(!isFullscreen)}
                  className={`hidden sm:flex items-center justify-center p-2 rounded-xl border transition min-w-[36px] min-h-[36px] cursor-pointer shrink-0 ${
                    isFullscreen
                      ? 'bg-indigo-50 text-indigo-700 border-indigo-200'
                      : 'bg-slate-100 hover:bg-slate-200/70 text-slate-700 border-slate-200'
                  }`}
                  id="btn-toggle-fullscreen"
                  title={isFullscreen ? "Thu nhỏ" : "Toàn màn hình"}
                >
                  {isFullscreen ? <Minimize2 className="w-3.5 h-3.5" /> : <Maximize2 className="w-3.5 h-3.5" />}
                </button>
              </div>
            </div>

            {/* Error logs */}
            {errorMessage && (
              <div className="p-4 rounded-2xl bg-amber-50 text-amber-900 text-sm border border-amber-200 flex items-start gap-2.5">
                <BadgeAlert className="w-5 h-5 text-amber-600 flex-shrink-0" />
                <div>
                  <p className="font-bold">Không thể tải và phân tích đoạn văn</p>
                  <p className="text-xs mt-0.5 opacity-90">{errorMessage}</p>
                </div>
              </div>
            )}

            {/* Active interactive rendered reader wrapper */}
            {isInlineEditing ? (
              renderInlineTextEditor({
                textareaId: "inline-edit-textarea",
                value: customText,
                onChange: setCustomText,
                onCancel: () => setIsInlineEditing(false),
                onSave: () => {
                  setIsInlineEditing(false);
                  setSelectedLesson(prev => ({ ...prev, text: customText }));
                  handleAnalyzeText(customText);
                },
              })
            ) : (
              <div className={`flex flex-col overflow-hidden ${isCurrentlyInReaderLayout ? 'flex-1 min-h-[180px] sm:min-h-0' : ''}`}>
                <TextReader
                  tokens={tokens}
                  showPinyin={showPinyin}
                  showSentenceTranslation={showSentenceTranslation}
                  showBackground={showBackground}
                  readingFontSize={readingFontSize}
                  selectedToken={null}
                  onWordClick={() => {}}
                  isLoading={isLoading}
                  speakingCharIndex={speakingCharIndex}
                  isParagraphPlaying={paragraphSpeaking && !paragraphPaused}
                  speechPlanSegments={activeSpeechPlan}
                  onSeekToTime={handleSeekParagraph}
                  onPlaySentenceRow={(charIndex) => {
                    const index = activeSentenceTimeline.findIndex(
                      (entry) =>
                        charIndex >= entry.rowStartCharIndex &&
                        charIndex < entry.lastCharEndIndex
                    );
                    if (index >= 0) void handlePlaySentenceSegment(index);
                  }}
                  onSetPlaybackPosition={handleSetPlaybackPosition}
                  onInterruptParagraphSpeech={stopParagraphSpeech}
                  savedWords={savedWords}
                  customDict={customDict}
                  missingWords={historicalMissingWords}
                  mispronouncedWords={mispronouncedWords}
                  onOpenRadicalBreakdown={handleOpenRadicalBreakdown}
                  onCloseRadicalBreakdown={() => setIsRadicalModalOpen(false)}
                  isRadicalBreakdownOpen={isRadicalModalOpen}
                  onToggleSave={handleToggleSaveWord}
                  onMarkKnown={handleMarkKnown}
                  containerClassName={isCurrentlyInReaderLayout ? '' : 'min-h-[220px] max-h-[58vh]'}
                />
              </div>
            )}

            {/* Audio Time Bar (Pinned at bottom) */}
            {!isInlineEditing && tokens.length > 0 && (
              <div
                className={`shrink-0 relative z-20 ${
                  !isCurrentlyInReaderLayout
                    ? isEffectiveNavVisible
                      ? 'sticky bottom-[72px] sm:bottom-[82px]'
                      : 'sticky bottom-2 sm:bottom-3'
                    : ''
                }`}
              >
                {renderAudioTimeBar(false)}
              </div>
            )}
          </div>
        </div>

        </>
        )}

        {mainTab === 'lessons' && !viewingLessonId && (
          <div className="w-full h-full transition-all duration-300 flex-1 min-h-0 px-2 sm:px-0 pt-2 pb-16">
            <SavedLessonsList
                lessons={savedLessons}
                folders={sortedFolders}
                savedWords={savedWords}
                activeFolderId={activeFolderId}
                setActiveFolderId={setActiveFolderId}
                onCreateLessons={(newLessons) => {
                  const now = Date.now();
                  const created: SavedLesson[] = newLessons.map((item, idx) => ({
                    id: `lesson-${now}-${idx}-${Math.random().toString(36).slice(2, 6)}`,
                    title: item.title,
                    text: item.text,
                    folderId: item.folderId,
                    savedAt: now + idx
                  }));
                  setSavedLessons(prev => {
                    const updated = [...created, ...prev];
                    localStorage.setItem("saved_chinese_lessons", JSON.stringify(updated));
                    return updated;
                  });
                  return created;
                }}
                onEditLessonTitle={(lessonId, newTitle) => {
                  setSavedLessons(prev => {
                    const updated = prev.map(l => l.id === lessonId ? { ...l, title: newTitle, updatedAt: Date.now() } : l);
                    localStorage.setItem("saved_chinese_lessons", JSON.stringify(updated));
                    return updated;
                  });
                }}
                onOpenLesson={(lesson) => {
                  const trueText = (lesson.text && lesson.text.trim())
                    ? lesson.text
                    : (lesson.tokens && lesson.tokens.length > 0 ? lesson.tokens.map(t => t.text).join('') : '');
                  setViewingLessonId(lesson.id);
                  setLessonStudyMode("reader");
                  setIsLessonInlineEditing(false);
                  setIsLessonEditingTitle(false);
                  handleAnalyzeLessonText(trueText, lesson.tokens);
                }}
                onOpenListening={(lesson) => {
                  const trueText = (lesson.text && lesson.text.trim())
                    ? lesson.text
                    : (lesson.tokens && lesson.tokens.length > 0 ? lesson.tokens.map(t => t.text).join('') : '');
                  setViewingLessonId(lesson.id);
                  setLessonStudyMode("listening_room");
                  setIsLessonInlineEditing(false);
                  setIsLessonEditingTitle(false);
                  handleAnalyzeLessonText(trueText, lesson.tokens);
                  window.scrollTo({ top: 0, behavior: 'smooth' });
                }}
                onDeleteLesson={(lessonId) => {
                  const updated = savedLessons.filter(l => l.id !== lessonId);
                  setSavedLessons(updated);
                  localStorage.setItem("saved_chinese_lessons", JSON.stringify(updated));
                  appendTombstoneIds("deleted_lesson_ids", [lessonId]);
                }}
                onDeleteFolder={handleDeleteFolder}
                onCreateFolder={(name, parentId = null) => {
                  const newFolder = { id: crypto.randomUUID(), name, createdAt: Date.now(), parentId };
                  const updatedFolders = [...folders, newFolder];
                  setFolders(updatedFolders);
                  localStorage.setItem("saved_chinese_folders", JSON.stringify(updatedFolders));
                }}
                onUpdateFolder={(id, newName) => {
                  const updatedFolders = folders.map(f => f.id === id ? { ...f, name: newName, updatedAt: Date.now() } : f);
                  setFolders(updatedFolders);
                  localStorage.setItem("saved_chinese_folders", JSON.stringify(updatedFolders));
                }}
                onMoveFolder={(draggedId, targetId) => {
                  if (draggedId === targetId || (targetId && getFolderDescendantsSafe(draggedId).includes(targetId))) {
                    return; 
                  }
                  const updatedFolders = folders.map(f => f.id === draggedId ? { ...f, parentId: targetId, updatedAt: Date.now() } : f);
                  setFolders(updatedFolders);
                  localStorage.setItem("saved_chinese_folders", JSON.stringify(updatedFolders));
                }}
              />
          </div>
        )}

        {mainTab === 'lessons' && viewingLessonId && lessonStudyMode === 'reader' && (() => {
          const activeSavedLesson = savedLessons.find(l => l.id === viewingLessonId);
          const resolvedTitle = activeSavedLesson?.title || "Đoạn văn bài học";
          return (
            <div className="w-full flex-1 min-h-0 flex flex-col gap-1.5 sm:gap-2 transition-all duration-300">
              {/* Top Strip: Back button (left) + Centered Saved Lesson Title */}
              <div className="w-full shrink-0 flex items-center justify-between gap-2 px-1" id="lesson-centered-title-bar">
                <button 
                  onClick={() => {
                    setViewingLessonId(null);
                    setLessonStudyMode("reader");
                  }}
                  className="flex items-center gap-1.5 px-2.5 py-1.5 bg-white hover:bg-slate-100 text-slate-700 rounded-xl transition-colors font-semibold text-xs border border-slate-200 shadow-2xs cursor-pointer shrink-0"
                  title="Quay lại danh sách bài học"
                >
                  <ArrowLeft className="w-3.5 h-3.5" />
                  <span className="hidden sm:inline">Danh sách</span>
                </button>

                <div className="flex-1 min-w-0 flex items-center justify-center">
                  {isLessonEditingTitle ? (
                    <div className="flex items-center justify-center gap-1.5 w-full max-w-md">
                      <BookOpen className="w-4 h-4 shrink-0 text-indigo-600" />
                      <input
                        type="text"
                        value={lessonEditingTitleValue}
                        onChange={(e) => setLessonEditingTitleValue(e.target.value)}
                        className="flex-1 min-w-[120px] text-sm sm:text-base font-bold text-slate-800 bg-white border-2 border-indigo-500 rounded-xl px-2.5 py-1 outline-none text-center"
                        autoFocus
                        onKeyDown={(e) => {
                          if (e.key === 'Enter') handleSaveLessonTitle();
                          if (e.key === 'Escape') setIsLessonEditingTitle(false);
                        }}
                      />
                      <button onClick={handleSaveLessonTitle} className="p-1.5 shrink-0 bg-indigo-100 text-indigo-700 hover:bg-indigo-200 rounded-lg cursor-pointer" title="Lưu tiêu đề">
                        <Check className="w-4 h-4" />
                      </button>
                      <button onClick={() => setIsLessonEditingTitle(false)} className="p-1.5 shrink-0 bg-slate-100 text-slate-700 hover:bg-slate-200 rounded-lg cursor-pointer" title="Hủy">
                        <X className="w-4 h-4" />
                      </button>
                    </div>
                  ) : (
                    <div className="inline-flex items-center justify-center gap-1.5 group min-w-0 max-w-full">
                      <BookOpen className="w-4 h-4 shrink-0 text-indigo-600" />
                      <span className="text-sm sm:text-base md:text-lg font-bold truncate max-w-[190px] sm:max-w-[360px] md:max-w-[520px] text-slate-900">
                        {resolvedTitle}
                      </span>
                      <button
                        onClick={() => {
                          setLessonEditingTitleValue(resolvedTitle);
                          setIsLessonEditingTitle(true);
                        }}
                        className="opacity-100 sm:opacity-0 sm:group-hover:opacity-100 p-1 shrink-0 text-slate-400 hover:text-indigo-600 hover:bg-indigo-50/70 rounded-lg transition-all cursor-pointer"
                        title="Đổi tiêu đề bài học"
                      >
                        <Edit2 className="w-3.5 h-3.5" />
                      </button>
                    </div>
                  )}
                </div>

                <div className="hidden sm:block w-[76px] shrink-0" />
              </div>

              <div className="bg-white border-slate-200/80 text-slate-800 shadow-xs border p-3 sm:p-4 md:p-5 relative flex flex-col flex-1 min-h-0 overflow-hidden gap-2.5 rounded-3xl transition-colors duration-200" id="lesson-reading-desk">
                {/* Control banner: Single unified toolbar row (1 row on desktop & mobile) */}
                <div className="shrink-0 flex items-center justify-center flex-nowrap gap-1 sm:gap-2 border-b border-slate-100 pb-2 sm:pb-2.5 w-full overflow-x-auto no-scrollbar">
                  {renderAudioTransportControls(
                    isLessonInlineEditing,
                    lessonTokens.length > 0,
                    <button
                      onClick={() => {
                        setLessonStudyMode("listening_room");
                        window.scrollTo({ top: 0, behavior: 'smooth' });
                      }}
                      className="flex items-center justify-center gap-1.5 w-7 h-7 sm:w-auto sm:px-2.5 sm:py-1.5 bg-slate-100 hover:bg-slate-200/70 text-slate-700 border border-slate-200 rounded-lg sm:rounded-xl text-xs font-semibold transition cursor-pointer sm:min-h-[36px] whitespace-nowrap shrink-0"
                      title="Mở Phòng luyện nghe đoạn văn"
                    >
                      <Headphones className="w-3.5 h-3.5 text-indigo-600 shrink-0" />
                      <span className="hidden sm:inline">Luyện nghe</span>
                    </button>
                  )}

                  <div className="flex items-center gap-1 sm:gap-1.5 flex-nowrap shrink-0">
                    {renderDisplayToggles(isLessonInlineEditing)}

                    <div className="hidden sm:block w-px h-5 bg-slate-200/80 mx-0.5" />

                    <button
                      onClick={() => {
                        setIsLessonInlineEditing(true);
                        setLessonEditText(lessonTokens.length > 0 ? lessonTokens.map(t => t.text).join('') : (activeSavedLesson?.text || ''));
                        setTimeout(() => {
                          document.getElementById("lesson-inline-edit-textarea")?.focus();
                        }, 100);
                      }}
                      disabled={lessonTokens.length === 0 && !activeSavedLesson?.text}
                      className={`flex items-center justify-center w-7 h-7 sm:w-auto sm:p-2 rounded-lg sm:rounded-xl border transition sm:min-w-[36px] sm:min-h-[36px] cursor-pointer shrink-0 ${
                        isLessonInlineEditing
                          ? 'bg-indigo-50 text-indigo-700 border-indigo-200'
                          : 'bg-slate-100 hover:bg-slate-200/70 text-slate-700 border-slate-200'
                      }`}
                      title="Chỉnh sửa bài đọc"
                    >
                      <Edit2 className="w-3.5 h-3.5" />
                    </button>

                    <button
                      onClick={() => setIsFullscreen(!isFullscreen)}
                      className={`hidden sm:flex items-center justify-center p-2 rounded-xl border transition min-w-[36px] min-h-[36px] cursor-pointer shrink-0 ${
                        isFullscreen
                          ? 'bg-indigo-50 text-indigo-700 border-indigo-200'
                          : 'bg-slate-100 hover:bg-slate-200/70 text-slate-700 border-slate-200'
                      }`}
                      title={isFullscreen ? "Thu nhỏ" : "Toàn màn hình"}
                    >
                      {isFullscreen ? <Minimize2 className="w-3.5 h-3.5" /> : <Maximize2 className="w-3.5 h-3.5" />}
                    </button>
                  </div>
                </div>

                {lessonErrorMessage && (
                  <div className="p-4 rounded-2xl bg-amber-50 text-amber-850 text-sm border border-amber-200 flex items-start gap-2.5">
                    <BadgeAlert className="w-5 h-5 text-amber-600 flex-shrink-0" />
                    <div>
                      <p className="font-bold">Không thể tải và phân tích đoạn văn</p>
                      <p className="text-xs mt-0.5 opacity-90">{lessonErrorMessage}</p>
                    </div>
                  </div>
                )}

                {isLessonInlineEditing ? (
                  renderInlineTextEditor({
                    textareaId: "lesson-inline-edit-textarea",
                    value: lessonEditText,
                    onChange: setLessonEditText,
                    onCancel: () => setIsLessonInlineEditing(false),
                    onSave: () => {
                      setIsLessonInlineEditing(false);
                      setSavedLessons(prev => {
                        const updated = prev.map(l => l.id === viewingLessonId ? { ...l, text: lessonEditText, tokens: undefined, updatedAt: Date.now() } : l);
                        localStorage.setItem("saved_chinese_lessons", JSON.stringify(updated));
                        return updated;
                      });
                      handleAnalyzeLessonText(lessonEditText);
                    },
                  })
                ) : (
                  <div className="flex-1 min-h-[180px] sm:min-h-0 flex flex-col overflow-hidden">
                    <TextReader
                      tokens={lessonTokens}
                      showPinyin={showPinyin}
                      showSentenceTranslation={showSentenceTranslation}
                      showBackground={showBackground}
                      readingFontSize={readingFontSize}
                      selectedToken={null}
                      onWordClick={() => {}}
                      isLoading={isLessonLoading}
                      speakingCharIndex={speakingCharIndex}
                      isParagraphPlaying={paragraphSpeaking && !paragraphPaused}
                      speechPlanSegments={activeSpeechPlan}
                      onSeekToTime={handleSeekParagraph}
                      onPlaySentenceRow={(charIndex) => {
                        const index = activeSentenceTimeline.findIndex(
                          (entry) =>
                            charIndex >= entry.rowStartCharIndex &&
                            charIndex < entry.lastCharEndIndex
                        );
                        if (index >= 0) void handlePlaySentenceSegment(index);
                      }}
                      onSetPlaybackPosition={handleSetPlaybackPosition}
                      onInterruptParagraphSpeech={stopParagraphSpeech}
                      savedWords={savedWords}
                      customDict={customDict}
                      missingWords={historicalMissingWords}
                      mispronouncedWords={mispronouncedWords}
                      onOpenRadicalBreakdown={handleOpenRadicalBreakdown}
                      isRadicalBreakdownOpen={isRadicalModalOpen}
                      onToggleSave={handleToggleSaveWord}
                      onMarkKnown={handleMarkKnown}
                    />
                  </div>
                )}

                {!isLessonInlineEditing && lessonTokens.length > 0 && (
                  <div className="shrink-0 relative z-10">{renderAudioTimeBar(false)}</div>
                )}
              </div>
            </div>
          );
        })()}

        {mainTab === 'lessons' && viewingLessonId && lessonStudyMode === "listening_room" && (() => {
          const activeSavedLesson = savedLessons.find(l => l.id === viewingLessonId);
          const resolvedLessonText = (activeSavedLesson?.text && activeSavedLesson.text.trim())
            ? activeSavedLesson.text
            : (lessonTokens.length > 0 ? lessonTokens.map(t => t.text).join('') : '');
          const resolvedTitle = activeSavedLesson?.title || "Đoạn văn bài học";

          return (
            <div className="w-full flex-1 flex flex-col min-h-0 animate-in fade-in slide-in-from-bottom-2 duration-300 pb-2 space-y-2">
              <div className="flex items-center justify-between gap-2 flex-wrap shrink-0">
                <button 
                  onClick={() => {
                    setViewingLessonId(null);
                    setLessonStudyMode("reader");
                  }}
                  className="flex items-center gap-1.5 px-3 py-1.5 bg-white text-slate-600 hover:text-slate-900 hover:bg-slate-100 rounded-xl transition-colors font-semibold text-xs border border-slate-200 shadow-2xs cursor-pointer"
                >
                  <ArrowLeft className="w-3.5 h-3.5" />
                  <span>Quay lại danh sách bài học</span>
                </button>
              </div>
              <AudacityAudioPlayer 
                lessonText={resolvedLessonText} 
                lessonTokens={lessonTokens}
                isLoadingLesson={isLessonLoading || (!resolvedLessonText && syncStatus === 'pulling')}
                lessonTitle={resolvedTitle}
                initialTrackName={`Track 1 - ${resolvedTitle}`}
                selectedVoice={selectedVoice?.toLowerCase().includes('yunxi') ? 'zh-CN-YunxiNeural' : 'zh-CN-XiaoxiaoNeural'}
                selectedVoiceName={selectedVoice?.toLowerCase().includes('yunxi') ? '云希 Online (Natural) - Chinese (Mandarin, Simplified)' : '晓晓 Online (Natural) - Chinese (Mandarin, Simplified)'}
                selectedVoiceGender={selectedVoice?.toLowerCase().includes('yunxi') ? 'Nam' : 'Nữ'}
                availableVoices={[
                  {
                    id: 'zh-CN-XiaoxiaoNeural',
                    name: '晓晓 Online (Natural) - Chinese (Mandarin, Simplified)',
                    uri: 'zh-CN-XiaoxiaoNeural',
                    gender: 'Nữ'
                  },
                  {
                    id: 'zh-CN-YunxiNeural',
                    name: '云希 Online (Natural) - Chinese (Mandarin, Simplified)',
                    uri: 'zh-CN-YunxiNeural',
                    gender: 'Nam'
                  }
                ]}
                onVoiceChange={(newUri) => {
                  setSelectedVoice(newUri);
                  setGlobalVoiceURI(newUri);
                }}
                onMaximizeChange={setIsListeningRoomMaximized}
                onBackToReader={() => setLessonStudyMode("reader")}
                onClose={() => {
                  setViewingLessonId(null);
                  setLessonStudyMode("reader");
                }}
                savedWords={savedWords}
                customDict={customDict}
                mispronouncedWords={mispronouncedWords}
                onOpenRadicalBreakdown={handleOpenRadicalBreakdown}
                onToggleSave={handleToggleSaveWord}
                onMarkKnown={handleMarkKnown}
              />
            </div>
          );
        })()}

        {/* Full width row for Tabular saved words / Lexicon library */}
        <div className={`w-full h-full transition-all duration-300 flex-1 min-h-0 ${mainTab === 'vocabulary' ? 'block' : 'hidden'}`}>
          <div className="bg-white dark:bg-slate-900 rounded-3xl p-2 md:p-3 pb-1 md:pb-2 border border-slate-200/80 dark:border-slate-800 shadow-xs h-full overflow-hidden flex flex-col">
            <SavedWordsList
              onOpenRadicalBreakdown={(word) => handleOpenRadicalBreakdown(word, 'vocabulary')}
              onNavigateToPractice={(targetId, type, isSingleWord) => {
                if (isSingleWord) {
                  setPracticeWordId(targetId);
                  setPracticeFolderId(null);
                } else {
                  setPracticeFolderId(targetId);
                  setPracticeWordId(null);
                }
                setPracticeTrigger({ timestamp: Date.now(), type });
                setMainTab('practice');
              }}
              savedWords={savedWords}
              folders={sortedFolders}
              onFlashcardOpenChange={(isOpen) => {
                isFlashcardOpenRef.current = isOpen;
              }}
              onCreateFolder={(name, parentId = null) => {
                const newFolder = { id: crypto.randomUUID(), name, createdAt: Date.now(), parentId };
                const updatedFolders = [...folders, newFolder];
                setFolders(updatedFolders);
                localStorage.setItem("saved_chinese_folders", JSON.stringify(updatedFolders));
              }}
              onUpdateFolder={(id, newName) => {
                const updatedFolders = folders.map(f => f.id === id ? { ...f, name: newName, updatedAt: Date.now() } : f);
                setFolders(updatedFolders);
                localStorage.setItem("saved_chinese_folders", JSON.stringify(updatedFolders));
              }}
              onMoveFolder={(draggedId, targetId) => {
                if (draggedId === targetId || (targetId && getFolderDescendantsSafe(draggedId).includes(targetId))) {
                  return; 
                }
                const updatedFolders = folders.map(f => f.id === draggedId ? { ...f, parentId: targetId, updatedAt: Date.now() } : f);
                setFolders(updatedFolders);
                localStorage.setItem("saved_chinese_folders", JSON.stringify(updatedFolders));
              }}
              onMoveToFolder={(wordIds, folderId) => {
                const targetIdSet = new Set(wordIds);
                const now = Date.now();
                setSavedWords(prev => {
                  const updated = prev.map(w => targetIdSet.has(w.id) ? { ...w, folderId, folderUpdatedAt: now, lastModified: now } : w);
                  localStorage.setItem("saved_chinese_words", JSON.stringify(updated));
                  return updated;
                });
              }}
              onDeleteFolder={handleDeleteFolder}
              onRemoveWord={handleRemoveSavedWord}
              onToggleWordStatus={(id, isKnown, options) => {
                if (isFlashcardOpenRef.current) {
                  markPendingFlashcardManualSync();
                }
                const targetIdSet = new Set(Array.isArray(id) ? id : [id]);
                const now = Date.now();
                const shouldMoveToUncategorized = !isKnown && Boolean(options?.moveToUncategorized);
                setSavedWords(prev => {
                  const updated = prev.map(w =>
                    targetIdSet.has(w.id)
                      ? {
                          ...w,
                          isKnown,
                          isSuspended: false,
                          ...(shouldMoveToUncategorized ? { folderId: null, folderUpdatedAt: now } : {}),
                          lastModified: now,
                        }
                      : w
                  );
                  localStorage.setItem("saved_chinese_words", JSON.stringify(updated));
                  return updated;
                });
              }}
              onToggleSuspendWord={(id, isSuspended) => {
                if (isFlashcardOpenRef.current) {
                  markPendingFlashcardManualSync();
                }
                const targetIdSet = new Set(Array.isArray(id) ? id : [id]);
                const now = Date.now();
                setSavedWords(prev => {
                  const targetUnknownWords = prev.filter(w => targetIdSet.has(w.id) && !w.isKnown);
                  if (targetUnknownWords.length === 0) return prev;
                  const resolvedSuspended =
                    typeof isSuspended === 'boolean'
                      ? isSuspended
                      : targetUnknownWords.some(w => !w.isSuspended);
                  const updated = prev.map(w =>
                    targetIdSet.has(w.id) && !w.isKnown
                      ? {
                          ...w,
                          isSuspended: resolvedSuspended,
                          lastModified: now,
                        }
                      : w
                  );
                  localStorage.setItem("saved_chinese_words", JSON.stringify(updated));
                  return updated;
                });
              }}
              onUpdateWord={(id, updatedData) => {
                let targetWordText: string | null = null;
                const now = Date.now();
                setSavedWords(prev => {
                  const updated = prev.map(w => {
                    if (w.id === id) {
                      targetWordText = w.text;
                      const folderChanged = updatedData.folderId !== undefined && (updatedData.folderId ?? null) !== (w.folderId ?? null);
                      return {
                        ...w,
                        ...updatedData,
                        ...(folderChanged ? { folderUpdatedAt: updatedData.folderUpdatedAt ?? now } : {}),
                        lastModified: now,
                      };
                    }
                    return w;
                  });
                  localStorage.setItem("saved_chinese_words", JSON.stringify(updated));
                  return updated;
                });
                const existingWord = savedWords.find(w => w.id === id);
                const resolvedText = targetWordText || existingWord?.text;
                if (resolvedText) {
                  syncWordPatchAcrossApp(resolvedText, updatedData);
                }
              }}
              onReviewWord={(id, grade, mode) => {
                 markPendingFlashcardManualSync();
                 setSavedWords(prev => {
                   const updated = prev.map(w => {
                     if (w.id === id) {
                        if (mode === 'zh-vi') {
                          const sm2 = calculateSM2(grade, w.easinessFactorZhVi, w.repetitionCountZhVi, w.intervalZhVi);
                          return {
                            ...w,
                            easinessFactorZhVi: sm2.easiness,
                            repetitionCountZhVi: sm2.repetitions,
                            intervalZhVi: sm2.interval,
                            nextReviewDateZhVi: sm2.nextReviewDate,
                            lastModified: Date.now()
                          };
                        } else {
                          const sm2 = calculateSM2(grade, w.easinessFactorViZh, w.repetitionCountViZh, w.intervalViZh);
                          return {
                            ...w,
                            easinessFactorViZh: sm2.easiness,
                            repetitionCountViZh: sm2.repetitions,
                            intervalViZh: sm2.interval,
                            nextReviewDateViZh: sm2.nextReviewDate,
                            lastModified: Date.now()
                          };
                        }
                     }
                     return w;
                   });
                   // persist to local storage
                   localStorage.setItem("saved_chinese_words", JSON.stringify(updated));
                   return updated;
                 });
              }}
              onResetProgress={(folderId, mode) => {
                markPendingFlashcardManualSync();
                const now = Date.now();
                const folderScope = folderId && folderId !== 'all' && folderId !== 'uncategorized'
                  ? new Set([folderId, ...getFolderDescendantsSafe(folderId)])
                  : null;
                setSavedWords(prev => {
                  const updated = prev.map(w => {
                    const match = !folderId || folderId === 'all'
                      ? true
                      : folderId === 'uncategorized'
                        ? !w.folderId
                        : Boolean(w.folderId && folderScope?.has(w.folderId));
                    if (!match) return w;

                    const resetZhVi = !mode || mode === 'zh-vi';
                    const resetViZh = !mode || mode === 'vi-zh';
                    const nextZhReps = resetZhVi ? 0 : (w.repetitionCountZhVi || 0);
                    const nextViReps = resetViZh ? 0 : (w.repetitionCountViZh || 0);
                    return {
                      ...w,
                      isKnown: nextZhReps === 0 && nextViReps === 0 ? false : w.isKnown,
                      ...(resetZhVi ? {
                        easinessFactorZhVi: 2.5,
                        repetitionCountZhVi: 0,
                        intervalZhVi: 0,
                        nextReviewDateZhVi: 0,
                      } : {}),
                      ...(resetViZh ? {
                        easinessFactorViZh: 2.5,
                        repetitionCountViZh: 0,
                        intervalViZh: 0,
                        nextReviewDateViZh: 0,
                      } : {}),
                      lastModified: now,
                      lastResetAt: now
                    };
                  });
                  localStorage.setItem("saved_chinese_words", JSON.stringify(updated));
                  return updated;
                });
                
                // Show a brief success message
                alert("Đã thiết lập lại quá trình học!");
              }}
              onSelectWord={handleSelectSavedWordPreview}
              onAddWord={async (newWordData) => {
                let finalWordData = { ...newWordData };
                
                // Read from localStorage to ensure we have the absolute latest dictionary
                const savedDictStr = localStorage.getItem("custom_chinese_dictionary") || "{}";
                let latestDict: Record<string, Partial<Token>> = {};
                try { latestDict = JSON.parse(savedDictStr); } catch (_) {}
                
                const customEntry = latestDict[newWordData.text];
                if (customEntry) {
                   finalWordData.pinyin = finalWordData.pinyin || customEntry.pinyin;
                   finalWordData.translation = finalWordData.translation || customEntry.translation;
                   finalWordData.partOfSpeech = finalWordData.partOfSpeech || customEntry.partOfSpeech;
                }
                
                if (!finalWordData.translation || !finalWordData.pinyin || !finalWordData.hskLevel) {
                   try {
                     const response = await fetch("/api/lookup-word", {
                        method: "POST",
                        headers: { "Content-Type": "application/json" },
                        body: JSON.stringify({ word: newWordData.text })
                     });
                     if (response.ok) {
                       const data = await response.json();
                       if (data && !data.isOfflineFallback) {
                          if (!finalWordData.translation && data.translation && data.translation !== "(Chuẩn bị bổ sung nghĩa)") finalWordData.translation = data.translation;
                          if (!finalWordData.pinyin && data.pinyin && data.pinyin !== "?") finalWordData.pinyin = data.pinyin;
                          if (!finalWordData.partOfSpeech && data.partOfSpeech) finalWordData.partOfSpeech = data.partOfSpeech;
                          if (!finalWordData.hskLevel && data.hskLevel) finalWordData.hskLevel = data.hskLevel;
                          if (!finalWordData.example && data.example) finalWordData.example = data.example;
                       }
                     }
                   } catch (e) {
                     console.warn("Tra từ phụ trợ thất bại:", e);
                   }
                }
                
                if (!finalWordData.translation) finalWordData.translation = "(Chưa cấp nghĩa)";
                if (!finalWordData.pinyin) finalWordData.pinyin = "?";

                if (!isValidTranslation(latestDict[finalWordData.text]?.translation) && (isValidPinyin(finalWordData.pinyin) || isValidTranslation(finalWordData.translation))) {
                   const dictEntry: Partial<Token> = {
                     ...(isValidPinyin(finalWordData.pinyin) ? { pinyin: finalWordData.pinyin } : {}),
                     ...(isValidTranslation(finalWordData.translation) ? { translation: finalWordData.translation } : {}),
                     ...(finalWordData.partOfSpeech ? { partOfSpeech: finalWordData.partOfSpeech } : {}),
                   };
                   latestDict[finalWordData.text] = dictEntry;
                   localStorage.setItem("custom_chinese_dictionary", JSON.stringify(latestDict));
                   setCustomDict(latestDict);
                }

                removeTombstoneIds("deleted_word_ids", [finalWordData.text]);
                const now = Date.now();
                const newWord = {
                  ...finalWordData,
                  id: crypto.randomUUID(),
                  savedAt: now,
                  ...(finalWordData.folderId ? { folderUpdatedAt: now } : {}),
                  isKnown: false
                };
                setSavedWords(prev => {
                  const next = [newWord, ...prev];
                  localStorage.setItem("saved_chinese_words", JSON.stringify(next));
                  return next;
                });
                syncWordPatchAcrossApp(finalWordData.text, finalWordData);
              }}
              onAddWords={async (newWordsData) => {
                const savedDictStr = localStorage.getItem("custom_chinese_dictionary") || "{}";
                let latestDict: Record<string, Partial<Token>> = {};
                try { latestDict = JSON.parse(savedDictStr); } catch (_) {}
                let dictChanged = false;

                // Resolve or create folder hierarchy from imported folderPath columns synchronously
                const currentFolders = readStorageJson<Folder[]>("saved_chinese_folders", folders);
                const workingFolders: Folder[] = Array.isArray(currentFolders) ? [...currentFolders] : [];
                let foldersChanged = false;

                const resolveFolderPath = (rawPath?: string): string | null => {
                  if (!rawPath) return null;
                  const segments = rawPath.split(" / ").map((s) => s.trim()).filter(Boolean);
                  if (segments.length === 0) return null;
                  let parentId: string | null = null;
                  for (const segmentName of segments) {
                    const existing = workingFolders.find(
                      (f) => f.name === segmentName && (f.parentId || null) === parentId
                    );
                    if (existing) {
                      parentId = existing.id;
                    } else {
                      const created: Folder = {
                        id: crypto.randomUUID(),
                        name: segmentName,
                        createdAt: Date.now(),
                        parentId,
                      };
                      workingFolders.push(created);
                      parentId = created.id;
                      foldersChanged = true;
                    }
                  }
                  return parentId;
                };

                const processWord = async (wordData: any) => {
                  let finalWordData = { ...wordData };

                  if (!finalWordData.hskLevel) {
                    const localHsk = getHskLevel(wordData.text);
                    if (localHsk) finalWordData.hskLevel = localHsk;
                  }

                  const customEntry = latestDict[wordData.text];
                  if (customEntry) {
                    finalWordData.pinyin = finalWordData.pinyin || customEntry.pinyin;
                    finalWordData.translation = finalWordData.translation || customEntry.translation;
                    finalWordData.partOfSpeech = finalWordData.partOfSpeech || customEntry.partOfSpeech;
                    finalWordData.hskLevel = finalWordData.hskLevel || customEntry.hskLevel;
                  }

                  // Only call backend lookup when translation or pinyin is genuinely missing
                  if (!finalWordData.translation || !finalWordData.pinyin) {
                    try {
                      const response = await fetch("/api/lookup-word", {
                        method: "POST",
                        headers: { "Content-Type": "application/json" },
                        body: JSON.stringify({ word: wordData.text })
                      });
                      if (response.ok) {
                        const data = await response.json();
                        if (data && !data.isOfflineFallback) {
                          if (!finalWordData.translation && data.translation && data.translation !== "(Chuẩn bị bổ sung nghĩa)") finalWordData.translation = data.translation;
                          if (!finalWordData.pinyin && data.pinyin && data.pinyin !== "?") finalWordData.pinyin = data.pinyin;
                          if (!finalWordData.partOfSpeech && data.partOfSpeech) finalWordData.partOfSpeech = data.partOfSpeech;
                          if (!finalWordData.hskLevel && data.hskLevel) finalWordData.hskLevel = data.hskLevel;
                          if (!finalWordData.example && data.example) finalWordData.example = data.example;
                        }
                      }
                    } catch (e) {
                      console.warn("Tra từ phụ trợ thất bại:", e);
                    }
                  }

                  if (!finalWordData.translation) finalWordData.translation = "(Chưa cấp nghĩa)";
                  if (!finalWordData.pinyin) finalWordData.pinyin = "?";
                  return finalWordData;
                };

                const processedWords: any[] = [];
                const chunkSize = 5;
                for (let i = 0; i < newWordsData.length; i += chunkSize) {
                  const chunk = newWordsData.slice(i, i + chunkSize);
                  const processedChunk = await Promise.all(chunk.map(processWord));

                  for (const finalWordData of processedChunk) {
                    if (!isValidTranslation(latestDict[finalWordData.text]?.translation) && (isValidPinyin(finalWordData.pinyin) || isValidTranslation(finalWordData.translation))) {
                      latestDict[finalWordData.text] = {
                        ...(isValidPinyin(finalWordData.pinyin) ? { pinyin: finalWordData.pinyin } : {}),
                        ...(isValidTranslation(finalWordData.translation) ? { translation: finalWordData.translation } : {}),
                        ...(finalWordData.partOfSpeech ? { partOfSpeech: finalWordData.partOfSpeech } : {}),
                        ...(finalWordData.hskLevel ? { hskLevel: finalWordData.hskLevel } : {}),
                      };
                      dictChanged = true;
                    }

                    const resolvedFolderId = finalWordData.folderId || resolveFolderPath(finalWordData.folderPath);
                    const { folderPath, updateIfExists, ...cleanWordData } = finalWordData;
                    processedWords.push({
                      ...cleanWordData,
                      folderId: resolvedFolderId ?? null,
                      updateIfExists: Boolean(updateIfExists),
                    });
                  }
                }

                if (foldersChanged) {
                  localStorage.setItem("saved_chinese_folders", JSON.stringify(workingFolders));
                  setFolders(workingFolders);
                }

                if (dictChanged) {
                  localStorage.setItem("custom_chinese_dictionary", JSON.stringify(latestDict));
                  setCustomDict(latestDict);
                }

                removeTombstoneIds("deleted_word_ids", processedWords.map((w) => w.text));
                const baseNow = Date.now();
                setSavedWords(prev => {
                  const existingByText = new Map<string, number>();
                  const updated = [...prev];
                  updated.forEach((w, idx) => existingByText.set(w.text, idx));

                  const wordsToPrepend: SavedWord[] = [];
                  processedWords.forEach((item, idx) => {
                    const existingIdx = existingByText.get(item.text);
                    const { updateIfExists, ...wordFields } = item;
                    if (existingIdx !== undefined) {
                      if (updateIfExists) {
                        const existingWord = updated[existingIdx];
                        updated[existingIdx] = {
                          ...existingWord,
                          pinyin: (!existingWord.pinyin || existingWord.pinyin === "?") && wordFields.pinyin ? wordFields.pinyin : existingWord.pinyin,
                          translation: (!existingWord.translation || existingWord.translation === "(Chưa cấp nghĩa)") && wordFields.translation ? wordFields.translation : existingWord.translation,
                          partOfSpeech: existingWord.partOfSpeech || wordFields.partOfSpeech,
                          hskLevel: existingWord.hskLevel || wordFields.hskLevel,
                          folderId: wordFields.folderId !== null ? wordFields.folderId : (existingWord.folderId ?? null),
                          ...(wordFields.folderId !== null && wordFields.folderId !== (existingWord.folderId ?? null)
                            ? { folderUpdatedAt: baseNow }
                            : {}),
                          isKnown: typeof wordFields.isKnown === "boolean" ? wordFields.isKnown : existingWord.isKnown,
                          lastPracticeScore: wordFields.lastPracticeScore !== undefined ? wordFields.lastPracticeScore : existingWord.lastPracticeScore,
                          lastModified: baseNow,
                        };
                      }
                    } else {
                      wordsToPrepend.push({
                        ...wordFields,
                        id: crypto.randomUUID(),
                        savedAt: baseNow - idx,
                        ...(wordFields.folderId ? { folderUpdatedAt: baseNow - idx } : {}),
                        isKnown: Boolean(wordFields.isKnown),
                      });
                    }
                  });

                  const next = [...wordsToPrepend, ...updated];
                  localStorage.setItem("saved_chinese_words", JSON.stringify(next));
                  return next;
                });
              }}
            />
          </div>
        </div>
      
      {/* Account & Sync Tab */}
        
        {mainTab === 'notebook' && (
          <div className="w-full h-full animate-in fade-in slide-in-from-bottom-4">
            <NotebookChat 
              onSendToLearning={handleSendToLearning} 
              onSaveLesson={handleSaveLessonFromChat}
              savedWords={savedWords} 
              folders={sortedFolders} 
            />
          </div>
        )}

        {mainTab === 'chat' && (
          <div className="w-full h-full animate-in fade-in slide-in-from-bottom-4">
            <AssistantChat 
              onSendToLearning={handleSendToLearning} 
              onSaveLesson={handleSaveLessonFromChat}
              folders={sortedFolders}
            />
          </div>
        )}

        {mainTab === 'practice' && (
          <div className="w-full h-full animate-in fade-in slide-in-from-bottom-4">
            <Practice 
              allSavedWords={savedWords}
              savedWords={wordsForPractice} 
              currentLessonText={tokens.length > 0 ? tokens.map(t => t.text).join('') : (customText || selectedLesson.text)}
              currentLessonTitle={selectedLesson.title && selectedLesson.title !== "Văn bản tự nhập" ? selectedLesson.title : "Đoạn văn bài học"}
              currentVoice={selectedVoice?.toLowerCase().includes('yunxi') ? 'zh-CN-YunxiNeural' : 'zh-CN-XiaoxiaoNeural'}
              availableVoices={voices}
              onVoiceChange={(newUri) => {
                setSelectedVoice(newUri);
                setGlobalVoiceURI(newUri);
              }}
              autoGenerateTimestamp={practiceTrigger.timestamp} 
              autoGenerateType={practiceTrigger.type} 
              onBack={() => setMainTab('vocabulary')}
              onUpdateWord={(id, updatedData) => {
                markPendingFlashcardManualSync();
                setSavedWords(prev => {
                  const updated = prev.map(w => w.id === id ? { ...w, ...updatedData } : w);
                  localStorage.setItem("saved_chinese_words", JSON.stringify(updated));
                  return updated;
                });
              }} />
          </div>
        )}

        {mainTab === 'account' && (
          <div className="w-full max-w-2xl mx-auto space-y-4 sm:space-y-6 animate-in fade-in slide-in-from-bottom-4">
            <div className="bg-white rounded-2xl sm:rounded-3xl p-3.5 sm:p-6 md:p-8 border border-slate-100 shadow-sm">
              <div className="flex items-center gap-2.5 sm:gap-3 mb-3.5 sm:mb-6">
                <UserIcon className="w-5 h-5 sm:w-6 sm:h-6 text-emerald-500 shrink-0" />
                <h2 className="text-base sm:text-xl font-bold text-slate-800 truncate">Tài khoản &amp; Sao lưu</h2>
              </div>
              
              {currentUser ? (
                <div className="space-y-4 sm:space-y-6">
                  <div className="flex items-center gap-2.5 sm:gap-4 bg-slate-50 p-2.5 sm:p-4 rounded-xl sm:rounded-2xl border border-slate-100">
                    <img src={currentUser.photoURL || ""} alt="Avatar" className="w-10 h-10 sm:w-12 sm:h-12 rounded-full border-2 border-white shadow-sm shrink-0" />
                    <div className="flex-1 min-w-0">
                      <div className="font-bold text-slate-800 text-sm sm:text-lg truncate">{currentUser.displayName}</div>
                      <div className="text-slate-500 text-xs sm:text-sm truncate">{currentUser.email}</div>
                    </div>
                    <button
                      onClick={handleSwitchAccount}
                      disabled={isSigningIn}
                      className="p-2 sm:p-2.5 text-emerald-600 hover:bg-emerald-50 disabled:opacity-60 rounded-xl transition-colors shrink-0 cursor-pointer"
                      title="Đổi tài khoản"
                    >
                      {isSigningIn ? <Loader2 className="w-4 h-4 sm:w-5 sm:h-5 animate-spin" /> : <ArrowLeftRight className="w-4 h-4 sm:w-5 sm:h-5" />}
                    </button>
                    <button 
                      onClick={() => logout()}
                      className="p-2 sm:p-2.5 text-rose-500 hover:bg-rose-50 rounded-xl transition-colors shrink-0 cursor-pointer"
                      title="Đăng xuất"
                    >
                      <LogOut className="w-4 h-4 sm:w-5 sm:h-5" />
                    </button>
                  </div>

                  <div className="space-y-3 sm:space-y-4">
                    <div className="flex flex-col min-[420px]:flex-row min-[420px]:items-center justify-between gap-1.5 sm:gap-2">
                      <h3 className="font-semibold text-slate-700 text-xs sm:text-sm uppercase tracking-wider">Đồng bộ kiểu Anki (Offline-first)</h3>
                      <span className={`inline-flex items-center self-start min-[420px]:self-auto gap-1.5 text-[11px] sm:text-xs font-semibold px-2.5 py-1 rounded-full border whitespace-nowrap ${
                        !isOnline
                          ? 'bg-rose-50 text-rose-700 border-rose-200'
                          : pendingSyncCount > 0
                            ? 'bg-amber-50 text-amber-800 border-amber-200'
                            : 'bg-emerald-50 text-emerald-700 border-emerald-200'
                      }`}>
                        <Radio className={`w-3 h-3 sm:w-3.5 sm:h-3.5 shrink-0 ${!isOnline ? 'text-rose-500' : pendingSyncCount > 0 ? 'text-amber-500' : 'text-emerald-600'}`} />
                        <span>
                          {!isOnline
                            ? 'Đang mất mạng (Offline)'
                            : pendingSyncCount > 0
                              ? `${pendingSyncCount} bản ghi chờ đồng bộ`
                              : `Đã đồng bộ (${formatRelativeSyncTime(dexieLastSyncedAt)})`}
                        </span>
                      </span>
                    </div>

                    {(syncStatus === 'conflict' || deferredConflict) && (
                      <div className="p-3 sm:p-3.5 rounded-xl sm:rounded-2xl bg-amber-50 border border-amber-200 flex flex-col sm:flex-row sm:items-center justify-between gap-2.5 sm:gap-3">
                        <div className="flex items-start gap-2 text-xs sm:text-sm text-amber-800 leading-snug">
                          <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5 text-amber-600" />
                          <span>Phát hiện lệch dữ liệu giữa máy này và Cloud. Tự động đẩy đang tạm dừng để tránh ghi đè.</span>
                        </div>
                        <button
                          type="button"
                          onClick={() => setActiveConflict(deferredConflict || activeConflict)}
                          className="w-full sm:w-auto px-3.5 py-2 sm:py-1.5 bg-amber-600 hover:bg-amber-700 text-white text-xs font-bold rounded-xl transition-colors cursor-pointer shrink-0 text-center"
                        >
                          Chọn bản dữ liệu
                        </button>
                      </div>
                    )}

                    {isSyncingNow ? (
                      <div className="flex flex-col gap-2 text-xs sm:text-sm font-semibold text-blue-700 bg-blue-50 px-3 sm:px-4 py-3 rounded-xl border border-blue-200">
                        <div className="flex items-center justify-between gap-2">
                          <div className="flex items-center gap-2 min-w-0">
                            <RefreshCw className="w-4 h-4 animate-spin shrink-0 text-blue-600" />
                            <span className="truncate">
                              {dexieProgress?.message || (syncStatus === 'pushing' ? 'Đang đẩy dữ liệu lên Cloud...' : 'Đang tải dữ liệu từ Cloud...')}
                            </span>
                          </div>
                          <div className="flex items-center gap-1.5 shrink-0">
                            <span className="px-2 py-0.5 rounded-full text-[11px] sm:text-xs font-extrabold bg-blue-600 text-white tabular-nums">
                              {syncCompletionPercent}%
                            </span>
                            <button 
                              onClick={handleStopSync}
                              className="p-1 hover:bg-blue-100 rounded-full transition-colors cursor-pointer"
                              title="Dừng đồng bộ"
                            >
                              <X className="w-4 h-4" />
                            </button>
                          </div>
                        </div>

                        <div className="w-full h-2 bg-blue-100 rounded-full overflow-hidden">
                          <div
                            className="h-full bg-blue-600 rounded-full transition-all duration-200"
                            style={{ width: `${syncCompletionPercent}%` }}
                          />
                        </div>

                        <div className="flex flex-wrap items-center justify-between gap-1.5 text-[11px] sm:text-xs text-blue-700/90 font-medium">
                          <span className="tabular-nums">
                            Đã chạy: <strong>{formatSyncDuration(syncElapsedSec)}</strong>
                            {syncRemainingEtaSec !== null ? ` • Còn ~${formatSyncDuration(syncRemainingEtaSec)}` : ''}
                          </span>
                          <span className="tabular-nums">
                            Từ: {syncProgress}/{syncWordCount} • Bài: {syncLessonProgress}/{syncLessonCount}
                          </span>
                        </div>
                      </div>
                    ) : (
                      <div className="space-y-2 sm:space-y-2.5">
                        <button
                          type="button"
                          onClick={handleAnkiSyncNow}
                          className="w-full flex items-center justify-center gap-2 font-bold transition-colors px-3 sm:px-4 py-2.5 sm:py-3 rounded-xl text-xs sm:text-sm text-white bg-indigo-600 hover:bg-indigo-700 shadow-sm cursor-pointer"
                        >
                          <GitMerge className="w-4 h-4 sm:w-5 sm:h-5 shrink-0" />
                          <span>
                            Đồng bộ ngay <span className="sm:hidden">(2 chiều)</span>
                            <span className="hidden sm:inline">(Kiểm tra &amp; Đồng bộ 2 chiều)</span>
                          </span>
                        </button>
                        <div className="grid grid-cols-2 gap-2 sm:gap-2.5">
                          <button 
                            type="button"
                            onClick={handlePushToCloud}
                            className="flex items-center justify-center gap-1.5 font-semibold transition-colors px-2.5 sm:px-3.5 py-2 sm:py-2.5 rounded-xl text-blue-700 bg-blue-50 hover:bg-blue-100 border border-blue-200 text-[11px] sm:text-sm cursor-pointer whitespace-nowrap" 
                          >
                            <Upload className="w-3.5 h-3.5 sm:w-4 sm:h-4 shrink-0" />
                            <span>Tải lên Cloud<span className="hidden sm:inline"> (1 chiều)</span></span>
                          </button>
                          <button 
                            type="button"
                            onClick={handlePullFromCloud}
                            className="flex items-center justify-center gap-1.5 font-semibold transition-colors px-2.5 sm:px-3.5 py-2 sm:py-2.5 rounded-xl text-emerald-700 bg-emerald-50 hover:bg-emerald-100 border border-emerald-200 text-[11px] sm:text-sm cursor-pointer whitespace-nowrap" 
                          >
                            <Download className="w-3.5 h-3.5 sm:w-4 sm:h-4 shrink-0" />
                            <span>Tải về máy<span className="hidden sm:inline"> (1 chiều)</span></span>
                          </button>
                        </div>
                      </div>
                    )}
                    
                    {hasPendingFlashcardSync && !isSyncingNow && !syncNotice && syncStatus === 'idle' && (
                      <div className="text-xs sm:text-sm font-medium text-amber-800 bg-amber-50 px-4 py-2.5 rounded-xl border border-amber-200 flex items-center gap-2">
                        <Cloud className="w-4 h-4 shrink-0 text-amber-600" />
                        <span>Có tiến độ học Flashcard / Luyện tập mới đang lưu trên máy. Bấm <strong>Đồng bộ ngay</strong> khi bạn muốn đẩy lên Cloud.</span>
                      </div>
                    )}
                    {syncNotice && (
                      <div className="text-xs sm:text-sm font-medium text-indigo-700 bg-indigo-50 px-4 py-2.5 rounded-xl border border-indigo-200 flex items-center gap-2">
                        <Check className="w-4 h-4 shrink-0" />
                        <span>{syncNotice}</span>
                      </div>
                    )}
                    {syncStatus === 'success_push' && (
                      <div className="flex flex-col gap-1.5 text-sm font-medium text-emerald-700 bg-emerald-50 px-4 py-3 rounded-xl border border-emerald-200">
                        <div className="flex items-center justify-between gap-2 font-bold">
                          <span className="flex items-center gap-2">
                            <Cloud className="w-4 h-4 shrink-0" />
                            Hoàn thành đồng bộ lên Cloud
                          </span>
                          <span className="px-2 py-0.5 rounded-full text-xs bg-emerald-600 text-white tabular-nums">
                            100%
                          </span>
                        </div>
                        <div className="text-xs text-emerald-700/90 space-y-0.5">
                          <div>Số từ vựng: {syncWordCount} từ • Số bài học: {syncLessonCount} bài</div>
                          {lastSyncDurationSec !== null && (
                            <div className="font-semibold tabular-nums">
                              Thời gian đồng bộ: {formatSyncDuration(lastSyncDurationSec)}
                            </div>
                          )}
                        </div>
                      </div>
                    )}
                    {syncStatus === 'success_pull' && (
                      <div className="flex flex-col gap-1.5 text-sm font-medium text-emerald-700 bg-emerald-50 px-4 py-3 rounded-xl border border-emerald-200">
                        <div className="flex items-center justify-between gap-2 font-bold">
                          <span className="flex items-center gap-2">
                            <Download className="w-4 h-4 shrink-0" />
                            Hoàn thành đồng bộ từ Cloud về máy
                          </span>
                          <span className="px-2 py-0.5 rounded-full text-xs bg-emerald-600 text-white tabular-nums">
                            100%
                          </span>
                        </div>
                        <div className="text-xs text-emerald-700/90 space-y-0.5">
                          <div>Số từ vựng: {syncWordCount} từ • Số bài học: {syncLessonCount} bài</div>
                          {lastSyncDurationSec !== null && (
                            <div className="font-semibold tabular-nums">
                              Thời gian đồng bộ: {formatSyncDuration(lastSyncDurationSec)}
                            </div>
                          )}
                        </div>
                      </div>
                    )}
                    {syncError && (
                      <div className="p-3 rounded-xl bg-rose-50 border border-rose-200 text-rose-700 text-xs sm:text-sm flex items-start gap-2">
                        <AlertCircle className="w-4 h-4 shrink-0 mt-0.5 text-rose-600" />
                        <span>{syncError}</span>
                      </div>
                    )}
                    <div className="bg-slate-50 border border-slate-100 rounded-xl p-3 text-xs text-slate-600 space-y-1">
                      <div>Trên máy hiện có: <span className="font-semibold text-slate-800">{savedWords.length} từ</span> • {folders.length} thư mục • {savedLessons.length} bài học</div>
                      <div>Tombstones chống hồi sinh: <span className="font-semibold text-slate-800">{Object.keys(syncTombstones.words).length} khóa từ</span> • {Object.keys(syncTombstones.folders).length} thư mục • {Object.keys(syncTombstones.lessons).length} bài học</div>
                      {cloudStats && (
                        <div>Lần đọc Cloud gần nhất: <span className="font-semibold text-slate-800">{cloudStats.totalMerged} từ</span>{cloudStats.lessonCount !== undefined ? ` • ${cloudStats.lessonCount} bài học` : ''} ({cloudStats.chunkWords} từ trong {cloudStats.chunkDocs} gói, {cloudStats.legacySubcollectionWords + cloudStats.legacyDocWords} từ lưu trữ cũ)</div>
                      )}
                    </div>
                    {lastSyncTime && !isSyncingNow && (
                      <div className="text-center text-xs text-slate-500">
                        Đồng bộ lần cuối: {lastSyncTime.toLocaleString('vi-VN')}
                        {lastSyncDurationSec !== null && ` • Hoàn thành 100% trong ${formatSyncDuration(lastSyncDurationSec)}`}
                      </div>
                    )}
                  </div>
                </div>
              ) : (
                <div className="text-center py-8">
                  <div className="w-16 h-16 bg-emerald-50 text-emerald-500 rounded-full flex items-center justify-center mx-auto mb-4">
                    <CloudOff className="w-8 h-8" />
                  </div>
                  <h3 className="font-bold text-lg text-slate-800 mb-2">Chưa đăng nhập</h3>
                  <p className="text-slate-500 text-sm mb-6 max-w-sm mx-auto">Đăng nhập bằng tài khoản Google để có thể đồng bộ và sao lưu dữ liệu từ vựng của bạn lên Cloud.</p>
                  <label className="flex items-center justify-center gap-2 mb-4 text-sm text-slate-600 cursor-pointer select-none">
                    <input
                      type="checkbox"
                      checked={rememberLogin}
                      onChange={(e) => setRememberLoginState(e.target.checked)}
                      className="w-4 h-4 accent-emerald-600 cursor-pointer"
                    />
                    <span>Ghi nhớ đăng nhập trên thiết bị này</span>
                  </label>
                  <button 
                    type="button"
                    onClick={handleGoogleSignIn}
                    disabled={isSigningIn}
                    className="inline-flex items-center justify-center gap-2 px-6 py-3 bg-emerald-600 text-white hover:bg-emerald-700 disabled:opacity-60 font-semibold rounded-xl transition-colors shadow-sm cursor-pointer"
                  >
                    {isSigningIn && <Loader2 className="w-4 h-4 animate-spin" />}
                    <span>{isSigningIn ? 'Đang mở đăng nhập...' : 'Đăng nhập bằng Google'}</span>
                  </button>
                  {authError && (
                    <div className="mt-4 max-w-md mx-auto p-3 rounded-xl bg-rose-50 border border-rose-200 text-rose-700 text-xs sm:text-sm text-left flex items-start gap-2">
                      <AlertCircle className="w-4 h-4 shrink-0 mt-0.5 text-rose-600" />
                      <span>{authError}</span>
                    </div>
                  )}
                </div>
              )}

              <div className="mt-4 pt-4 sm:mt-6 sm:pt-6 border-t border-slate-100 space-y-2.5 sm:space-y-3">
                <h3 className="font-semibold text-slate-700 text-xs sm:text-sm uppercase tracking-wider">Sao lưu &amp; Khôi phục bằng File (.json)</h3>
                <p className="text-[11px] sm:text-xs text-slate-500 leading-relaxed">Lưu toàn bộ từ vựng, thư mục, trạng thái từ, tiến độ ôn tập và bài học thành 1 file để chuyển máy hoặc dự phòng khi hết hạn mức Cloud.</p>
                <input
                  ref={backupFileInputRef}
                  type="file"
                  accept=".json,application/json"
                  className="hidden"
                  onChange={handleImportJsonBackup}
                />
                <div className="grid grid-cols-2 gap-2 sm:gap-3">
                  <button
                    type="button"
                    onClick={handleExportJsonBackup}
                    className="flex items-center justify-center gap-1.5 font-semibold transition-colors px-2.5 sm:px-4 py-2 sm:py-2.5 rounded-xl text-slate-700 bg-slate-100 hover:bg-slate-200 border border-slate-200 cursor-pointer text-[11px] sm:text-sm whitespace-nowrap"
                  >
                    <Download className="w-3.5 h-3.5 sm:w-4 sm:h-4 shrink-0" />
                    <span>Xuất file<span className="hidden sm:inline"> sao lưu</span> (.json)</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => backupFileInputRef.current?.click()}
                    className="flex items-center justify-center gap-1.5 font-semibold transition-colors px-2.5 sm:px-4 py-2 sm:py-2.5 rounded-xl text-indigo-700 bg-indigo-50 hover:bg-indigo-100 border border-indigo-200 cursor-pointer text-[11px] sm:text-sm whitespace-nowrap"
                  >
                    <Upload className="w-3.5 h-3.5 sm:w-4 sm:h-4 shrink-0" />
                    <span>Khôi phục<span className="hidden sm:inline"> từ file</span> (.json)</span>
                  </button>
                </div>
                {hasPreSyncSnapshot && (
                  <button
                    type="button"
                    onClick={handleRestorePreSyncBackup}
                    className="w-full flex items-center justify-center gap-2 font-semibold transition-colors px-4 py-2.5 rounded-xl text-amber-800 bg-amber-50 hover:bg-amber-100 border border-amber-200 cursor-pointer text-xs sm:text-sm"
                  >
                    <HistoryIcon className="w-4 h-4" /> Khôi phục bản dự phòng ngay trước lần đồng bộ gần nhất
                  </button>
                )}
                {backupMessage && (
                  <div className="text-xs sm:text-sm text-emerald-700 bg-emerald-50 border border-emerald-200 px-3 py-2 rounded-xl flex items-center gap-2">
                    <Check className="w-4 h-4 shrink-0" />
                    <span>{backupMessage}</span>
                  </div>
                )}
              </div>
            </div>
          </div>
        )}

      
      </div>


      
  {/* Persistent Word Definition Drawer at bottom of layout */}
      <WordPopup
        token={activeToken}
        onClose={() => setActiveToken(null)}
        onToggleSave={handleToggleSaveWord}
        isSaved={activeToken ? isWordSaved(activeToken) : false}
        onUpdateToken={handleUpdateToken}
        onMarkKnown={handleMarkKnown}
        isKnown={activeToken ? savedWords.find(w => w.text === activeToken.text)?.isKnown || false : false}
        onOpenRadicalBreakdown={handleOpenRadicalBreakdown}
      />
      <ConfirmModal
        isOpen={!!confirmAction}
        title={confirmAction?.title || ""}
        message={confirmAction?.message || ""}
        onConfirm={() => {
          if (confirmAction) {
            confirmAction.onConfirm();
            setConfirmAction(null);
          }
        }}
        onCancel={() => setConfirmAction(null)}
      />

      <AnkiSyncConflictModal
        conflict={activeConflict}
        isResolving={isResolvingConflict}
        syncProgress={
          isResolvingConflict
            ? {
                percent: syncCompletionPercent,
                elapsedLabel: formatSyncDuration(syncElapsedSec),
                etaLabel: syncRemainingEtaSec !== null ? formatSyncDuration(syncRemainingEtaSec) : null,
                detailLabel: `Từ: ${syncProgress}/${syncWordCount} • Bài: ${syncLessonProgress}/${syncLessonCount}`,
              }
            : null
        }
        onResolve={handleResolveSyncConflict}
        onDismiss={() => {
          setDeferredConflict(activeConflict);
          setActiveConflict(null);
          isConflictPausedRef.current = true;
          setSyncStatus('conflict');
        }}
      />

      <OneWaySyncModal
        isOpen={Boolean(oneWaySyncMode)}
        mode={oneWaySyncMode}
        localVocabCount={savedWords.length}
        localFolderCount={folders.length}
        pendingCount={pendingSyncCount}
        cloudVocabCount={oneWayCloudSummary?.vocabCount ?? null}
        cloudFolderCount={oneWayCloudSummary?.folderCount ?? null}
        isExecuting={isExecutingOneWaySync}
        progress={dexieProgress}
        onConfirm={(mode) => {
          void handleConfirmOneWaySync(mode);
        }}
        onClose={() => {
          if (!isExecutingOneWaySync) {
            setOneWaySyncMode(null);
          }
        }}
      />

      <SaveLessonModal
        isOpen={isSaveLessonModalOpen}
        onClose={() => setIsSaveLessonModalOpen(false)}
        folders={sortedFolders}
        defaultLessonTitle={selectedLesson.title !== "Văn bản tự nhập" ? selectedLesson.title : undefined}
        onSave={(folderId, newFolderName, lessonTitle) => {
          let targetFolderId = folderId;
          
          if (newFolderName) {
            const newFolder = {
              id: `folder-${Date.now()}`,
              name: newFolderName,
              createdAt: Date.now()
            };
            const updatedFolders = [...folders, newFolder];
            setFolders(updatedFolders);
            localStorage.setItem("saved_chinese_folders", JSON.stringify(updatedFolders));
            targetFolderId = newFolder.id;
          }

          const savedText = (tokens.length > 0 ? tokens.map(t => t.text).join('') : '') || customText || selectedLesson.text;
          const savedTextZh = normalizeChineseForMatch(savedText);
          const tokensZh = tokens.length > 0 ? normalizeChineseForMatch(tokens.map(t => t.text).join('')) : '';

          const newSavedLesson = {
            id: `lesson-${Date.now()}`,
            title: lessonTitle || `Bài đọc ${new Date().toLocaleDateString('vi-VN')}`,
            text: savedText,
            folderId: targetFolderId,
            savedAt: Date.now(),
            tokens: tokens.length > 0 && tokensZh === savedTextZh ? tokens : undefined
          };

          const updatedLessons = [newSavedLesson, ...savedLessons];
          setSavedLessons(updatedLessons);
          localStorage.setItem("saved_chinese_lessons", JSON.stringify(updatedLessons));
          setIsSaveLessonModalOpen(false);
          resetHomeToDefaultPassage();
        }}
      />

      {/* Radical Breakdown Modal (Chia các bộ thủ) */}
      <RadicalBreakdownModal
        isOpen={isRadicalModalOpen}
        onClose={() => {
          setIsRadicalModalOpen(false);
          window.dispatchEvent(new CustomEvent('haochinese-word-detail-tab', {
            detail: { tab: 'vocab' }
          }));
        }}
        initialWord={radicalModalWord}
        lessonWords={radicalModalSource === 'vocabulary' ? [] : highlightedRadicalWords}
      />

      {/* Floating Assistant Button */}
      {(mainTab !== 'chat' && mainTab !== 'notebook' && !isChatWindowOpen && !isListeningRoomMaximized) && (
        <motion.button
          drag
          dragMomentum={false}
          whileDrag={{ scale: 1.1, cursor: "grabbing" }}
          onClick={() => {
            if (isDraggingRef.current) return;
            setIsChatWindowOpen(true);
          }}
          onDragStart={() => {
            isDraggingRef.current = true;
          }}
          onDragEnd={() => {
            setTimeout(() => {
              isDraggingRef.current = false;
            }, 150);
          }}
          className={`fixed right-3 sm:right-4 md:right-8 z-40 w-10 h-10 rounded-xl bg-indigo-600 hover:bg-indigo-700 flex items-center justify-center shadow-lg shadow-indigo-600/25 text-white hover:scale-105 active:scale-95 transition-all duration-300 cursor-pointer ${isEffectiveNavVisible ? 'bottom-[74px] sm:bottom-[88px]' : 'bottom-4 sm:bottom-6'}`}
          title="Mở trợ lý AI"
        >
          <Sparkles className="w-4 h-4" />
        </motion.button>
      )}

      {/* Floating Chat Window */}
      <AnimatePresence>
        {isChatWindowOpen && mainTab !== 'chat' && mainTab !== 'notebook' && !isListeningRoomMaximized && (
          <motion.div
            initial={{ opacity: 0, y: 20, scale: 0.95 }}
            animate={{ opacity: 1, y: 0, scale: 1 }}
            exit={{ opacity: 0, y: 20, scale: 0.95 }}
            transition={{ duration: 0.2 }}
            className={`fixed right-3 sm:right-4 md:right-8 z-50 w-[calc(100vw-1.5rem)] sm:w-[400px] h-[460px] sm:h-[500px] max-h-[72dvh] shadow-2xl rounded-3xl sm:rounded-[32px] overflow-hidden transition-all duration-300 ${isEffectiveNavVisible ? 'bottom-[74px] sm:bottom-[88px]' : 'bottom-4 sm:bottom-6'}`}
          >
            <AssistantChat 
              onClose={() => setIsChatWindowOpen(false)} 
              onSendToLearning={handleSendToLearning} 
              onSaveLesson={handleSaveLessonFromChat}
              folders={sortedFolders}
            />
          </motion.div>
        )}
      </AnimatePresence>

      {/* Vùng di chuột / bấm ở đáy màn hình để hiện thanh điều hướng (khi thanh nav đang ẩn và không ở trong bài học luyện đọc/nghe) */}
      {!isEffectiveNavVisible && !isInsideLessonStudy && !isListeningRoomMaximized && (
        <div className="fixed bottom-0 left-0 right-0 z-40 pointer-events-none flex items-end justify-center">
          <div
            data-bottom-nav-trigger="true"
            onMouseEnter={() => {
              if (navHoverHideTimerRef.current !== null) {
                clearTimeout(navHoverHideTimerRef.current);
                navHoverHideTimerRef.current = null;
              }
              navOpenedByHoverRef.current = true;
              setIsNavVisible(true);
            }}
            onPointerDown={(e) => {
              e.stopPropagation();
              if (navHoverHideTimerRef.current !== null) {
                clearTimeout(navHoverHideTimerRef.current);
                navHoverHideTimerRef.current = null;
              }
              navOpenedByHoverRef.current = false;
              setIsNavVisible(true);
            }}
            className="pointer-events-auto w-[78vw] max-w-[480px] h-5 sm:h-6 px-3 cursor-pointer flex items-end justify-center pb-1 group transition-all"
            title="Di chuột hoặc bấm để hiện thanh điều hướng"
          >
            <div className="w-full h-1 bg-slate-300/80 dark:bg-slate-600/80 rounded-full group-hover:bg-amber-400 group-hover:h-1.5 transition-all shadow-xs" />
          </div>
        </div>
      )}

      {/* Bottom Navigation Bar (Visible across Mobile & Desktop) */}
      <nav
        ref={bottomNavRef}
        aria-label="Điều hướng chính"
        onMouseEnter={() => {
          if (navHoverHideTimerRef.current !== null) {
            clearTimeout(navHoverHideTimerRef.current);
            navHoverHideTimerRef.current = null;
          }
        }}
        onMouseLeave={() => {
          if (!isHomeReaderPinned && navOpenedByHoverRef.current) {
            if (navHoverHideTimerRef.current !== null) {
              clearTimeout(navHoverHideTimerRef.current);
            }
            navHoverHideTimerRef.current = window.setTimeout(() => {
              navHoverHideTimerRef.current = null;
              navOpenedByHoverRef.current = false;
              setIsNavVisible(false);
            }, 180);
          }
        }}
        onClick={() => {
          if (navHoverHideTimerRef.current !== null) {
            clearTimeout(navHoverHideTimerRef.current);
            navHoverHideTimerRef.current = null;
          }
          navOpenedByHoverRef.current = false;
          if (!isHomeReaderPinned) {
            setIsNavVisible(false);
          }
        }}
        className={`fixed bottom-0 left-0 right-0 bg-white/95 backdrop-blur-md border-t border-slate-200/80 px-1 py-1.5 sm:px-6 sm:py-2 z-50 shadow-[0_-4px_20px_rgba(0,0,0,0.04)] pb-safe transition-all duration-300 transform ${isEffectiveNavVisible ? 'translate-y-0 opacity-100 pointer-events-auto' : 'translate-y-full opacity-0 pointer-events-none'}`}
      >
        <div className="w-full max-w-4xl mx-auto grid grid-cols-6 items-center">
        <button 
          type="button"
          onClick={() => {
            resetHomeToDefaultPassage();
            setMainTab('home');
          }}
          className={`flex flex-col items-center justify-center w-full h-13 gap-0.5 rounded-xl transition-all min-w-0 px-0.5 cursor-pointer ${mainTab === 'home' ? 'text-indigo-600' : 'text-slate-400 hover:text-slate-600 hover:bg-slate-50'}`}
        >
          <div className={`flex items-center justify-center w-7 h-7 rounded-xl transition-all ${mainTab === 'home' ? 'bg-indigo-50 text-indigo-600' : ''}`}>
            <Home className={`${mainTab === 'home' ? 'w-4 h-4' : 'w-5 h-5'}`} />
          </div>
          <span className={`text-[10px] font-semibold truncate max-w-full ${mainTab === 'home' ? 'opacity-100 font-bold' : 'opacity-75'}`}>Học tập</span>
        </button>

        <button 
          type="button"
          onClick={() => setMainTab('lessons')}
          title={savedLessons.length > 0 ? `Bài học (${savedLessons.length})` : 'Bài học'}
          className={`flex flex-col items-center justify-center w-full h-13 gap-0.5 rounded-xl transition-all min-w-0 px-0.5 cursor-pointer ${mainTab === 'lessons' ? 'text-indigo-600' : 'text-slate-400 hover:text-slate-600 hover:bg-slate-50'}`}
        >
          <div className={`flex items-center justify-center w-7 h-7 rounded-xl transition-all ${mainTab === 'lessons' ? 'bg-indigo-50 text-indigo-600' : ''}`}>
            <BookOpen className={`${mainTab === 'lessons' ? 'w-4 h-4' : 'w-5 h-5'}`} />
          </div>
          <span className={`text-[10px] font-semibold truncate max-w-full ${mainTab === 'lessons' ? 'opacity-100 font-bold' : 'opacity-75'}`}>Bài học</span>
        </button>

        <button 
          type="button"
          onClick={() => setMainTab('notebook')}
          className={`flex flex-col items-center justify-center w-full h-13 gap-0.5 rounded-xl transition-all min-w-0 px-0.5 cursor-pointer ${mainTab === 'notebook' ? 'text-indigo-600' : 'text-slate-400 hover:text-slate-600 hover:bg-slate-50'}`}
        >
          <div className={`flex items-center justify-center w-7 h-7 rounded-xl transition-all ${mainTab === 'notebook' ? 'bg-indigo-50 text-indigo-600' : ''}`}>
            <FileText className={`${mainTab === 'notebook' ? 'w-4 h-4' : 'w-5 h-5'}`} />
          </div>
          <span className={`text-[9.5px] font-semibold truncate max-w-full ${mainTab === 'notebook' ? 'opacity-100 font-bold' : 'opacity-75'}`}>Câu chuyện</span>
        </button>

        <button 
          type="button"
          onClick={() => setMainTab('vocabulary')}
          title={`Tổng ${savedWords.length} từ đã lưu${dueReviewCount > 0 ? ` (${dueReviewCount} từ đến hạn ôn tập)` : ''}`}
          className={`flex flex-col items-center justify-center w-full h-13 gap-0.5 rounded-xl transition-all min-w-0 px-0.5 cursor-pointer ${mainTab === 'vocabulary' ? 'text-indigo-600' : 'text-slate-400 hover:text-slate-600 hover:bg-slate-50'}`}
        >
          <div className={`flex items-center justify-center w-7 h-7 rounded-xl transition-all ${mainTab === 'vocabulary' ? 'bg-indigo-50 text-indigo-600' : ''}`}>
            <Book className={`${mainTab === 'vocabulary' ? 'w-4 h-4' : 'w-5 h-5'}`} />
          </div>
          <span className={`text-[10px] font-semibold truncate max-w-full ${mainTab === 'vocabulary' ? 'opacity-100 font-bold' : 'opacity-75'}`}>Từ vựng</span>
        </button>

        <button 
          type="button"
          onClick={() => setMainTab('chat')}
          className={`flex flex-col items-center justify-center w-full h-13 gap-0.5 rounded-xl transition-all min-w-0 px-0.5 cursor-pointer ${mainTab === 'chat' ? 'text-indigo-600' : 'text-slate-400 hover:text-slate-600 hover:bg-slate-50'}`}
        >
          <div className={`flex items-center justify-center w-7 h-7 rounded-xl transition-all ${mainTab === 'chat' ? 'bg-indigo-50 text-indigo-600' : ''}`}>
            <MessageSquare className={`${mainTab === 'chat' ? 'w-4 h-4' : 'w-5 h-5'}`} />
          </div>
          <span className={`text-[10px] font-semibold truncate max-w-full ${mainTab === 'chat' ? 'opacity-100 font-bold' : 'opacity-75'}`}>Trợ lý AI</span>
        </button>

        <button 
          type="button"
          onClick={() => setMainTab('account')}
          className={`flex flex-col items-center justify-center w-full h-13 gap-0.5 rounded-xl transition-all min-w-0 px-0.5 cursor-pointer ${mainTab === 'account' ? 'text-indigo-600' : 'text-slate-400 hover:text-slate-600 hover:bg-slate-50'}`}
        >
          <div className={`flex items-center justify-center w-7 h-7 rounded-xl transition-all ${mainTab === 'account' ? 'bg-indigo-50 text-indigo-600' : ''}`}>
            <UserIcon className={`${mainTab === 'account' ? 'w-4 h-4' : 'w-5 h-5'}`} />
          </div>
          <span className={`text-[10px] font-semibold truncate max-w-full ${mainTab === 'account' ? 'opacity-100 font-bold' : 'opacity-75'}`}>Tài khoản</span>
        </button>
        </div>
      </nav>
    </div>
  );
}
