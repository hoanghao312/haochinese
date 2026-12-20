import { getMicrophoneStream } from "../microphone";
import { pinyin } from 'pinyin-pro';
import React, { useState, useRef, useEffect, useLayoutEffect, useMemo } from "react";
import { createPortal } from "react-dom";
import { Token, SavedWord } from "../types";
import { Sparkles, MessageCircleCode, Volume2, Repeat, Play, Pause, Mic, Square, Loader2, Languages, BookOpen, Layers, Heart, Check, X, Video, Image as ImageIcon, Star, ArrowUp, ArrowDown } from "lucide-react";
import Markdown from 'react-markdown';
import { speakMandarin, prefetchMandarinSpeech, prefetchMandarinQueue, unlockAudioPlayback, cancelSpeech, parseDialogueTurns } from "../utils/speech";
import { getHskLevel } from "../utils/hskLookup";
import YouglishModal from "./YouglishModal";
import GoogleImagesModal from "./GoogleImagesModal";
import WordInfoPopover from "./WordInfoPopover";
import { GrammarAnalysisView } from "./GrammarAnalysisView";
import { PronunciationResultCard } from "./PronunciationResultCard";
import {
  analyzeRecordedAudioBlob,
  createChineseSpeechRecognizer,
  SpeechRecognizerController,
  WordPronunciationScore,
} from "../utils/pronunciationRecorder";
import { getPartOfSpeechTextColor, getHskTextColor } from "../utils/wordTypeColors";
import { isValidPinyin, mergeTokenWithDictionaries, resolveSyncedWordData } from "../utils/wordDataSync";
import {
  isSentenceBreakTokenAt,
  computeDialogueTokenMetadata,
  groupTokensIntoSentences,
  SentenceGroup,
  buildSentenceCacheKey,
  getCachedPassageTranslations,
  translateSentenceBatch,
  isTranslatableSentenceText,
} from "../utils/sentenceTranslation";
import {
  SpeechPlanSegment,
  buildParagraphSpeechPlan,
  computeSentenceStartTimes,
  formatAudioTime,
  resolveTimeForCharIndex,
} from "../utils/readerSpeechTimeline";

interface TextReaderProps {
  tokens: Token[];
  showPinyin: boolean;
  showSentenceTranslation?: boolean;
  showHanzi?: boolean;
  showBackground: boolean;
  readingTheme?: 'light' | 'sepia' | 'dark';
  readingFontSize?: 'sm' | 'md' | 'lg' | 'xl';
  selectedToken: Token | null;
  onWordClick: (token: Token) => void;
  isLoading: boolean;
  speakingCharIndex?: number | null;
  isParagraphPlaying?: boolean;
  speechPlanSegments?: SpeechPlanSegment[];
  onSeekToTime?: (targetSec: number, initialCharIndex?: number) => void;
  onPlaySentenceRow?: (charIndex: number) => void;
  onSetPlaybackPosition?: (targetSec: number, charIndex: number) => void;
  onInterruptParagraphSpeech?: () => void;
  savedWords?: SavedWord[];
  customDict?: Record<string, Partial<Token>>;
  missingWords?: Token[];
  mispronouncedWords?: string[];
  onOpenRadicalBreakdown?: (word: string) => void;
  onCloseRadicalBreakdown?: () => void;
  isRadicalBreakdownOpen?: boolean;
  onToggleSave?: (token: Token) => void;
  onMarkKnown?: (token: Token) => void;
  containerClassName?: string;
}

export default function TextReader({
  tokens,
  showPinyin,
  showSentenceTranslation = false,
  showHanzi = true,
  showBackground,
  readingTheme = 'light',
  readingFontSize = 'md',
  selectedToken,
  onWordClick,
  isLoading,
  speakingCharIndex,
  isParagraphPlaying = false,
  speechPlanSegments,
  onSeekToTime,
  onPlaySentenceRow,
  onSetPlaybackPosition,
  onInterruptParagraphSpeech,
  savedWords = [],
  customDict = {},
  missingWords = [],
  mispronouncedWords = [],
  onOpenRadicalBreakdown,
  onCloseRadicalBreakdown,
  isRadicalBreakdownOpen = false,
  onToggleSave,
  onMarkKnown,
  containerClassName = '',
}: TextReaderProps) {
  const [selectedText, setSelectedText] = useState("");
  const [selectionRect, setSelectionRect] = useState<{ top: number; left: number } | null>(null);
  const containerRef = useRef<HTMLDivElement>(null);
  const [scrollNavState, setScrollNavState] = useState<{
    hasOverflow: boolean;
    canScrollUp: boolean;
    canScrollDown: boolean;
  }>({ hasOverflow: false, canScrollUp: false, canScrollDown: false });

  const updateScrollNavState = () => {
    const el = containerRef.current;
    if (!el) return;
    const hasOverflow = el.scrollHeight > el.clientHeight + 12;
    const canScrollUp = el.scrollTop > 12;
    const canScrollDown = el.scrollHeight - el.scrollTop - el.clientHeight > 12;
    setScrollNavState((prev) =>
      prev.hasOverflow === hasOverflow &&
      prev.canScrollUp === canScrollUp &&
      prev.canScrollDown === canScrollDown
        ? prev
        : { hasOverflow, canScrollUp, canScrollDown }
    );
  };

  const handleScrollToTop = () => {
    const el = containerRef.current;
    if (!el) return;
    el.scrollTo({ top: 0, behavior: 'smooth' });
  };

  const handleScrollToBottom = () => {
    const el = containerRef.current;
    if (!el) return;
    el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' });
  };

  // Mốc giờ nổi (chỉ trên điện thoại) hiện phía trên nhãn Nam/Nữ khi rê/chạm; render ngoài khung cuộn nên không bị cắt
  const [timeHint, setTimeHint] = useState<{ text: string; left: number; top: number } | null>(null);
  const showTimeHint = (el: HTMLElement, text: string) => {
    if (typeof window === 'undefined' || window.innerWidth >= 640) return;
    const rect = el.getBoundingClientRect();
    setTimeHint({ text, left: rect.left, top: Math.max(4, rect.top - 8) });
  };
  const hideTimeHint = () => setTimeHint(null);

  // Context Menu State for each vocabulary word ('info' on right-click, 'tools' on left-click)
  const [wordContextMenu, setWordContextMenu] = useState<{
    token: Token;
    x: number;
    top?: number;
    bottom?: number;
    mode: 'info' | 'tools' | 'details';
  } | null>(null);
  const [wordDetailTab, setWordDetailTab] = useState<'vocab' | 'hanzi' | 'images' | 'video'>('vocab');
  const contextMenuRef = useRef<HTMLDivElement>(null);
  const [liveWordLookups, setLiveWordLookups] = useState<Record<string, Partial<Token>>>({});
  const pendingWordLookupsRef = useRef<Set<string>>(new Set());

  const safeCustomDict = customDict && typeof customDict === "object" ? customDict : {};
  const safeMispronouncedWords = Array.isArray(mispronouncedWords) ? mispronouncedWords : [];

  const savedWordsByText = useMemo(() => {
    const map = new Map<string, SavedWord>();
    if (!Array.isArray(savedWords)) return map;
    for (const w of savedWords) {
      if (w?.text && !map.has(w.text)) map.set(w.text, w);
    }
    return map;
  }, [savedWords]);

  // YouGlish video modal state
  const [youglishWord, setYouglishWord] = useState<string | null>(null);
  const [youglishPinyin, setYouglishPinyin] = useState<string | undefined>(undefined);
  const [youglishTranslation, setYouglishTranslation] = useState<string | undefined>(undefined);

  // Google Images modal state
  const [googleImagesWord, setGoogleImagesWord] = useState<string | null>(null);
  const [googleImagesPinyin, setGoogleImagesPinyin] = useState<string | undefined>(undefined);
  const [googleImagesTranslation, setGoogleImagesTranslation] = useState<string | undefined>(undefined);

  useEffect(() => {
    const handleWordDetailTabEvent = (event: Event) => {
      const tab = (event as CustomEvent<{ tab: 'vocab' | 'hanzi' | 'images' | 'video' }>).detail?.tab;
      if (!tab || wordContextMenu?.mode !== 'details') return;

      const detailedToken = mergeTokenWithDictionaries(
        wordContextMenu.token,
        savedWordsByText.get(wordContextMenu.token.text),
        safeCustomDict[wordContextMenu.token.text],
        liveWordLookups[wordContextMenu.token.text]
      );
      setWordDetailTab(tab);
      setGoogleImagesWord(null);
      setYouglishWord(null);
      if (tab === 'images') {
        setGoogleImagesWord(detailedToken.text);
        setGoogleImagesPinyin(detailedToken.pinyin);
        setGoogleImagesTranslation(detailedToken.translation);
      } else if (tab === 'video') {
        setYouglishWord(detailedToken.text);
        setYouglishPinyin(detailedToken.pinyin);
        setYouglishTranslation(detailedToken.translation);
      } else if (tab === 'hanzi') {
        onOpenRadicalBreakdown?.(detailedToken.text);
      }
    };
    window.addEventListener('haochinese-word-detail-tab', handleWordDetailTabEvent);
    return () => window.removeEventListener('haochinese-word-detail-tab', handleWordDetailTabEvent);
  }, [wordContextMenu, savedWordsByText, safeCustomDict, liveWordLookups, onOpenRadicalBreakdown]);

  // Context word recording state
  const [isContextRecording, setIsContextRecording] = useState(false);
  const [contextAudioUrl, setContextAudioUrl] = useState<string | null>(null);
  const [contextAudioBase64, setContextAudioBase64] = useState<string | null>(null);
  const [contextMimeType, setContextMimeType] = useState<string>("audio/webm");
  const [contextScore, setContextScore] = useState<number | null>(null);
  const [contextFeedback, setContextFeedback] = useState<string | null>(null);
  const [contextScoreExplanation, setContextScoreExplanation] = useState<string | null>(null);
  const [contextScoringSource, setContextScoringSource] = useState<string | null>(null);
  const [contextWordScores, setContextWordScores] = useState<WordPronunciationScore[]>([]);
  const [contextRecognizedText, setContextRecognizedText] = useState<string>("");
  const [contextMispronounced, setContextMispronounced] = useState<string[]>([]);
  const [contextErrorReasons, setContextErrorReasons] = useState<Record<string, string>>({});
  const contextRecognizerRef = useRef<SpeechRecognizerController | null>(null);
  const [isContextEvaluating, setIsContextEvaluating] = useState(false);
  const [isContextPlaying, setIsContextPlaying] = useState(false);
  const [isAnalyzingContextErrors, setIsAnalyzingContextErrors] = useState(false);
  const [contextErrorAnalysisResult, setContextErrorAnalysisResult] = useState<{
    summary: string;
    errors: Array<{ char: string; pinyin: string; errorType: string; issue: string; practiceTip: string }>;
    generalTips: string[];
  } | null>(null);
  const contextAudioPlayerRef = useRef<HTMLAudioElement | null>(null);
  const contextMediaRecorderRef = useRef<MediaRecorder | null>(null);
  const contextAudioChunksRef = useRef<Blob[]>([]);

  const [isSelectionSpeaking, setIsSelectionSpeaking] = useState(false);
  const [isSelectionLooping, setIsSelectionLoopingState] = useState(false);
  const [activeSpeakingTokenIndex, setActiveSpeakingTokenIndex] = useState<number | null>(null);
  const [selectionSpeakingCharIndex, setSelectionSpeakingCharIndex] = useState<number | null>(null);
  const [lineSpeakingRowIndex, setLineSpeakingRowIndex] = useState<number | null>(null);
  const lineSpeechSessionRef = useRef(0);
  const [wrappedLineBounds, setWrappedLineBounds] = useState<{
    rangeKey: string;
    starts: number[];
    ends: number[];
  }>({ rangeKey: '', starts: [], ends: [] });

  const isMountedRef = useRef(true);
  const contextWordSessionRef = useRef(0);
  const selectionSessionRef = useRef(0);
  const contextEvalAbortRef = useRef<AbortController | null>(null);
  const selectionEvalAbortRef = useRef<AbortController | null>(null);
  const selectionTextAbortRef = useRef<AbortController | null>(null);
  const selectionMediaRecorderRef = useRef<MediaRecorder | null>(null);
  const selectionAudioChunksRef = useRef<Blob[]>([]);

  const isSelectionSpeakingRef = useRef(false);
  const isSelectionLoopingRef = useRef(false);

  const [isSelectionRecording, setIsSelectionRecording] = useState(false);
  const [selectionScore, setSelectionScore] = useState<number | null>(null);
  const [selectionFeedback, setSelectionFeedback] = useState<string | null>(null);
  const [selectionScoreExplanation, setSelectionScoreExplanation] = useState<string | null>(null);
  const [selectionScoringSource, setSelectionScoringSource] = useState<string | null>(null);
  const [selectionWordScores, setSelectionWordScores] = useState<WordPronunciationScore[]>([]);
  const [selectionRecognizedText, setSelectionRecognizedText] = useState<string>("");
  const [selectionMispronounced, setSelectionMispronounced] = useState<string[]>([]);
  const [selectionErrorReasons, setSelectionErrorReasons] = useState<Record<string, string>>({});
  const selectionRecognizerRef = useRef<SpeechRecognizerController | null>(null);
  const [selectionAudioBase64, setSelectionAudioBase64] = useState<string | null>(null);
  const [selectionMimeType, setSelectionMimeType] = useState<string>("audio/webm");
  const [isSelectionEvaluating, setIsSelectionEvaluating] = useState(false);
  const [isAnalyzingSelectionErrors, setIsAnalyzingSelectionErrors] = useState(false);
  const [selectionErrorAnalysisResult, setSelectionErrorAnalysisResult] = useState<{
    summary: string;
    errors: Array<{ char: string; pinyin: string; errorType: string; issue: string; practiceTip: string }>;
    generalTips: string[];
  } | null>(null);
  const [selectionTranslation, setSelectionTranslation] = useState<string | null>(null);
  const [isTranslatingSelection, setIsTranslatingSelection] = useState(false);
  const [selectionGrammar, setSelectionGrammar] = useState<string | null>(null);
  const [isAnalyzingGrammar, setIsAnalyzingGrammar] = useState(false);
  const recordAudioRef = useRef<HTMLAudioElement | null>(null);
  const [isPlayingRecord, setIsPlayingRecord] = useState(false);
  const [recordedAudioUrl, setRecordedAudioUrl] = useState<string | null>(null);

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
      isSelectionSpeakingRef.current = false;
      lineSpeechSessionRef.current++;
      cancelSpeech();
      contextEvalAbortRef.current?.abort();
      selectionEvalAbortRef.current?.abort();
      selectionTextAbortRef.current?.abort();
      if (contextMediaRecorderRef.current && contextMediaRecorderRef.current.state !== 'inactive') {
        try { contextMediaRecorderRef.current.stop(); } catch {}
      }
      if (selectionMediaRecorderRef.current && selectionMediaRecorderRef.current.state !== 'inactive') {
        try { selectionMediaRecorderRef.current.stop(); } catch {}
      }
      if (longPressTimerRef.current) clearTimeout(longPressTimerRef.current);
    };
  }, []);
  
  useEffect(() => {
    if (recordedAudioUrl) {
      if (recordAudioRef.current) {
        recordAudioRef.current.pause();
      }
      try {
        const audio = new Audio(recordedAudioUrl);
        audio.onended = () => setIsPlayingRecord(false);
        audio.onerror = () => setIsPlayingRecord(false);
        recordAudioRef.current = audio;
      } catch (err) {
        console.error("Audio init error:", err);
      }
    } else {
      if (recordAudioRef.current) {
        recordAudioRef.current.pause();
        recordAudioRef.current = null;
      }
      setIsPlayingRecord(false);
    }
    return () => {
      if (recordAudioRef.current) {
        recordAudioRef.current.pause();
      }
      if (recordedAudioUrl) {
        URL.revokeObjectURL(recordedAudioUrl);
      }
    };
  }, [recordedAudioUrl]);

  const togglePlayRecord = (e?: React.MouseEvent) => {
    if (e) {
      e.preventDefault();
      e.stopPropagation();
    }
    if (recordAudioRef.current) {
      if (isPlayingRecord) {
        recordAudioRef.current.pause();
        recordAudioRef.current.currentTime = 0;
        setIsPlayingRecord(false);
      } else {
        recordAudioRef.current.play().catch(console.error);
        setIsPlayingRecord(true);
      }
    }
  };

  const handleToggleRecordSelection = async () => {
    if (isSelectionRecording) {
      selectionMediaRecorderRef.current?.stop();
      setIsSelectionRecording(false);
    } else {
      const targetText = selectedText;
      if (!targetText) return;
      const reqSession = ++selectionSessionRef.current;
      selectionEvalAbortRef.current?.abort();
      try {
        const stream = await getMicrophoneStream();
        if (!isMountedRef.current || selectionSessionRef.current !== reqSession) return;
        const mediaRecorder = new MediaRecorder(stream);
        selectionMediaRecorderRef.current = mediaRecorder;
        selectionAudioChunksRef.current = [];

        mediaRecorder.ondataavailable = (event) => {
          if (event.data.size > 0) {
            selectionAudioChunksRef.current.push(event.data);
          }
        };

        mediaRecorder.onstop = async () => {
          const capturedTranscript = selectionRecognizerRef.current?.stop() || "";
          selectionRecognizerRef.current = null;
          if (!isMountedRef.current || selectionSessionRef.current !== reqSession) return;
          const audioBlob = new Blob(selectionAudioChunksRef.current, { type: mediaRecorder.mimeType });
          const url = URL.createObjectURL(audioBlob);
          setRecordedAudioUrl(url);
          const acousticHintsPromise = analyzeRecordedAudioBlob(audioBlob, targetText);
          
          const reader = new FileReader();
          reader.readAsDataURL(audioBlob);
          reader.onloadend = async () => {
            if (!isMountedRef.current || selectionSessionRef.current !== reqSession) return;
            const base64data = reader.result?.toString().split(',')[1];
            if (base64data) {
              setSelectionAudioBase64(base64data);
              setSelectionMimeType(mediaRecorder.mimeType || "audio/webm");
              setIsSelectionEvaluating(true);
              setSelectionScore(null);
              setSelectionFeedback(null);
              setSelectionScoreExplanation(null);
              setSelectionScoringSource(null);
              setSelectionWordScores([]);
              setSelectionRecognizedText(capturedTranscript);
              setSelectionMispronounced([]);
              setSelectionErrorReasons({});
              setSelectionErrorAnalysisResult(null);
              const controller = new AbortController();
              selectionEvalAbortRef.current = controller;
              try {
                const acousticHints = await acousticHintsPromise;
                const res = await fetch("/api/evaluate-pronunciation", {
                  method: "POST",
                  headers: { "Content-Type": "application/json" },
                  body: JSON.stringify({
                    audioBase64: base64data,
                    mimeType: mediaRecorder.mimeType,
                    text: targetText,
                    recognizedText: capturedTranscript || undefined,
                    acousticHints: acousticHints || undefined,
                  }),
                  signal: controller.signal
                });
                const data = await res.json();
                if (!controller.signal.aborted && isMountedRef.current && selectionSessionRef.current === reqSession && data.score !== undefined) {
                  setSelectionScore(data.score);
                  setSelectionFeedback(data.feedback);
                  setSelectionScoreExplanation(data.scoreExplanation || null);
                  setSelectionScoringSource(data.scoringSource || null);
                  setSelectionWordScores(Array.isArray(data.wordScores) ? data.wordScores : []);
                  setSelectionMispronounced(data.mispronounced || []);
                  setSelectionErrorReasons(data.errorReasons || {});
                }
              } catch (error: any) {
                if (error?.name !== 'AbortError') {
                  console.warn("Evaluation warning:", error);
                }
              } finally {
                if (!controller.signal.aborted && isMountedRef.current && selectionSessionRef.current === reqSession) {
                  setIsSelectionEvaluating(false);
                }
              }
            }
          };
        };

        const recCtrl = createChineseSpeechRecognizer();
        selectionRecognizerRef.current = recCtrl;
        recCtrl.start();
        mediaRecorder.start();
        setIsSelectionRecording(true);
        setRecordedAudioUrl(null);
        setSelectionAudioBase64(null);
        setSelectionScore(null);
        setSelectionFeedback(null);
        setSelectionScoreExplanation(null);
        setSelectionScoringSource(null);
        setSelectionWordScores([]);
        setSelectionRecognizedText("");
        setSelectionMispronounced([]);
        setSelectionErrorReasons({});
        setSelectionErrorAnalysisResult(null);
      } catch (err) {
        console.warn("Lỗi microphone:", err);
        alert("Không thể truy cập microphone. Vui lòng cấp quyền.");
      }
    }
  };

  const handleAnalyzeSelectionErrors = async (e?: React.MouseEvent) => {
    if (e) {
      e.preventDefault();
      e.stopPropagation();
    }
    if (!selectedText || selectionScore === null) return;
    const reqSession = selectionSessionRef.current;
    selectionEvalAbortRef.current?.abort();
    const controller = new AbortController();
    selectionEvalAbortRef.current = controller;
    setIsAnalyzingSelectionErrors(true);
    try {
      const res = await fetch("/api/analyze-pronunciation-errors", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          audioBase64: selectionAudioBase64,
          mimeType: selectionMimeType,
          text: selectedText,
          recognizedText: selectionRecognizedText || undefined,
          score: selectionScore,
          wordScores: selectionWordScores,
          mispronounced: selectionMispronounced,
          errorReasons: selectionErrorReasons
        }),
        signal: controller.signal
      });
      if (res.ok) {
        const data = await res.json();
        if (!controller.signal.aborted && isMountedRef.current && selectionSessionRef.current === reqSession) {
          setSelectionErrorAnalysisResult(data);
        }
      }
    } catch (err: any) {
      if (err?.name !== 'AbortError') {
        console.warn("Analyze selection errors warning:", err);
      }
    } finally {
      if (!controller.signal.aborted && isMountedRef.current && selectionSessionRef.current === reqSession) {
        setIsAnalyzingSelectionErrors(false);
      }
    }
  };


  const setIsSelectionLooping = (val: boolean) => {
    setIsSelectionLoopingState(val);
    isSelectionLoopingRef.current = val;
  };

  const handleAnalyzeGrammar = async () => {
    if (!selectedText) return;
    const reqSession = selectionSessionRef.current;
    selectionTextAbortRef.current?.abort();
    const controller = new AbortController();
    selectionTextAbortRef.current = controller;
    setIsAnalyzingGrammar(true);
    setSelectionGrammar("");
    setSelectionTranslation(null); // Clear translation when analyzing grammar
    setIsTranslatingSelection(false);
    try {
      const res = await fetch("/api/grammar", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ text: selectedText }),
        signal: controller.signal
      });
      if (!res.ok) throw new Error("Network response was not ok");
      
      const reader = res.body?.getReader();
      const decoder = new TextDecoder();
      if (reader) {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (controller.signal.aborted || !isMountedRef.current || selectionSessionRef.current !== reqSession) {
            reader.cancel().catch(() => {});
            return;
          }
          const chunk = decoder.decode(value, { stream: true });
          setSelectionGrammar((prev) => (prev || "") + chunk);
        }
      }
    } catch (err: any) {
      if (err?.name === 'AbortError') return;
      console.warn("Lỗi khi phân tích:", err);
      if (isMountedRef.current && selectionSessionRef.current === reqSession) {
        setSelectionGrammar("Lỗi khi phân tích đoạn này.");
      }
    } finally {
      if (!controller.signal.aborted && isMountedRef.current && selectionSessionRef.current === reqSession) {
        setIsAnalyzingGrammar(false);
      }
    }
  };

  const handleTranslateSelection = async () => {
    if (!selectedText) return;
    const reqSession = selectionSessionRef.current;
    selectionTextAbortRef.current?.abort();
    const controller = new AbortController();
    selectionTextAbortRef.current = controller;
    setIsTranslatingSelection(true);
    setSelectionTranslation("");
    setSelectionGrammar(null); // Clear grammar when translating
    setIsAnalyzingGrammar(false);
    try {
      const res = await fetch("/api/translate", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ text: selectedText }),
        signal: controller.signal
      });
      if (!res.ok) throw new Error("Network response was not ok");
      
      const reader = res.body?.getReader();
      const decoder = new TextDecoder();
      if (reader) {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (controller.signal.aborted || !isMountedRef.current || selectionSessionRef.current !== reqSession) {
            reader.cancel().catch(() => {});
            return;
          }
          const chunk = decoder.decode(value, { stream: true });
          setSelectionTranslation((prev) => (prev || "") + chunk);
        }
      }
    } catch (err: any) {
      if (err?.name === 'AbortError') return;
      console.warn("Lỗi khi dịch:", err);
      if (isMountedRef.current && selectionSessionRef.current === reqSession) {
        setSelectionTranslation("Lỗi khi dịch đoạn này.");
      }
    } finally {
      if (!controller.signal.aborted && isMountedRef.current && selectionSessionRef.current === reqSession) {
        setIsTranslatingSelection(false);
      }
    }
  };

  useEffect(() => {
    if (speakingCharIndex !== undefined && speakingCharIndex !== null) {
      lineSpeechSessionRef.current++;
      setLineSpeakingRowIndex(null);
      setSelectionSpeakingCharIndex(null);
    }
  }, [speakingCharIndex]);

  useEffect(() => {
    lineSpeechSessionRef.current++;
    setLineSpeakingRowIndex(null);
    setSelectionSpeakingCharIndex(null);
  }, [tokens]);

  const handleSpeakDialogueRow = async (
    group: SentenceGroup,
    rowGender: 'male' | 'female' | 'other'
  ) => {
    const orderedIndices: number[] = [];
    for (const unit of group.contentUnits) {
      if (unit.type === 'group' && unit.indices) {
        orderedIndices.push(...unit.indices);
      } else {
        orderedIndices.push(unit.index);
      }
    }

    let lineSpeechText = "";
    const lineCharToActual = new Map<number, number>();
    for (const tokIdx of orderedIndices) {
      const tokText = tokens[tokIdx]?.text || "";
      const tokStartChar = tokenIndices[tokIdx] ?? 0;
      for (let j = 0; j < tokText.length; j++) {
        const ch = tokText[j];
        if (ch === '\n' || ch === '\r') {
          lineSpeechText += '，';
          lineCharToActual.set(lineSpeechText.length - 1, tokStartChar + j);
        } else if (ch === ' ' || ch === '\t') {
          // Bỏ qua khoảng trắng để giữ khớp index boundary với Edge TTS
        } else {
          lineSpeechText += ch;
          lineCharToActual.set(lineSpeechText.length - 1, tokStartChar + j);
        }
      }
    }

    if (!lineSpeechText.trim()) return;

    const reqSession = ++lineSpeechSessionRef.current;
    if (isSelectionSpeakingRef.current) {
      isSelectionSpeakingRef.current = false;
      setIsSelectionSpeaking(false);
    }
    setWordContextMenu(null);
    onInterruptParagraphSpeech?.();
    cancelSpeech();

    const voiceURI =
      rowGender === 'male'
        ? 'zh-CN-YunxiNeural'
        : rowGender === 'female'
        ? 'zh-CN-XiaoxiaoNeural'
        : undefined;

    const firstActualIdx = lineCharToActual.get(0) ?? tokenIndices[orderedIndices[0]] ?? 0;
    setLineSpeakingRowIndex(group.rowIndex);
    setSelectionSpeakingCharIndex(firstActualIdx);

    let hasReceivedBoundary = false;
    let fallbackIndex = 0;
    const fallbackMs = 240 / 0.9;
    let fallbackTimer: any = null;

    try {
      await speakMandarin(
        lineSpeechText,
        0.9,
        (charIndex) => {
          if (!isMountedRef.current || lineSpeechSessionRef.current !== reqSession) return;
          hasReceivedBoundary = true;
          const actualIdx = lineCharToActual.get(charIndex);
          if (actualIdx !== undefined) {
            setSelectionSpeakingCharIndex(actualIdx);
          }
        },
        voiceURI,
        () => {
          fallbackTimer = setInterval(() => {
            if (!isMountedRef.current || lineSpeechSessionRef.current !== reqSession) {
              clearInterval(fallbackTimer);
              return;
            }
            if (!hasReceivedBoundary) {
              setSelectionSpeakingCharIndex((prevIdx) => {
                fallbackIndex++;
                const nextActual = lineCharToActual.get(fallbackIndex);
                if (nextActual !== undefined) return nextActual;
                return fallbackIndex >= lineSpeechText.length
                  ? (lineCharToActual.get(lineSpeechText.length - 1) ?? prevIdx)
                  : prevIdx;
              });
            }
          }, fallbackMs);
        }
      );
    } finally {
      if (fallbackTimer) clearInterval(fallbackTimer);
      if (isMountedRef.current && lineSpeechSessionRef.current === reqSession) {
        setLineSpeakingRowIndex(null);
        setSelectionSpeakingCharIndex(null);
      }
    }
  };

  const handlePlaySelection = async () => {
    lineSpeechSessionRef.current++;
    setLineSpeakingRowIndex(null);
    if (isSelectionSpeakingRef.current) {
       cancelSpeech();
       isSelectionSpeakingRef.current = false;
       setIsSelectionSpeaking(false);
       setSelectionSpeakingCharIndex(null);
       return;
    }
    
    cancelSpeech();
    isSelectionSpeakingRef.current = true;
    setIsSelectionSpeaking(true);

    const fullText = tokens.map(t => t.text).join('');
    const normToRawIndices: number[] = [];
    let normFullText = '';
    for (let rawIdx = 0; rawIdx < fullText.length; rawIdx++) {
      const ch = fullText[rawIdx];
      if (!/\s/.test(ch)) {
        normFullText += ch;
        normToRawIndices.push(rawIdx);
      }
    }
    const normOffset = selectedText ? normFullText.indexOf(selectedText) : -1;
    
    const dialogueTurns = parseDialogueTurns(selectedText);
    const hasDialogue = dialogueTurns.some(t => t.gender === 'male' || t.gender === 'female');

    if (hasDialogue) {
      while (isSelectionSpeakingRef.current && isMountedRef.current) {
        for (let i = 0; i < dialogueTurns.length; i++) {
          if (!isSelectionSpeakingRef.current || !isMountedRef.current) break;
          const turn = dialogueTurns[i];
          if (!turn.speechText.trim()) continue;

          if (i + 1 < dialogueTurns.length && dialogueTurns[i + 1].speechText.trim()) {
            prefetchMandarinSpeech(dialogueTurns[i + 1].speechText, dialogueTurns[i + 1].voiceURI);
          }

          // Highlight ký tự đầu tiên của câu thoại được phát
          if (normOffset !== -1 && isMountedRef.current) {
            const firstRawIdx = normToRawIndices[normOffset + turn.speechStartIndex];
            if (firstRawIdx !== undefined) {
              setSelectionSpeakingCharIndex(firstRawIdx);
            }
          }

          await speakMandarin(
            turn.speechText,
            1.0,
            (charIdx) => {
              if (normOffset !== -1 && isMountedRef.current) {
                const rawIdx = normToRawIndices[normOffset + turn.speechStartIndex + charIdx];
                if (rawIdx !== undefined) {
                  setSelectionSpeakingCharIndex(rawIdx);
                }
              }
            },
            turn.voiceURI
          );

          if (!isSelectionSpeakingRef.current || !isMountedRef.current) break;
          if (i < dialogueTurns.length - 1) {
            await new Promise(r => setTimeout(r, 300));
          }
        }

        if (!isMountedRef.current) break;
        setSelectionSpeakingCharIndex(null);
        if (!isSelectionLoopingRef.current || !isSelectionSpeakingRef.current) {
          break;
        }
        await new Promise(r => setTimeout(r, 600));
      }
    } else {
      while (isSelectionSpeakingRef.current && isMountedRef.current) {
        await speakMandarin(selectedText, 1.0, (charIdx) => {
          if (normOffset !== -1 && isMountedRef.current) {
            const rawIdx = normToRawIndices[normOffset + charIdx];
            if (rawIdx !== undefined) {
              setSelectionSpeakingCharIndex(rawIdx);
            }
          }
        });
        if (!isMountedRef.current) break;
        setSelectionSpeakingCharIndex(null);
        if (!isSelectionLoopingRef.current || !isSelectionSpeakingRef.current) {
             break;
        }
        await new Promise(r => setTimeout(r, 600));
      }
    }
    
    if (isMountedRef.current) {
      isSelectionSpeakingRef.current = false;
      setIsSelectionSpeaking(false);
      setSelectionSpeakingCharIndex(null);
    }
  };

  useEffect(() => {
    const words = tokens
      .filter((t) => (t.type === "word" || /[\u4e00-\u9fa5]/.test(t.text)) && t.text.trim())
      .map((t) => t.text.trim());
    if (words.length > 0) {
      return prefetchMandarinQueue(words, undefined, 90);
    }
  }, [tokens]);

  useEffect(() => {
     if (!selectedText) {
         if (isSelectionSpeakingRef.current) {
            cancelSpeech();
            isSelectionSpeakingRef.current = false;
            setIsSelectionSpeaking(false);
            setSelectionSpeakingCharIndex(null);
         }
     }
  }, [selectedText]);

  const handleSelectionChange = () => {
    // Add a slight delay to allow mobile selection to settle
    setTimeout(() => {
      const selection = window.getSelection();
      if (selection && !selection.isCollapsed && selection.toString().trim() !== "") {
        // Ensure the selection is within our container
        if (containerRef.current && !containerRef.current.contains(selection.anchorNode)) {
          return;
        }
        
        // Ignore selection inside the floating button itself
        const anchorEl = selection.anchorNode?.nodeType === 3 ? selection.anchorNode.parentElement : (selection.anchorNode as Element);
        if (anchorEl?.closest('#floating-audio-btn')) {
          return;
        }
        
        const text = selection.toString().replace(/\s+/g, '');
        if (text === "") return;
        
        try {
          const range = selection.getRangeAt(0);
          const rect = range.getBoundingClientRect();
          const containerRect = containerRef.current?.getBoundingClientRect();
  
          if (containerRect && rect.width > 0) {
            const rawLeft = rect.left - containerRect.left + rect.width / 2;
            const halfMenuWidth = Math.min(155, (containerRect.width || 320) / 2 - 8);
            const clampedLeft = Math.max(
              halfMenuWidth,
              Math.min((containerRect.width || 320) - halfMenuWidth, rawLeft)
            );
            const scrollTop = containerRef.current?.scrollTop || 0;
            setSelectionRect({
              top: Math.max(scrollTop + 4, rect.top - containerRect.top + scrollTop - 55),
              left: clampedLeft,
            });
            setSelectedText(text);
            
            // Only reset if text actually changed to avoid losing state on slight drag
            setSelectionScore(prev => prev); 
          }
        } catch(e) {}
      }
    }, 100);
  };

  useEffect(() => {
    document.addEventListener("selectionchange", handleSelectionChange);
    return () => document.removeEventListener("selectionchange", handleSelectionChange);
  }, []);

  const handleMouseUp = () => {
    const selection = window.getSelection();
    if (!selection || selection.isCollapsed || selection.toString().trim() === "") {
      selectionSessionRef.current += 1;
      selectionEvalAbortRef.current?.abort();
      selectionTextAbortRef.current?.abort();
      setSelectedText("");
      setSelectionRect(null);
      setSelectionScore(null);
      setSelectionFeedback(null);
      setSelectionMispronounced([]);
      setSelectionErrorReasons({});
      setSelectionAudioBase64(null);
      setSelectionErrorAnalysisResult(null);
      setRecordedAudioUrl(null);
      setSelectionTranslation(null);
      setSelectionGrammar(null);
      setIsSelectionEvaluating(false);
      setIsAnalyzingSelectionErrors(false);
      setIsTranslatingSelection(false);
      setIsAnalyzingGrammar(false);
    }
  };

  useEffect(() => {
    const handleDocumentMouseDown = (e: MouseEvent) => {
      // Clear selection if clicking outside the container and outside the floating button
      if (
        containerRef.current && 
        !containerRef.current.contains(e.target as Node) &&
        !(e.target as Element).closest("#floating-audio-btn")
      ) {
        selectionSessionRef.current += 1;
        selectionEvalAbortRef.current?.abort();
        selectionTextAbortRef.current?.abort();
        setSelectedText("");
        setSelectionRect(null);
        setSelectionScore(null);
        setSelectionFeedback(null);
        setSelectionMispronounced([]);
        setSelectionErrorReasons({});
        setSelectionAudioBase64(null);
        setSelectionErrorAnalysisResult(null);
        setRecordedAudioUrl(null);
        setSelectionTranslation(null);
        setSelectionGrammar(null);
      }
    };
    document.addEventListener("mousedown", handleDocumentMouseDown);
    return () => {
      document.removeEventListener("mousedown", handleDocumentMouseDown);
    };
  }, []);

  const longPressTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const longPressTriggeredRef = useRef<boolean>(false);

  const handleWordContextMenu = (e: React.MouseEvent | { currentTarget: HTMLElement | null; clientX: number; clientY: number; preventDefault?: () => void; stopPropagation?: () => void }, token: Token, mode: 'info' | 'tools' | 'details' = 'info', tokenIdx?: number) => {
    e.preventDefault?.();
    e.stopPropagation?.();

    const resolvedToken = mergeTokenWithDictionaries(
      token,
      savedWordsByText.get(token.text),
      safeCustomDict[token.text],
      liveWordLookups[token.text]
    );

    // Tự động phát âm và phóng to nhẹ từ vựng khi nhấp vào
    if (resolvedToken.type === "word" || /[\u4e00-\u9fa5]/.test(resolvedToken.text)) {
      if (tokenIdx !== undefined) {
        setActiveSpeakingTokenIndex(tokenIdx);
      }
      speakMandarin(resolvedToken.text).finally(() => {
        if (isMountedRef.current) {
          setActiveSpeakingTokenIndex(prev => (prev === tokenIdx ? null : prev));
        }
      });
    }

    // Reset recording, abort stale evals, and clear prior word evaluation on new menu open
    contextWordSessionRef.current += 1;
    contextEvalAbortRef.current?.abort();
    if (isContextRecording) {
      contextMediaRecorderRef.current?.stop();
      setIsContextRecording(false);
    }
    setIsContextEvaluating(false);
    setIsAnalyzingContextErrors(false);
    setContextScore(null);
    setContextFeedback(null);
    setContextAudioUrl(null);
    setContextAudioBase64(null);
    setContextMispronounced([]);
    setContextErrorReasons({});
    setContextErrorAnalysisResult(null);

    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const padding = 12;
    const menuWidth = mode === 'tools' ? Math.min(320, vw - padding * 2) : Math.min(260, vw - padding * 2);

    const rect = (e.currentTarget as HTMLElement)?.getBoundingClientRect?.();
    const centerX = rect ? (rect.left + rect.width / 2) : e.clientX;
    let x = centerX - menuWidth / 2;
    if (x + menuWidth > vw - padding) {
      x = vw - menuWidth - padding;
    }
    if (x < padding) x = padding;

    const anchorTop = rect ? rect.top : e.clientY;
    const anchorBottom = rect ? rect.bottom : e.clientY;

    // Check if there is enough space above the word (accounting for sticky header 52px)
    const requiredSpaceAbove = mode === 'tools' ? 80 : 195;
    const bottomSafeInset = vw < 640 ? 76 : 16;
    const spaceBelow = vh - anchorBottom - bottomSafeInset;
    const canFitAbove = anchorTop >= requiredSpaceAbove || (anchorTop > spaceBelow && anchorTop >= 120);

    let top: number | undefined;
    let bottom: number | undefined;

    if (canFitAbove) {
      bottom = Math.max(bottomSafeInset, vh - anchorTop + 8);
    } else {
      top = Math.min(vh - bottomSafeInset - 140, anchorBottom + 8);
    }

    setWordContextMenu({
      token: resolvedToken,
      x,
      top,
      bottom,
      mode,
    });

    // Nếu từ vẫn chưa có nghĩa tiếng Việt thực sự sau khi đồng bộ từ điển, tự động tra API bổ sung
    const syncedCheck = resolveSyncedWordData(resolvedToken.text, {
      savedWord: savedWordsByText.get(resolvedToken.text),
      customEntry: safeCustomDict[resolvedToken.text],
      extraEntry: liveWordLookups[resolvedToken.text],
      token: resolvedToken,
    });
    if (
      mode === 'info' &&
      !syncedCheck.translation &&
      /[\u4e00-\u9fa5]/.test(resolvedToken.text) &&
      !pendingWordLookupsRef.current.has(resolvedToken.text)
    ) {
      pendingWordLookupsRef.current.add(resolvedToken.text);
      fetch('/api/lookup-word', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ word: resolvedToken.text }),
      })
        .then((r) => (r.ok ? r.json() : null))
        .then((data) => {
          if (!isMountedRef.current || !data) return;
          const nextSynced = resolveSyncedWordData(resolvedToken.text, {
            savedWord: savedWordsByText.get(resolvedToken.text),
            customEntry: safeCustomDict[resolvedToken.text],
            extraEntry: data,
            token: resolvedToken,
          });
          const enrichedPatch: Partial<Token> = {
            ...(nextSynced.pinyin ? { pinyin: nextSynced.pinyin } : {}),
            ...(nextSynced.translation ? { translation: nextSynced.translation } : {}),
            ...(nextSynced.partOfSpeech ? { partOfSpeech: nextSynced.partOfSpeech } : {}),
            ...(nextSynced.hskLevel ? { hskLevel: nextSynced.hskLevel } : {}),
            ...(nextSynced.example ? { example: nextSynced.example } : {}),
          };
          setLiveWordLookups((prev) => ({
            ...prev,
            [resolvedToken.text]: enrichedPatch,
          }));
          setWordContextMenu((prev) => {
            if (!prev || prev.token.text !== resolvedToken.text) return prev;
            return {
              ...prev,
              token: {
                ...prev.token,
                ...enrichedPatch,
              },
            };
          });
        })
        .catch(() => {})
        .finally(() => {
          pendingWordLookupsRef.current.delete(resolvedToken.text);
        });
    }
  };

  const handleToggleRecordContextWord = async (textToPractice: string) => {
    if (isContextRecording) {
      contextMediaRecorderRef.current?.stop();
      setIsContextRecording(false);
    } else {
      const reqSession = ++contextWordSessionRef.current;
      contextEvalAbortRef.current?.abort();
      try {
        const stream = await getMicrophoneStream();
        if (!isMountedRef.current || contextWordSessionRef.current !== reqSession) return;
        const mediaRecorder = new MediaRecorder(stream);
        contextMediaRecorderRef.current = mediaRecorder;
        contextAudioChunksRef.current = [];

        mediaRecorder.ondataavailable = (event) => {
          if (event.data.size > 0) {
            contextAudioChunksRef.current.push(event.data);
          }
        };

        mediaRecorder.onstop = async () => {
          const capturedTranscript = contextRecognizerRef.current?.stop() || "";
          contextRecognizerRef.current = null;
          if (!isMountedRef.current || contextWordSessionRef.current !== reqSession) return;
          const audioBlob = new Blob(contextAudioChunksRef.current, { type: mediaRecorder.mimeType });
          const url = URL.createObjectURL(audioBlob);
          setContextAudioUrl(url);
          const acousticHintsPromise = analyzeRecordedAudioBlob(audioBlob, textToPractice);

          const reader = new FileReader();
          reader.readAsDataURL(audioBlob);
          reader.onloadend = async () => {
            if (!isMountedRef.current || contextWordSessionRef.current !== reqSession) return;
            const base64data = reader.result?.toString().split(',')[1];
            if (base64data) {
              setContextAudioBase64(base64data);
              setContextMimeType(mediaRecorder.mimeType || "audio/webm");
              setIsContextEvaluating(true);
              setContextScore(null);
              setContextFeedback(null);
              setContextScoreExplanation(null);
              setContextScoringSource(null);
              setContextWordScores([]);
              setContextRecognizedText(capturedTranscript);
              setContextMispronounced([]);
              setContextErrorReasons({});
              setContextErrorAnalysisResult(null);
              const controller = new AbortController();
              contextEvalAbortRef.current = controller;
              try {
                const acousticHints = await acousticHintsPromise;
                const res = await fetch("/api/evaluate-pronunciation", {
                  method: "POST",
                  headers: { "Content-Type": "application/json" },
                  body: JSON.stringify({
                    audioBase64: base64data,
                    mimeType: mediaRecorder.mimeType,
                    text: textToPractice,
                    recognizedText: capturedTranscript || undefined,
                    acousticHints: acousticHints || undefined,
                  }),
                  signal: controller.signal
                });
                const data = await res.json();
                if (!controller.signal.aborted && isMountedRef.current && contextWordSessionRef.current === reqSession && data.score !== undefined) {
                  setContextScore(data.score);
                  setContextFeedback(data.feedback);
                  setContextScoreExplanation(data.scoreExplanation || null);
                  setContextScoringSource(data.scoringSource || null);
                  setContextWordScores(Array.isArray(data.wordScores) ? data.wordScores : []);
                  setContextMispronounced(data.mispronounced || []);
                  setContextErrorReasons(data.errorReasons || {});
                }
              } catch (error: any) {
                if (error?.name !== 'AbortError') {
                  console.warn("Evaluation warning:", error);
                }
              } finally {
                if (!controller.signal.aborted && isMountedRef.current && contextWordSessionRef.current === reqSession) {
                  setIsContextEvaluating(false);
                }
              }
            }
          };
        };

        const recCtrl = createChineseSpeechRecognizer();
        contextRecognizerRef.current = recCtrl;
        recCtrl.start();
        mediaRecorder.start();
        setIsContextRecording(true);
        setContextScore(null);
        setContextFeedback(null);
        setContextScoreExplanation(null);
        setContextScoringSource(null);
        setContextWordScores([]);
        setContextRecognizedText("");
        setContextAudioUrl(null);
        setContextAudioBase64(null);
        setContextMispronounced([]);
        setContextErrorReasons({});
        setContextErrorAnalysisResult(null);
      } catch (err) {
        console.warn("Lỗi microphone:", err);
        alert("Không thể truy cập microphone. Vui lòng cấp quyền.");
      }
    }
  };

  const handleAnalyzeContextErrors = async (textToAnalyze: string, e?: React.MouseEvent) => {
    if (e) {
      e.preventDefault();
      e.stopPropagation();
    }
    if (!textToAnalyze || contextScore === null) return;
    const reqSession = contextWordSessionRef.current;
    contextEvalAbortRef.current?.abort();
    const controller = new AbortController();
    contextEvalAbortRef.current = controller;
    setIsAnalyzingContextErrors(true);
    try {
      const res = await fetch("/api/analyze-pronunciation-errors", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          audioBase64: contextAudioBase64,
          mimeType: contextMimeType,
          text: textToAnalyze,
          recognizedText: contextRecognizedText || undefined,
          score: contextScore,
          wordScores: contextWordScores,
          mispronounced: contextMispronounced,
          errorReasons: contextErrorReasons
        }),
        signal: controller.signal
      });
      if (res.ok) {
        const data = await res.json();
        if (!controller.signal.aborted && isMountedRef.current && contextWordSessionRef.current === reqSession) {
          setContextErrorAnalysisResult(data);
        }
      }
    } catch (err: any) {
      if (err?.name !== 'AbortError') {
        console.warn("Analyze context errors warning:", err);
      }
    } finally {
      if (!controller.signal.aborted && isMountedRef.current && contextWordSessionRef.current === reqSession) {
        setIsAnalyzingContextErrors(false);
      }
    }
  };

  const handleTogglePlayContextAudio = (e?: React.MouseEvent) => {
    if (e) {
      e.preventDefault();
      e.stopPropagation();
    }
    if (contextAudioPlayerRef.current) {
      if (isContextPlaying) {
        contextAudioPlayerRef.current.pause();
        contextAudioPlayerRef.current.currentTime = 0;
        setIsContextPlaying(false);
      } else {
        contextAudioPlayerRef.current.play().catch(console.error);
        setIsContextPlaying(true);
      }
    }
  };

  useEffect(() => {
    if (contextAudioUrl) {
      if (contextAudioPlayerRef.current) {
        contextAudioPlayerRef.current.pause();
      }
      try {
        const audio = new Audio(contextAudioUrl);
        audio.onended = () => setIsContextPlaying(false);
        audio.onerror = () => setIsContextPlaying(false);
        contextAudioPlayerRef.current = audio;
      } catch (err) {
        console.error("Context audio init error:", err);
      }
    } else {
      if (contextAudioPlayerRef.current) {
        contextAudioPlayerRef.current.pause();
        contextAudioPlayerRef.current = null;
      }
      setIsContextPlaying(false);
    }
    return () => {
      if (contextAudioPlayerRef.current) {
        contextAudioPlayerRef.current.pause();
      }
      if (contextAudioUrl) {
        URL.revokeObjectURL(contextAudioUrl);
      }
    };
  }, [contextAudioUrl]);

  useEffect(() => {
    const handleDocumentClick = (e: MouseEvent) => {
      if (wordContextMenu?.mode === 'details') return;
      if (contextMenuRef.current && !contextMenuRef.current.contains(e.target as Node)) {
        contextEvalAbortRef.current?.abort();
        setWordContextMenu(null);
        if (isContextRecording) {
          contextMediaRecorderRef.current?.stop();
          setIsContextRecording(false);
        }
      }
    };

    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        if (youglishWord || googleImagesWord || isRadicalBreakdownOpen) return;
        e.preventDefault();
        e.stopPropagation();
        contextEvalAbortRef.current?.abort();
        setWordContextMenu(null);
        if (isContextRecording) {
          contextMediaRecorderRef.current?.stop();
          setIsContextRecording(false);
        }
      }
    };

    const handleScrollOrWheel = (e: Event) => {
      if (wordContextMenu?.mode === 'details') return;
      if (contextMenuRef.current && contextMenuRef.current.contains(e.target as Node)) {
        return;
      }
      contextEvalAbortRef.current?.abort();
      setWordContextMenu(null);
      if (isContextRecording) {
        contextMediaRecorderRef.current?.stop();
        setIsContextRecording(false);
      }
    };

    if (wordContextMenu) {
      document.addEventListener("mousedown", handleDocumentClick);
      document.addEventListener("keydown", handleKeyDown);
      window.addEventListener("scroll", handleScrollOrWheel, true);
      window.addEventListener("wheel", handleScrollOrWheel, { passive: true });
      window.addEventListener("touchmove", handleScrollOrWheel, { passive: true });
    }

    return () => {
      document.removeEventListener("mousedown", handleDocumentClick);
      document.removeEventListener("keydown", handleKeyDown);
      window.removeEventListener("scroll", handleScrollOrWheel, true);
      window.removeEventListener("wheel", handleScrollOrWheel);
      window.removeEventListener("touchmove", handleScrollOrWheel);
    };
  }, [wordContextMenu, isContextRecording, youglishWord, googleImagesWord, isRadicalBreakdownOpen]);

  // Tự động căn chỉnh lại vị trí bảng tra từ sau khi render để không bao giờ tràn mép màn hình điện thoại
  useEffect(() => {
    if (!wordContextMenu || !contextMenuRef.current) return;
    const el = contextMenuRef.current;
    const rect = el.getBoundingClientRect();
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const pad = 12;
    const bottomSafe = vw < 640 ? 74 : 12;

    if (rect.right > vw - pad) {
      el.style.left = `${Math.max(pad, vw - rect.width - pad)}px`;
    } else if (rect.left < pad) {
      el.style.left = `${pad}px`;
    }

    if (rect.bottom > vh - bottomSafe) {
      if (wordContextMenu.top !== undefined) {
        el.style.top = `${Math.max(56, vh - bottomSafe - rect.height)}px`;
      }
    }
    if (rect.top < 54) {
      if (wordContextMenu.bottom !== undefined) {
        el.style.bottom = 'auto';
        el.style.top = '56px';
      }
    }
  }, [wordContextMenu]);

  const effectiveSpeakingCharIndex = (speakingCharIndex !== undefined && speakingCharIndex !== null)
    ? speakingCharIndex
    : selectionSpeakingCharIndex;

  const unlearnedSavedWordSet = useMemo(() => {
    const set = new Set<string>();
    if (!Array.isArray(savedWords)) return set;
    for (const w of savedWords) {
      if (w && w.text && !w.isKnown && !w.isSuspended) set.add(w.text);
    }
    return set;
  }, [savedWords]);

  const staticTokenData = useMemo(() => {
    let currStart = 0;
    const tIndices = tokens.map(t => {
      const s = currStart;
      currStart += typeof t?.text === "string" ? t.text.length : 0;
      return s;
    });

    const sRanges: Array<{ start: number; end: number }> = [];
    const isNewlineTok = (t: Token) => t.text.includes("\n") || t.text.includes("\r");
    const isInlineSpaceTok = (t: Token) => t.type === "whitespace" && !isNewlineTok(t);
    const isSentenceEndPunc = (t: Token) => {
      if (t.type !== "punctuation" && !/^[。！？!?；;…\.]+$/.test(t.text.trim())) {
        return false;
      }
      const txt = t.text.trim();
      if (!txt) return false;
      if (/[。！？!?；;…]/.test(txt)) return true;
      if (/^\.+$/.test(txt)) return true;
      return false;
    };
    const isClosingAttachPunc = (t: Token) =>
      (t.type === "punctuation" || /^["”’」』）)》】！？!。]+$/.test(t.text.trim())) &&
      /^["”’」』）)》】！？!。\.\s]*$/.test(t.text) &&
      t.text.trim().length > 0 &&
      !isNewlineTok(t);

    let sentStart = -1;
    const finalizeSentence = (endIdx: number) => {
      if (sentStart === -1) return;
      let s = sentStart;
      let e = endIdx;
      while (s <= e && (isInlineSpaceTok(tokens[s]) || isNewlineTok(tokens[s]))) s++;
      while (e >= s && (isInlineSpaceTok(tokens[e]) || isNewlineTok(tokens[e]))) e--;
      if (s <= e) {
        sRanges.push({ start: s, end: e });
      }
      sentStart = -1;
    };

    for (let i = 0; i < tokens.length; i++) {
      const t = tokens[i];
      if (isNewlineTok(t)) {
        finalizeSentence(i - 1);
        continue;
      }
      if (sentStart === -1) {
        if (isInlineSpaceTok(t)) continue;
        sentStart = i;
      }
      const isDotDecimal =
        t.text.trim() === "." &&
        i > 0 && /\d$/.test(tokens[i - 1].text) &&
        i < tokens.length - 1 && /^\d/.test(tokens[i + 1].text);

      if (!isDotDecimal && isSentenceEndPunc(t)) {
        let endIdx = i;
        while (endIdx + 1 < tokens.length && isClosingAttachPunc(tokens[endIdx + 1])) {
          endIdx++;
        }
        finalizeSentence(endIdx);
        i = endIdx;
      }
    }
    if (sentStart !== -1) {
      finalizeSentence(tokens.length - 1);
    }

    // Xác định nhãn người nói (男： / 女：) và giới tính của từng token trong đoạn hội thoại
    const {
      dialogueLinePrefixMap: prefixMap,
      tokenGenderArray: tGenderArr,
      isSpeakerTagArr: speakerTagFlags,
    } = computeDialogueTokenMetadata(tokens, tIndices);

    const sStartMap = new Map<number, number>();
    for (let idx = 0; idx < sRanges.length; idx++) {
      sStartMap.set(sRanges[idx].start, idx);
    }

    return {
      tokenIndices: tIndices,
      totalCharsLength: currStart,
      sentenceRanges: sRanges,
      sentenceStartMap: sStartMap,
      dialogueLinePrefixMap: prefixMap,
      tokenGenderArray: tGenderArr,
      isSpeakerTagArr: speakerTagFlags,
    };
  }, [tokens]);

  const tokenPinyinParts = useMemo(() => {
    return tokens.map(token => {
      if (!token || token.type !== "word" || typeof token.text !== "string") return null;
      const chars = Array.from(token.text);
      const synced = resolveSyncedWordData(token.text, {
        savedWord: savedWordsByText.get(token.text),
        customEntry: safeCustomDict[token.text],
        extraEntry: liveWordLookups[token.text],
        token,
      });
      const resolvedPy = isValidPinyin(synced.pinyin) ? synced.pinyin : '';
      let pinyinParts: string[] = resolvedPy ? resolvedPy.trim().split(/\s+/) : [];
      if (pinyinParts.length !== chars.length && token.text) {
        try {
          pinyinParts = pinyin(token.text, { type: 'array' });
        } catch {
          pinyinParts = chars.map((_, idx) => (idx === 0 ? resolvedPy : ''));
        }
      }
      return { chars, pinyinParts };
    });
  }, [tokens, savedWordsByText, safeCustomDict, liveWordLookups]);

  const {
    tokenIndices,
    totalCharsLength,
    sentenceRanges,
    sentenceStartMap,
    dialogueLinePrefixMap,
    tokenGenderArray,
    isSpeakerTagArr,
  } = staticTokenData;

  const sentenceGroups = useMemo(
    () => groupTokensIntoSentences(tokens, isSpeakerTagArr, dialogueLinePrefixMap),
    [tokens, isSpeakerTagArr, dialogueLinePrefixMap]
  );
  const sentenceGenderArray = useMemo(() => {
    const result: Array<'male' | 'female' | 'other'> = new Array(tokens.length).fill('other');
    for (const group of sentenceGroups) {
      const gender =
        group.prefixGender ||
        (group.speakerTokenIndices.length > 0
          ? tokenGenderArray[group.speakerTokenIndices[0]] || 'other'
          : 'other');
      for (let index = group.firstTokenIndex; index <= group.lastTokenIndex; index++) {
        if (gender === 'male' || gender === 'female') result[index] = gender;
      }
    }
    return result;
  }, [sentenceGroups, tokenGenderArray, tokens.length]);

  const sentenceCacheKey = useMemo(
    () => buildSentenceCacheKey(sentenceGroups.map((g) => ({ rowIndex: g.rowIndex, zhText: g.zhText }))),
    [sentenceGroups]
  );

  const [sentenceTranslations, setSentenceTranslations] = useState<Record<number, string>>(
    () => getCachedPassageTranslations(sentenceCacheKey) || {}
  );
  const [isTranslatingSentences, setIsTranslatingSentences] = useState<boolean>(false);

  useEffect(() => {
    const cached = getCachedPassageTranslations(sentenceCacheKey);
    if (cached) {
      setSentenceTranslations(cached);
    } else {
      setSentenceTranslations({});
    }

    if (!showSentenceTranslation || isLoading || tokens.length === 0) {
      setIsTranslatingSentences(false);
      return;
    }

    const translatable = sentenceGroups.filter((g) => isTranslatableSentenceText(g.zhText));
    if (translatable.length === 0) {
      setSentenceTranslations({});
      setIsTranslatingSentences(false);
      return;
    }

    if (cached && translatable.every((g) => Boolean(cached[g.rowIndex]))) {
      setIsTranslatingSentences(false);
      return;
    }

    const controller = new AbortController();
    setIsTranslatingSentences(true);

    const contextSummary = sentenceGroups
      .map((g) => g.zhText)
      .filter(Boolean)
      .join(" ")
      .slice(0, 800);

    translateSentenceBatch(
      translatable.map((g) => ({ rowIndex: g.rowIndex, zhText: g.zhText })),
      {
        cacheKey: sentenceCacheKey,
        contextSummary,
        signal: controller.signal,
        onPartialUpdate: (partial) => {
          if (!controller.signal.aborted && isMountedRef.current) {
            setSentenceTranslations(partial);
          }
        },
      }
    )
      .then((finalMap) => {
        if (!controller.signal.aborted && isMountedRef.current) {
          setSentenceTranslations(finalMap);
        }
      })
      .catch((err: any) => {
        if (err?.name !== "AbortError") {
          console.warn("Lỗi khi dịch nghĩa từng câu:", err);
        }
      })
      .finally(() => {
        if (!controller.signal.aborted && isMountedRef.current) {
          setIsTranslatingSentences(false);
        }
      });

    return () => {
      controller.abort();
    };
  }, [showSentenceTranslation, isLoading, tokens.length, sentenceGroups, sentenceCacheKey]);

  const { highlightedTokenIndex, activeSentenceRange } = useMemo(() => {
    let hTokenIdx = -1;
    if (effectiveSpeakingCharIndex !== undefined && effectiveSpeakingCharIndex !== null && tokenIndices.length > 0) {
      // Binary search O(log n) cho token chứa effectiveSpeakingCharIndex
      let lo = 0;
      let hi = tokenIndices.length - 1;
      while (lo <= hi) {
        const mid = (lo + hi) >> 1;
        const start = tokenIndices[mid];
        const nextStart = mid < tokenIndices.length - 1 ? tokenIndices[mid + 1] : totalCharsLength;
        if (effectiveSpeakingCharIndex < start) {
          hi = mid - 1;
        } else if (effectiveSpeakingCharIndex >= nextStart) {
          lo = mid + 1;
        } else {
          hTokenIdx = mid;
          break;
        }
      }
    }

    let aRange: { start: number; end: number } | null = null;
    if (effectiveSpeakingCharIndex !== undefined && effectiveSpeakingCharIndex !== null && sentenceRanges.length > 0) {
      if (hTokenIdx !== -1) {
        aRange = sentenceRanges.find(r => hTokenIdx >= r.start && hTokenIdx <= r.end) || null;
        if (!aRange) {
          for (let i = sentenceRanges.length - 1; i >= 0; i--) {
            if (hTokenIdx >= sentenceRanges[i].start) {
              aRange = sentenceRanges[i];
              break;
            }
          }
          if (!aRange) aRange = sentenceRanges[0];
        }
      } else if (effectiveSpeakingCharIndex >= totalCharsLength) {
        aRange = sentenceRanges[sentenceRanges.length - 1];
      } else if (effectiveSpeakingCharIndex >= 0) {
        aRange = sentenceRanges[0];
      }
    }

    return {
      highlightedTokenIndex: hTokenIdx,
      activeSentenceRange: aRange,
    };
  }, [tokenIndices, totalCharsLength, sentenceRanges, effectiveSpeakingCharIndex]);

  const activeRowIndex = useMemo(() => {
    if (!activeSentenceRange || sentenceGroups.length === 0) return -1;
    const targetIdx =
      highlightedTokenIndex !== -1 ? highlightedTokenIndex : activeSentenceRange.start;
    const exactMatch = sentenceGroups.findIndex(
      (g) => targetIdx >= g.firstTokenIndex && targetIdx <= g.lastTokenIndex
    );
    if (exactMatch !== -1) return exactMatch;
    return sentenceGroups.findIndex(
      (g) =>
        g.lastTokenIndex >= activeSentenceRange.start &&
        g.firstTokenIndex <= activeSentenceRange.end
    );
  }, [activeSentenceRange, highlightedTokenIndex, sentenceGroups]);

  const resolvedSpeechPlan = useMemo(() => {
    if (speechPlanSegments && speechPlanSegments.length > 0) {
      return speechPlanSegments;
    }
    return buildParagraphSpeechPlan(tokens, 'zh-CN-XiaoxiaoNeural').segments;
  }, [speechPlanSegments, tokens]);

  const sentenceStartTimes = useMemo(
    () => computeSentenceStartTimes(sentenceGroups, tokenIndices, resolvedSpeechPlan),
    [sentenceGroups, tokenIndices, resolvedSpeechPlan]
  );

  useLayoutEffect(() => {
    if (!activeSentenceRange || !containerRef.current) {
      setWrappedLineBounds(prev => (prev.rangeKey === '' ? prev : { rangeKey: '', starts: [], ends: [] }));
      return;
    }

    const measureLines = () => {
      const container = containerRef.current;
      if (!container || !activeSentenceRange) return;
      const els = Array.from(
        container.querySelectorAll<HTMLElement>('[data-sent-idx]')
      ).sort((a, b) => Number(a.dataset.sentIdx) - Number(b.dataset.sentIdx));

      if (els.length === 0) return;

      const starts: number[] = [];
      const ends: number[] = [];
      let currentRowTop: number | null = null;
      let prevIdx: number | null = null;

      for (const el of els) {
        const idx = Number(el.dataset.sentIdx);
        const top = el.getBoundingClientRect().top;
        if (currentRowTop === null) {
          currentRowTop = top;
          starts.push(idx);
        } else if (Math.abs(top - currentRowTop) > 12) {
          if (prevIdx !== null) ends.push(prevIdx);
          currentRowTop = top;
          starts.push(idx);
        }
        prevIdx = idx;
      }
      if (prevIdx !== null) ends.push(prevIdx);

      const newKey = `${activeSentenceRange.start}-${activeSentenceRange.end}:${starts.join(',')}|${ends.join(',')}`;
      setWrappedLineBounds(prev => (prev.rangeKey === newKey ? prev : { rangeKey: newKey, starts, ends }));
    };

    measureLines();
    window.addEventListener('resize', measureLines);
    return () => window.removeEventListener('resize', measureLines);
  }, [activeSentenceRange?.start, activeSentenceRange?.end, tokens, showPinyin, showHanzi, readingFontSize, showSentenceTranslation, sentenceTranslations]);

  useEffect(() => {
    updateScrollNavState();
    const el = containerRef.current;
    if (!el) return;
    const rafId = requestAnimationFrame(updateScrollNavState);
    const ro = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(updateScrollNavState) : null;
    ro?.observe(el);
    window.addEventListener('resize', updateScrollNavState);
    return () => {
      cancelAnimationFrame(rafId);
      ro?.disconnect();
      window.removeEventListener('resize', updateScrollNavState);
    };
  }, [tokens, showPinyin, showSentenceTranslation, showHanzi, readingFontSize, sentenceTranslations, isLoading]);

  const lastAutoScrolledRowRef = useRef<number>(-1);

  useEffect(() => {
    // Không tự cuộn trang khi bấm nút 男：/女： để nghe lại thủ công một dòng đơn lẻ
    if (activeRowIndex < 0 || lineSpeakingRowIndex !== null || !containerRef.current) {
      if (activeRowIndex < 0) lastAutoScrolledRowRef.current = -1;
      return;
    }

    if (lastAutoScrolledRowRef.current === activeRowIndex) {
      return;
    }
    lastAutoScrolledRowRef.current = activeRowIndex;

    const container = containerRef.current;
    let scrollParent: HTMLElement | null = container;
    while (scrollParent && scrollParent !== document.documentElement && scrollParent !== document.body) {
      const style = window.getComputedStyle(scrollParent);
      // Bỏ qua các thẻ giãn tự do (như #reading-desk) bị tràn vài px do hiệu ứng scale/bóng đổ
      const isTrueScrollContainer =
        (style.overflowY === 'auto' || style.overflowY === 'scroll') &&
        scrollParent.scrollHeight > scrollParent.clientHeight + 8 &&
        scrollParent.id !== 'reading-desk' &&
        scrollParent.id !== 'lesson-reading-desk';
      if (isTrueScrollContainer) break;
      scrollParent = scrollParent.parentElement;
    }
    if (scrollParent === document.documentElement || scrollParent === document.body) {
      scrollParent = null;
    }

    const headerEl = document.getElementById('app-header');
    const headerBottom = headerEl ? headerEl.getBoundingClientRect().bottom : 0;
    const scrollParentRect = scrollParent ? scrollParent.getBoundingClientRect() : null;
    const viewportTop = scrollParent && scrollParentRect
      ? Math.max(scrollParentRect.top + 8, headerBottom + 8)
      : headerBottom + 8;
    const viewportBottom = scrollParent && scrollParentRect
      ? Math.min(scrollParentRect.bottom - 8, window.innerHeight)
      : window.innerHeight;

    const rowNodes = Array.from(
      container.querySelectorAll<HTMLElement>('[data-sent-row]')
    )
      .map((el) => ({
        rowIndex: Number(el.dataset.sentRow),
        rect: el.getBoundingClientRect(),
      }))
      .sort((a, b) => a.rowIndex - b.rowIndex);

    if (rowNodes.length === 0) return;

    const activeEntry = rowNodes.find((r) => r.rowIndex === activeRowIndex);
    if (!activeEntry) return;

    const scrollByAmount = (deltaY: number) => {
      if (Math.abs(deltaY) < 4) return;
      if (scrollParent) {
        scrollParent.scrollBy({ top: deltaY, behavior: 'smooth' });
      } else {
        window.scrollBy({ top: deltaY, behavior: 'smooth' });
      }
    };

    // Nếu câu đang đọc bị khuất lên trên mép trên (vd: lặp lại về câu 1), cuộn lên để hiển thị lại
    if (activeEntry.rect.top < viewportTop - 4) {
      scrollByAmount(activeEntry.rect.top - (viewportTop + 12));
      return;
    }

    // Câu đầu tiên (index 0): giữ nguyên nếu đang nhìn thấy
    if (activeRowIndex === 0) {
      if (activeEntry.rect.bottom > viewportBottom - 16) {
        scrollByAmount(activeEntry.rect.bottom - (viewportBottom - 24));
      }
      return;
    }

    // Từ câu thứ 2 trở đi (activeRowIndex >= 1): cuộn xuống câu tiếp theo lặp lại cho đến cuối đoạn
    const prevEntry = rowNodes.find((r) => r.rowIndex === activeRowIndex - 1);
    const nextEntry = rowNodes.find((r) => r.rowIndex === activeRowIndex + 1);
    const stepToNextSentence = nextEntry
      ? Math.max(0, nextEntry.rect.top - activeEntry.rect.top)
      : prevEntry
      ? Math.max(0, activeEntry.rect.top - prevEntry.rect.top)
      : activeEntry.rect.height;

    const maxSafeKeepActiveVisible = Math.max(0, activeEntry.rect.top - (viewportTop + 12));
    const ensureNextVisible = nextEntry
      ? Math.max(0, nextEntry.rect.bottom - (viewportBottom - 24))
      : Math.max(0, activeEntry.rect.bottom - (viewportBottom - 24));

    const scrollDelta = Math.max(
      Math.min(stepToNextSentence, maxSafeKeepActiveVisible),
      ensureNextVisible
    );
    scrollByAmount(scrollDelta);
  }, [activeRowIndex, lineSpeakingRowIndex, sentenceGroups]);

  if (isLoading) {
    return (
      <div className="flex flex-col items-center justify-center py-20 px-4 space-y-4 text-center">
        <div className="relative">
          <div className="w-16 h-16 border-4 border-amber-100 border-t-amber-500 rounded-full animate-spin" />
          <Sparkles className="w-6 h-6 text-amber-500 animate-pulse absolute top-1/2 left-1/2 transform -translate-x-1/2 -translate-y-1/2" />
        </div>
        <div className="space-y-1.5 max-w-sm">
          <p className="text-lg font-semibold text-slate-700 dark:text-slate-200">
            Đang tải bài đọc...
          </p>
        </div>
      </div>
    );
  }

  if (tokens.length === 0) {
    return (
      <div className="flex flex-col items-center justify-center py-24 px-4 text-center border-2 border-dashed border-slate-200 dark:border-slate-800 rounded-3xl bg-slate-50/50 dark:bg-slate-900/30">
        <MessageCircleCode className="w-12 h-12 text-slate-300 dark:text-slate-700 mb-4" />
        <h3 className="text-lg font-semibold text-slate-700 dark:text-slate-200 mb-1">
          Chưa có bài văn nào được nạp
        </h3>
        <p className="text-sm text-slate-400 dark:text-slate-500 max-w-xs">
          Nhập đoạn văn của riêng bạn ở ô bên trái hoặc nhấp chọn một bài khoá có sẵn để trải nghiệm học tập đỉnh cao!
        </p>
      </div>
    );
  }

  const activeSentencePrefix = activeSentenceRange
    ? `${activeSentenceRange.start}-${activeSentenceRange.end}:`
    : '';
  const hasMeasuredLines = Boolean(
    activeSentenceRange && wrappedLineBounds.rangeKey.startsWith(activeSentencePrefix)
  );
  const firstActiveSentIdx = (() => {
    if (!activeSentenceRange) return 0;
    let s = activeSentenceRange.start;
    while (
      s <= activeSentenceRange.end &&
      (isSpeakerTagArr[s] ||
        (tokens[s]?.type === "whitespace" && !tokens[s]?.text.includes("\n") && !tokens[s]?.text.includes("\r")))
    ) {
      s++;
    }
    return s <= activeSentenceRange.end ? s : activeSentenceRange.start;
  })();
  const measuredStarts = hasMeasuredLines
    ? wrappedLineBounds.starts
    : activeSentenceRange
    ? [firstActiveSentIdx]
    : [];
  const measuredEnds = hasMeasuredLines
    ? wrappedLineBounds.ends
    : activeSentenceRange
    ? [activeSentenceRange.end]
    : [];

  const activeSentenceGender: 'male' | 'female' | 'other' = activeSentenceRange
    ? (
        tokenGenderArray[activeSentenceRange.start] !== 'other'
          ? tokenGenderArray[activeSentenceRange.start]
          : sentenceGenderArray.slice(activeSentenceRange.start, activeSentenceRange.end + 1)
              .find((gender) => gender === 'male' || gender === 'female') || 'other'
      )
    : 'other';

  const activeSentenceBgClass =
    activeSentenceGender === 'male'
      ? (readingTheme === 'dark' ? 'bg-[#172554]/80' : readingTheme === 'sepia' ? 'bg-[#E6ECF5]' : 'bg-[#EFF6FF]')
      : activeSentenceGender === 'female'
      ? (readingTheme === 'dark' ? 'bg-[#3B172B]' : readingTheme === 'sepia' ? 'bg-[#F5E4EC]' : 'bg-[#FDF2F8]')
      : (readingTheme === 'dark' ? 'bg-[#152E3A]' : readingTheme === 'sepia' ? 'bg-[#EFE4CE]' : 'bg-[#EBFBF8]');

  const getTokenSentenceClasses = (
    idx: number,
    basePad: 'word' | 'punc' | 'space' | 'prefix' | 'speakerWord' | 'speakerColon'
  ) => {
    if (!activeSentenceRange || idx < firstActiveSentIdx || idx > activeSentenceRange.end) {
      return null;
    }
    const isRowStart = measuredStarts.includes(idx);
    const isRowEnd = measuredEnds.includes(idx);

    const radius =
      isRowStart && isRowEnd
        ? "rounded-xl"
        : isRowStart
        ? "rounded-l-xl"
        : isRowEnd
        ? "rounded-r-xl"
        : "rounded-none";

    // Zero horizontal border width on interior seams -> eliminates all vertical seams/miters!
    const borderWidths =
      isRowStart && isRowEnd
        ? "border"
        : isRowStart
        ? "border-y border-l border-r-0"
        : isRowEnd
        ? "border-y border-r border-l-0"
        : "border-y border-x-0";

    const borderColors =
      activeSentenceGender === 'male'
        ? (readingTheme === 'dark' ? 'border-sky-400/65' : readingTheme === 'sepia' ? 'border-blue-600/55' : 'border-blue-500/70')
        : activeSentenceGender === 'female'
        ? (readingTheme === 'dark' ? 'border-pink-400/65' : readingTheme === 'sepia' ? 'border-pink-600/55' : 'border-pink-500/70')
        : (readingTheme === 'dark' ? 'border-teal-400/65' : readingTheme === 'sepia' ? 'border-teal-600/55' : 'border-teal-500/70');

    // Compensate 1px edge border so token horizontal width stays balanced
    const paddingClass =
      basePad === 'prefix'
        ? `${isRowStart ? 'pl-[3px]' : 'pl-1'} pr-2`
        : basePad === 'speakerWord'
        ? `${isRowStart ? 'pl-[3px]' : 'pl-1'} pr-0`
        : basePad === 'speakerColon'
        ? `pl-0 ${isRowEnd ? 'pr-[7px]' : 'pr-2'}`
        : basePad === 'word'
        ? `${isRowStart ? 'pl-[2px] max-sm:pl-0' : 'pl-[3px] max-sm:pl-[1px]'} ${isRowEnd ? 'pr-[2px] max-sm:pr-0' : 'pr-[3px] max-sm:pr-[1px]'}`
        : basePad === 'punc'
        ? `${isRowStart ? 'pl-[1px]' : 'pl-0.5'} ${isRowEnd ? 'pr-[1px]' : 'pr-0.5'}`
        : `${isRowStart ? 'pl-0' : ''} ${isRowEnd ? 'pr-0' : ''}`;

    return {
      radius,
      borderWidths,
      borderColors,
      paddingClass,
    };
  };

  const themeCanvasClass =
    readingTheme === 'sepia'
      ? 'bg-[#FBF7EE] border-[#E8DEC8] text-[#2C221E]'
      : readingTheme === 'dark'
      ? 'bg-[#1E2430] border-slate-700/80 text-[#F1F5F9]'
      : 'bg-white border-slate-100 text-slate-900';

  const readingFontStyles: Record<
    'sm' | 'md' | 'lg' | 'xl',
    { hanzi: string; pinyin: string; lineSpacing: string; translation: string }
  > = {
    sm: {
      hanzi: 'text-[0.875rem] sm:text-[0.95rem] md:text-[1.05rem]',
      pinyin: 'text-[8px] sm:text-[9px] md:text-[10px] h-3 md:h-3.5',
      lineSpacing: 'leading-[1.85] sm:leading-[2.05] md:leading-[2.25]',
      translation: 'text-[11px] sm:text-[12px]',
    },
    md: {
      hanzi: 'text-[1rem] sm:text-[1.1rem] md:text-[1.2rem]',
      pinyin: 'text-[8.5px] sm:text-[9.5px] md:text-[10.5px] h-3.5 md:h-4',
      lineSpacing: 'leading-[1.95] sm:leading-[2.15] md:leading-[2.4]',
      translation: 'text-[12px] sm:text-[13px]',
    },
    lg: {
      hanzi: 'text-[1.15rem] sm:text-[1.3rem] md:text-[1.45rem]',
      pinyin: 'text-[9.5px] sm:text-[10.5px] md:text-[12px] h-4 md:h-4.5',
      lineSpacing: 'leading-[2.1] sm:leading-[2.35] md:leading-[2.6]',
      translation: 'text-[13px] sm:text-[14px]',
    },
    xl: {
      hanzi: 'text-[1.35rem] sm:text-[1.55rem] md:text-[1.75rem]',
      pinyin: 'text-[10.5px] sm:text-[11.5px] md:text-[13px] h-4.5 md:h-5',
      lineSpacing: 'leading-[2.25] sm:leading-[2.55] md:leading-[2.8]',
      translation: 'text-[14px] sm:text-[15px]',
    },
  };

  const activeFontStyle = readingFontStyles[readingFontSize] || readingFontStyles.md;
  const hanziSizeClass = activeFontStyle.hanzi;
  const pinyinSizeClass = activeFontStyle.pinyin;
  const lineSpacingClass = activeFontStyle.lineSpacing;
  const translationSizeClass = activeFontStyle.translation;

  const baseHanziColor =
    readingTheme === 'sepia'
      ? 'text-[#2C221E]'
      : readingTheme === 'dark'
      ? 'text-[#F1F5F9]'
      : 'text-[#0F172A]';

  const basePinyinColor =
    readingTheme === 'sepia'
      ? 'text-[#2C221E]'
      : readingTheme === 'dark'
      ? 'text-[#F1F5F9]'
      : 'text-black';

  const viTranslationColor =
    readingTheme === 'sepia'
      ? 'text-[#6B5B4B]'
      : readingTheme === 'dark'
      ? 'text-slate-400'
      : 'text-slate-500';

  return (
    <div className={`relative flex-1 min-h-0 flex flex-col ${containerClassName}`}>
      <div 
        data-reading-theme={readingTheme}
        className={`relative p-2 sm:p-4 md:p-5 rounded-2xl md:rounded-3xl border shadow-sm min-h-0 flex-1 overflow-y-auto reader-scrollbar transition-colors duration-200 ${themeCanvasClass}`}
        ref={containerRef}
        onScroll={() => {
          updateScrollNavState();
          hideTimeHint();
        }}
        onMouseUp={handleMouseUp}
      >
      {/* Floating Audio Button for Selection */}
      {selectedText && selectionRect && (
        <div
          id="floating-audio-btn"
          className="absolute z-50 transform -translate-x-1/2 flex flex-col bg-white dark:bg-slate-900 shadow-xl border border-slate-200 dark:border-slate-700 rounded-xl overflow-hidden max-w-[calc(100vw-24px)] animate-in fade-in zoom-in duration-200"
          style={{ top: selectionRect.top, left: selectionRect.left }}
          onMouseDown={(e) => e.stopPropagation()}
          onMouseUp={(e) => e.stopPropagation()}
        >
          <div className="flex items-center w-full border-b border-slate-100 dark:border-slate-800 bg-white dark:bg-slate-900">
              <button
                onClick={handlePlaySelection}
                className={`flex-1 p-3 flex items-center justify-center gap-1.5 transition-colors min-w-[48px] min-h-[48px] ${
                  isSelectionSpeaking ? 'bg-sky-50 dark:bg-sky-950/60 text-sky-600 dark:text-sky-400' : 'hover:bg-sky-50/50 dark:hover:bg-sky-950/30 text-sky-500 dark:text-sky-400 hover:text-sky-600'
                }`}
                title={isSelectionSpeaking ? "Dừng đọc" : "Nghe đoạn đã chọn"}
              >
                {isSelectionSpeaking ? <Pause className="w-4 h-4 animate-pulse" /> : <Volume2 className="w-4 h-4" />}
              </button>
              <button
                onClick={handleToggleRecordSelection}
                className={`flex-1 p-3 flex items-center justify-center border-l border-slate-100 dark:border-slate-800 transition-colors min-w-[48px] min-h-[48px] ${
                  isSelectionRecording ? 'bg-rose-50 dark:bg-rose-950/60 text-rose-600 dark:text-rose-400' : 'hover:bg-rose-50/50 dark:hover:bg-rose-950/30 text-rose-500 dark:text-rose-400 hover:text-rose-600'
                }`}
                title={isSelectionRecording ? "Dừng ghi âm" : "Luyện đọc đoạn này"}
              >
                {isSelectionRecording ? <Square className="w-4 h-4 fill-current animate-pulse" /> : <Mic className="w-4 h-4" />}
              </button>
              <button
                onClick={() => setIsSelectionLooping(!isSelectionLooping)}
                className={`flex-1 p-3 flex items-center justify-center border-l border-slate-100 dark:border-slate-800 transition-colors min-w-[48px] min-h-[48px] ${
                  isSelectionLooping ? 'bg-violet-50 dark:bg-violet-950/60 text-violet-600 dark:text-violet-400' : 'hover:bg-violet-50/50 dark:hover:bg-violet-950/30 text-violet-500 dark:text-violet-400 hover:text-violet-600'
                }`}
                title={isSelectionLooping ? "Tắt lặp vòng" : "Bật lặp vòng đoạn đã chọn"}
              >
                <Repeat className={`w-4 h-4 ${isSelectionLooping ? 'animate-pulse' : ''}`} />
              </button>
              <button
                onClick={handleTranslateSelection}
                disabled={isTranslatingSelection}
                className="flex-1 p-3 flex items-center justify-center border-l border-slate-100 dark:border-slate-800 transition-colors min-w-[48px] min-h-[48px] hover:bg-amber-50/50 dark:hover:bg-amber-950/30 text-amber-500 dark:text-amber-400 hover:text-amber-600 disabled:opacity-50"
                title="Dịch đoạn đã chọn"
              >
                {isTranslatingSelection ? <Loader2 className="w-4 h-4 animate-spin text-blue-500" /> : <Languages className="w-4 h-4" />}
              </button>
              <button
                onClick={handleAnalyzeGrammar}
                disabled={isAnalyzingGrammar}
                className="flex-1 p-3 flex items-center justify-center border-l border-slate-100 dark:border-slate-800 transition-colors min-w-[48px] min-h-[48px] hover:bg-emerald-50/50 dark:hover:bg-emerald-950/30 text-emerald-500 dark:text-emerald-400 hover:text-emerald-600 disabled:opacity-50"
                title="Phân tích ngữ pháp"
              >
                {isAnalyzingGrammar ? <Loader2 className="w-4 h-4 animate-spin text-blue-500" /> : <BookOpen className="w-4 h-4" />}
              </button>
              {onOpenRadicalBreakdown && /[\u4e00-\u9fa5]/.test(selectedText) && (
                <button
                  onClick={() => {
                    onOpenRadicalBreakdown(selectedText.trim());
                  }}
                  className="flex-1 p-3 flex items-center justify-center border-l border-slate-100 dark:border-slate-800 transition-colors min-w-[48px] min-h-[48px] hover:bg-emerald-50/50 dark:hover:bg-emerald-950/30 text-emerald-500 dark:text-emerald-400 hover:text-emerald-600"
                  title="Xem chia các bộ thủ (Chiết tự)"
                  id="btn-selection-radical-breakdown"
                >
                  <Layers className="w-4 h-4" />
                </button>
              )}
          </div>
          
          {selectionGrammar && (
            <div className="flex flex-col items-start gap-2 py-3 px-3.5 border-t border-slate-100 dark:border-slate-800 bg-white dark:bg-slate-900 w-full shadow-[inset_0_2px_4px_rgba(0,0,0,0.02)] max-w-sm max-h-[350px] overflow-y-auto">
              <GrammarAnalysisView content={selectionGrammar} className="w-full" />
            </div>
          )}
          
          {selectionTranslation && (
            <div className="flex flex-col items-start gap-2 py-2.5 px-3.5 border-t border-slate-100 dark:border-slate-800 bg-slate-50 dark:bg-slate-800/80 w-full max-w-sm max-h-[250px] overflow-y-auto">
              <div className="flex flex-wrap gap-x-[1px] gap-y-1" style={{ fontFamily: '"DFKAI-SB", "KaiTi", serif' }}>
                {(() => {
                  const chars = Array.from(selectedText);
                  const hanziOnly = chars.filter(c => /[\u4e00-\u9fa5]/.test(c)).join('');
                  let hanziPinyins: string[] = [];
                  if (hanziOnly) {
                    try {
                      hanziPinyins = pinyin(hanziOnly, { type: 'array' });
                    } catch {
                      hanziPinyins = [];
                    }
                  }
                  let hanziIdx = 0;
                  return chars.map((char, i) => {
                    const isHanzi = /[\u4e00-\u9fa5]/.test(char);
                    const isPunctuation = /[.,!?;:\s\n\r\t，。！？、：；（）《》“”‘’]/.test(char);
                    const charPy = isHanzi ? (hanziPinyins[hanziIdx++] || '') : '';
                    return (
                      <div key={i} className="flex flex-col items-center justify-end">
                        {showPinyin && !isPunctuation && charPy && <span className="text-[10px] text-emerald-600 dark:text-emerald-400 font-sans font-semibold leading-none mb-[2px] select-none">{charPy}</span>}
                        <span className="text-[15px] font-bold text-emerald-700 dark:text-emerald-400 leading-none">{char}</span>
                      </div>
                    );
                  });
                })()}
              </div>
              <p className="text-sm text-slate-700 dark:text-slate-200 leading-relaxed break-words whitespace-pre-wrap">{selectionTranslation}</p>
            </div>
          )}
          
          {/* Pronunciation Feedback within Selection */}
          {isSelectionEvaluating && (
            <div className="flex items-center justify-center gap-2 text-xs text-slate-500 dark:text-slate-400 font-medium py-2 px-3 border-t border-slate-100 dark:border-slate-800 bg-slate-50 dark:bg-slate-800/80">
              <Loader2 className="w-3 h-3 animate-spin text-blue-500" />
              Đang chấm điểm...
            </div>
          )}
          {selectionScore !== null && selectedText && (
            <div className="border-t border-slate-100 dark:border-slate-800">
              <PronunciationResultCard
                text={selectedText}
                score={selectionScore}
                feedback={selectionFeedback}
                scoreExplanation={selectionScoreExplanation}
                scoringSource={selectionScoringSource}
                wordScores={selectionWordScores}
                mispronounced={selectionMispronounced}
                errorReasons={selectionErrorReasons}
                recordedAudioUrl={recordedAudioUrl}
                isPlayingRecord={isPlayingRecord}
                onTogglePlayRecord={togglePlayRecord}
                isAnalyzingErrors={isAnalyzingSelectionErrors}
                onAnalyzeErrors={handleAnalyzeSelectionErrors}
                errorAnalysisResult={selectionErrorAnalysisResult}
              />
            </div>
          )}
        </div>
      )}

      {/* Dynamic wrapping flow structure with uniform left alignment and hanging indent for dialogue rows */}
      <div>
        {(() => {
          const getGenderAccentTextClass = (gender: 'male' | 'female' | 'other') =>
            gender === 'female'
              ? 'text-pink-600 dark:text-pink-400'
              : gender === 'male'
              ? 'text-blue-600 dark:text-blue-400'
              : 'text-[#16b84a] dark:text-green-400';

          const renderSingleToken = (token: Token, index: number): React.ReactNode => {
            if (!token || typeof token.text !== "string") return null;
            if (token.type === "whitespace") {
              if (token.text.includes("\n")) {
                return <br key={`br-${index}`} />;
              }
              const sentenceInfo = getTokenSentenceClasses(index, 'space');
              const isInActiveSentence = sentenceInfo !== null;
              return (
                <span
                  key={`space-${index}`}
                  data-sent-idx={isInActiveSentence ? index : undefined}
                  className={`inline-flex flex-col items-center justify-end align-bottom pt-2 pb-1 mb-1 select-none transition-colors duration-200 ${
                    isInActiveSentence
                      ? `${activeSentenceBgClass} ${sentenceInfo.borderWidths} ${sentenceInfo.borderColors} ${sentenceInfo.radius}`
                      : "border-y border-x-0 border-transparent"
                  }`}
                >
                  <span className="flex flex-col items-center justify-end py-0.5">
                    <span className={`select-none ${pinyinSizeClass} ${showPinyin ? "max-h-5 mb-[1px]" : "max-h-0 mb-0 opacity-0 overflow-hidden"}`}></span>
                    <span
                      className={`${hanziSizeClass} font-normal leading-none`}
                      style={{ fontFamily: '"Microsoft YaHei", "微软雅黑", sans-serif' }}
                    >
                      &nbsp;
                    </span>
                  </span>
                </span>
              );
            }

            if (token.type === "punctuation") {
              const isNewlinePunc = token.text === "\n";
              if (isNewlinePunc) {
                return <br key={`punc-br-${index}`} />;
              }
              const isPuncSpeakerTag = Boolean(isSpeakerTagArr[index]);
              const sentenceInfo = isPuncSpeakerTag ? null : getTokenSentenceClasses(index, 'punc');
              const isInActiveSentence = sentenceInfo !== null;
              const puncGender = tokenGenderArray[index] || 'other';
              const puncColorClass = isPuncSpeakerTag
                ? getGenderAccentTextClass(puncGender)
                : baseHanziColor;
              const displayPuncText = isPuncSpeakerTag
                ? (token.text.trim() === ':' ? '：' : token.text.trim())
                : token.text;
              return (
                <span
                  key={`punc-${index}`}
                  data-sent-idx={isInActiveSentence ? index : undefined}
                  data-sent-start={sentenceStartMap.get(index)}
                  className={`inline-flex flex-col items-center justify-end align-bottom pt-2 pb-1 mb-1 transition-all duration-200 ${
                    isInActiveSentence
                      ? `${sentenceInfo.paddingClass} ${activeSentenceBgClass} ${sentenceInfo.borderWidths} ${sentenceInfo.borderColors} ${sentenceInfo.radius}`
                      : isPuncSpeakerTag
                      ? "pl-0 pr-2 border-y border-x-0 border-transparent"
                      : "px-0.5 border-y border-x-0 border-transparent"
                  } ${!showHanzi ? "opacity-0 select-none pointer-events-none" : "select-text"}`}
                >
                  <span className="flex flex-col items-center justify-end py-0.5">
                    {/* Empty spacer to match pinyin height ensuring vertical alignment with Chinese characters */}
                    <span className={`select-none ${pinyinSizeClass} ${showPinyin ? "max-h-5 mb-[1px]" : "max-h-0 mb-0 opacity-0 overflow-hidden"}`}></span>
                    <span
                      className={`${hanziSizeClass} ${isPuncSpeakerTag ? 'font-semibold' : 'font-normal'} ${puncColorClass} leading-none ${!showHanzi ? "opacity-0 select-none pointer-events-none" : ""}`}
                      style={{ fontFamily: '"Microsoft YaHei", "微软雅黑", sans-serif' }}
                    >
                      {displayPuncText}
                    </span>
                  </span>
                </span>
              );
            }

            const isSpeakerTag = Boolean(isSpeakerTagArr[index]);
            const hasFollowingSpeakerPunc = isSpeakerTag && index + 1 < tokens.length && Boolean(isSpeakerTagArr[index + 1]);
            const sentenceInfo = isSpeakerTag ? null : getTokenSentenceClasses(index, 'word');
            const isInActiveSentence = sentenceInfo !== null;
            const tokenGender =
              tokenGenderArray[index] !== 'other'
                ? tokenGenderArray[index]
                : sentenceGenderArray[index] || 'other';
            const isSelected = selectedToken?.text === token.text || wordContextMenu?.token.text === token.text;
            const isMispronounced = token.type === 'word' && safeMispronouncedWords.some(w => typeof w === 'string' && w.length > 0 && (token.text.includes(w) || w.includes(token.text)));
            const isKaraokeHighlighted = index === highlightedTokenIndex || index === activeSpeakingTokenIndex;
            const isSavedWord = !isSpeakerTag && unlearnedSavedWordSet.has(token.text);
            const activeSpokenColor = getGenderAccentTextClass(tokenGender);

            // Build premium visual styling mapping
            const hoverThemeClasses = isInActiveSentence
              ? (activeSentenceGender === 'male'
                  ? (readingTheme === 'dark' ? 'hover:bg-blue-900/60' : readingTheme === 'sepia' ? 'hover:bg-[#DCE4F0]' : 'hover:bg-[#DBEAFE]')
                  : activeSentenceGender === 'female'
                  ? (readingTheme === 'dark' ? 'hover:bg-pink-900/50' : readingTheme === 'sepia' ? 'hover:bg-[#EED8E3]' : 'hover:bg-[#FCE7F3]')
                  : (readingTheme === 'dark' ? 'hover:bg-teal-900/75' : readingTheme === 'sepia' ? 'hover:bg-[#E7D8BA]' : 'hover:bg-[#DCF6F2]'))
              : (readingTheme === 'dark'
                  ? 'hover:ring-1 hover:ring-inset hover:ring-indigo-400/60 hover:bg-slate-800/90'
                  : readingTheme === 'sepia'
                  ? 'hover:ring-1 hover:ring-inset hover:ring-amber-400/70 hover:bg-[#F3E9D2]/90'
                  : 'hover:ring-1 hover:ring-inset hover:ring-indigo-200 hover:bg-indigo-50/70 hover:shadow-xs');

            const tokenRadiusClass = isInActiveSentence
              ? sentenceInfo.radius
              : isMispronounced
              ? "rounded-md"
              : "rounded-lg";

            const tokenPaddingClass = isInActiveSentence
              ? sentenceInfo.paddingClass
              : isSpeakerTag
              ? (hasFollowingSpeakerPunc ? "pl-1 pr-0" : "pl-1 pr-2")
              : "px-[3px] max-sm:px-[1px]";

            const tokenBorderClass = isInActiveSentence
              ? `${sentenceInfo.borderWidths} ${sentenceInfo.borderColors}`
              : "border-y border-x-0 border-transparent";

            let buttonClasses = `word-token-element group relative inline-flex flex-col items-center justify-end cursor-pointer transition-all duration-150 ease-out select-text whitespace-nowrap align-bottom ${tokenPaddingClass} pt-2 pb-1 mb-1 ${tokenRadiusClass} ${tokenBorderClass} ${hoverThemeClasses} `;
            if (isMispronounced && !isSelected) buttonClasses += " ring-2 ring-red-400 bg-red-50/50 ";

            if (isInActiveSentence) {
               buttonClasses += ` ${activeSentenceBgClass} `;
            }

            return (
              <button
                key={`word-${index}`}
                data-sent-idx={isInActiveSentence ? index : undefined}
                data-sent-start={sentenceStartMap.get(index)}
                onMouseEnter={() => {
                  if (token.type === "word" || /[\u4e00-\u9fa5]/.test(token.text)) {
                    prefetchMandarinSpeech(token.text);
                  }
                }}
                onPointerDown={() => {
                  unlockAudioPlayback();
                  if (token.type === "word" || /[\u4e00-\u9fa5]/.test(token.text)) {
                    prefetchMandarinSpeech(token.text);
                  }
                }}
                onTouchStart={(e) => {
                  if (longPressTimerRef.current) clearTimeout(longPressTimerRef.current);
                  longPressTriggeredRef.current = false;
                  const targetEl = e.currentTarget;
                  const touch = e.touches[0];
                  const clientX = touch ? touch.clientX : 0;
                  const clientY = touch ? touch.clientY : 0;
                  longPressTimerRef.current = setTimeout(() => {
                    if (token.type === "word" || /[\u4e00-\u9fa5]/.test(token.text)) {
                      longPressTriggeredRef.current = true;
                      handleWordContextMenu({ currentTarget: targetEl, clientX, clientY }, token, 'tools', index);
                    }
                  }, 450);
                }}
                onTouchEnd={() => {
                  if (longPressTimerRef.current) {
                    clearTimeout(longPressTimerRef.current);
                    longPressTimerRef.current = null;
                  }
                }}
                onTouchMove={() => {
                  if (longPressTimerRef.current) {
                    clearTimeout(longPressTimerRef.current);
                    longPressTimerRef.current = null;
                  }
                }}
                onClick={(e) => {
                  if (longPressTriggeredRef.current) {
                    longPressTriggeredRef.current = false;
                    return;
                  }
                  const selection = window.getSelection();
                  if (!selection || selection.toString().trim() === "") {
                    if (token.type === "word" || /[\u4e00-\u9fa5]/.test(token.text)) {
                      if (onSetPlaybackPosition) {
                        const clickedCharEl = (e.target as HTMLElement).closest?.("[data-char-offset]");
                        const charOffset = Number(clickedCharEl?.getAttribute("data-char-offset") ?? 0) || 0;
                        const wordCharIndex = (tokenIndices[index] ?? 0) + charOffset;
                        const targetTime = resolveTimeForCharIndex(
                          resolvedSpeechPlan,
                          wordCharIndex
                        );
                        if (targetTime !== null) {
                          onSetPlaybackPosition(targetTime, wordCharIndex);
                        }
                        // Đang phát: chỉ dời vị trí (không mở popup); đang dừng: vẫn mở popup từ như cũ
                        if (isParagraphPlaying) return;
                      }
                      if (wordContextMenu?.token.text === token.text && wordContextMenu.mode === 'info') {
                        setWordContextMenu(null);
                      } else {
                        handleWordContextMenu(e, token, 'info', index);
                      }
                    }
                  }
                }}
                onContextMenu={(e) => {
                  e.preventDefault();
                  e.stopPropagation();
                  if (token.type === "word" || /[\u4e00-\u9fa5]/.test(token.text)) {
                    if (wordContextMenu?.token.text === token.text && wordContextMenu.mode === 'tools') {
                      setWordContextMenu(null);
                    } else {
                      handleWordContextMenu(e, token, 'tools', index);
                    }
                  }
                }}
                className={buttonClasses}
                id={`interactive-word-${token.text}`}
              >
                {/* Dấu sao nhỏ trên đầu cho từ cần học (chưa biết) */}
                {isSavedWord && (
                  <Star
                    aria-hidden="true"
                    className="w-[8px] h-[8px] fill-amber-400 text-amber-500 dark:text-amber-400 absolute top-[1px] left-1/2 -translate-x-1/2 pointer-events-none select-none z-10 drop-shadow-[0_1px_1px_rgba(255,255,255,0.8)]"
                  />
                )}
                {/* Chữ Hán và Pinyin cùng cột với nhau, Pinyin ở trên đầu tương ứng với mỗi chữ Hán */}
                {(() => {
                  const cachedPinyinData = tokenPinyinParts[index];
                  const chars = cachedPinyinData ? cachedPinyinData.chars : Array.from(token.text);
                  let pinyinParts: string[] = cachedPinyinData ? cachedPinyinData.pinyinParts : [];
                  if (!cachedPinyinData) {
                    if (token.pinyin) {
                      pinyinParts = token.pinyin.trim().split(/\s+/);
                    }
                    if (pinyinParts.length !== chars.length && token.text) {
                      try {
                        pinyinParts = pinyin(token.text, { type: 'array' });
                      } catch {
                        pinyinParts = chars.map((_, idx) => idx === 0 ? (token.pinyin || '') : '');
                      }
                    }
                  }

                  return (
                    <div
                      className={`flex items-end justify-center ${isSpeakerTag ? "px-0" : "px-0 sm:px-0.5"} py-0.5 rounded-md ${
                        isKaraokeHighlighted ? "transition-none karaoke-word-active" : "transition-colors duration-150"
                      }`}
                    >
                      {chars.map((char, charIdx) => {
                        const charPy = pinyinParts[charIdx] || '';
                        const isParagraphSpoken = index === highlightedTokenIndex;
                        const selectedGreenClass = getGenderAccentTextClass(tokenGender);
                        return (
                          <div
                            key={charIdx}
                            data-char-offset={chars.slice(0, charIdx).join("").length}
                            className="flex flex-col items-center justify-end"
                          >
                            {/* Pinyin ở trên đầu */}
                            <span
                              className={`select-none ${pinyinSizeClass} ${showPinyin ? "" : "max-sm:hidden"} flex items-center justify-center font-sans tracking-tight ${isKaraokeHighlighted ? 'transition-none' : 'transition-opacity duration-200'} ${isSpeakerTag ? "px-0" : "px-0 sm:px-0.5"} ${
                                isSelected
                                  ? `${selectedGreenClass} font-semibold`
                                  : isParagraphSpoken || isKaraokeHighlighted
                                  ? `${activeSpokenColor} font-semibold`
                                  : isSpeakerTag
                                  ? `${activeSpokenColor} font-medium`
                                  : `${basePinyinColor} font-normal`
                              } ${
                                showPinyin ? "opacity-100 scale-100 max-h-5 mb-[1px]" : "opacity-0 scale-75 max-h-0 mb-0 overflow-hidden"
                              }`}
                              style={{ transformOrigin: "bottom center" }}
                            >
                              {charPy}
                            </span>

                            {/* Chữ Hán tương ứng ở dưới (cùng cột) */}
                            <span 
                              className={`${isKaraokeHighlighted || isSelected ? 'font-bold' : isSpeakerTag ? 'font-semibold' : 'font-normal'} tracking-normal select-text whitespace-nowrap leading-none ${isKaraokeHighlighted ? 'transition-none' : 'transition-opacity duration-200'} ${hanziSizeClass} ${
                                !showHanzi ? "opacity-0 select-none pointer-events-none" : ""
                              } ${
                                isSelected
                                  ? selectedGreenClass
                                  : isParagraphSpoken || isKaraokeHighlighted
                                  ? activeSpokenColor
                                  : isSpeakerTag
                                  ? activeSpokenColor
                                  : baseHanziColor
                              }`}
                              style={{ fontFamily: '"Microsoft YaHei", "微软雅黑", sans-serif' }}
                            >
                              {char}
                            </span>
                          </div>
                        );
                      })}
                    </div>
                  );
                })()}
              </button>
            );
          };

          const hasDialogueRows = dialogueLinePrefixMap.size > 0 || isSpeakerTagArr.some(Boolean);
          const renderContentUnit = (unit: { type: 'single' | 'group'; index: number; indices?: number[] }) => {
            if (unit.type === 'group' && unit.indices) {
              return (
                <span key={`wgroup-${unit.index}`} className="inline-flex items-end align-bottom whitespace-nowrap">
                  {unit.indices.map((idx) => renderSingleToken(tokens[idx], idx))}
                </span>
              );
            }
            return renderSingleToken(tokens[unit.index], unit.index);
          };

          const renderSentenceTranslationBlock = (rowIndex: number, zhText: string) => {
            if (!showSentenceTranslation || !isTranslatableSentenceText(zhText)) return null;
            const viText = sentenceTranslations?.[rowIndex];
            if (!viText && !isTranslatingSentences) return null;
            return (
              <div
                className={`w-full text-left leading-snug ${translationSizeClass} ${viTranslationColor} mt-0.5 ${
                  hasDialogueRows ? 'mb-2 pl-0.5' : 'mb-2.5'
                } select-text`}
              >
                {viText ? (
                  viText
                ) : (
                  <span className="inline-flex items-center gap-1 opacity-70 italic text-[11px]">
                    <Loader2 className="w-3 h-3 animate-spin" />
                    Đang dịch...
                  </span>
                )}
              </div>
            );
          };

          return (
            <div className="flex flex-col w-full">
              {sentenceGroups.map((group) => {
                const rowGender: 'male' | 'female' | 'other' =
                  group.prefixGender ||
                  (group.speakerTokenIndices.length > 0
                    ? (tokenGenderArray[group.speakerTokenIndices[0]] || 'other')
                    : 'other');

                const hasSpeakerTrigger =
                  group.speakerTokenIndices.length > 0 ||
                  (group.prefixGender !== undefined && group.prefixAnchorIndex !== undefined);

                const speakerColorClass = getGenderAccentTextClass(rowGender);
                const isLineActive = lineSpeakingRowIndex === group.rowIndex;

                const speakerLabelText =
                  group.speakerTokenIndices.length > 0
                    ? group.speakerTokenIndices
                        .map((idx) => {
                          const txt = tokens[idx]?.text.trim() || '';
                          return txt === ':' ? '：' : txt;
                        })
                        .join('')
                    : group.prefixGender === 'male'
                    ? '男：'
                    : '女：';

                const contentNodes = group.contentUnits.map(renderContentUnit);
                const translationNode = renderSentenceTranslationBlock(group.rowIndex, group.zhText);
                const showTimestamp = isTranslatableSentenceText(group.zhText);
                const rowStartSec = sentenceStartTimes[group.rowIndex] ?? 0;
                const rowContentCharIndex =
                  tokenIndices[group.firstContentTokenIndex] ??
                  tokenIndices[group.firstTokenIndex] ??
                  0;
                const isRowActive = activeRowIndex === group.rowIndex || isLineActive;
                const timestampColorClass = isRowActive
                  ? (readingTheme === 'dark'
                      ? 'text-white font-bold'
                      : readingTheme === 'sepia'
                      ? 'text-[#2C221E] font-bold'
                      : 'text-black font-bold')
                  : (readingTheme === 'dark'
                      ? 'text-slate-500 hover:text-slate-200 font-normal'
                      : readingTheme === 'sepia'
                      ? 'text-[#8C7A68] hover:text-[#2C221E] font-normal'
                      : 'text-slate-400 hover:text-black font-normal');
                const hasSpeakerLabel = hasDialogueRows && hasSpeakerTrigger;

                return (
                  <React.Fragment key={`sent-row-${group.rowIndex}`}>
                    {group.gapBefore && <div className="h-3" />}
                    <div
                      data-sent-row={group.rowIndex}
                      className={`flex items-start w-full ${lineSpacingClass}`}
                      onMouseEnter={(e) => {
                        if (showTimestamp && !hasSpeakerLabel) showTimeHint(e.currentTarget, formatAudioTime(rowStartSec));
                      }}
                      onMouseLeave={() => {
                        if (!hasSpeakerLabel) hideTimeHint();
                      }}
                    >
                      <div className="flex shrink-0">
                      {showTimestamp && (
                        <div className={`shrink-0 whitespace-nowrap select-none max-sm:hidden ${lineSpacingClass}`}>
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              if (onPlaySentenceRow) {
                                onPlaySentenceRow(rowContentCharIndex);
                              } else if (onSeekToTime) {
                                onSeekToTime(rowStartSec, rowContentCharIndex);
                              } else {
                                handleSpeakDialogueRow(group, rowGender);
                              }
                            }}
                            onMouseDown={(e) => e.stopPropagation()}
                            onMouseUp={(e) => e.stopPropagation()}
                            title={`Phát từ ${formatAudioTime(rowStartSec)}`}
                            className={`inline-flex flex-col items-center justify-end align-bottom pt-2 pb-1 mb-1 pr-2 sm:pr-2.5 bg-transparent border-y border-x-0 border-transparent select-none whitespace-nowrap cursor-pointer transition-colors duration-150 ${timestampColorClass}`}
                          >
                            <span className="flex flex-col items-center justify-end py-0.5">
                              <span className={`select-none ${pinyinSizeClass} ${showPinyin ? "max-h-5 mb-[1px]" : "max-h-0 mb-0 opacity-0 overflow-hidden"}`}></span>
                              <span className={`${hanziSizeClass} flex items-center leading-none`}>
                                <span className="text-[11px] sm:text-xs font-mono tabular-nums leading-none">
                                  {formatAudioTime(rowStartSec)}
                                </span>
                              </span>
                            </span>
                          </button>
                        </div>
                      )}
                      {hasDialogueRows && hasSpeakerTrigger && (
                        <div className={`shrink-0 whitespace-nowrap select-none ${lineSpacingClass}`}>
                          <button
                            type="button"
                            data-speaker-btn="true"
                            onMouseEnter={(e) => showTimeHint(e.currentTarget, formatAudioTime(rowStartSec))}
                            onMouseLeave={hideTimeHint}
                            onFocus={(e) => showTimeHint(e.currentTarget, formatAudioTime(rowStartSec))}
                            onBlur={hideTimeHint}
                            onClick={(e) => {
                              e.stopPropagation();
                              if (onPlaySentenceRow) {
                                onPlaySentenceRow(rowContentCharIndex);
                              } else {
                                handleSpeakDialogueRow(group, rowGender);
                              }
                            }}
                            onMouseDown={(e) => e.stopPropagation()}
                            onMouseUp={(e) => e.stopPropagation()}
                            title={`Phát lại dòng của ${rowGender === 'male' ? 'Nam' : 'Nữ'}`}
                            className={`inline-flex flex-col items-center justify-end align-bottom pt-2 pb-1 mb-1 pl-1 pr-2 max-sm:pl-0 max-sm:pr-1 bg-transparent border-y border-x-0 border-transparent select-none whitespace-nowrap cursor-pointer transition-opacity duration-150 hover:opacity-75 ${
                              !showHanzi ? "opacity-0 pointer-events-none" : ""
                            }`}
                          >
                            <span className="flex flex-col items-center justify-end py-0.5">
                              <span className={`select-none ${pinyinSizeClass} ${showPinyin ? "max-h-5 mb-[1px]" : "max-h-0 mb-0 opacity-0 overflow-hidden"}`}></span>
                              <span
                                className={`${hanziSizeClass} font-semibold ${speakerColorClass} leading-none ${isLineActive ? 'scale-[1.06]' : ''} transition-transform duration-150`}
                                style={{ fontFamily: '"Microsoft YaHei", "微软雅黑", sans-serif' }}
                              >
                                {speakerLabelText}
                              </span>
                            </span>
                          </button>
                        </div>
                      )}
                      </div>
                      <div className="flex-1 min-w-0 text-left">
                        <div className={lineSpacingClass}>{contentNodes}</div>
                        {translationNode}
                      </div>
                    </div>
                  </React.Fragment>
                );
              })}
            </div>
          );
        })()}
      </div>

      {timeHint &&
        typeof document !== 'undefined' &&
        createPortal(
          <div
            style={{ left: timeHint.left, top: timeHint.top }}
            className={`fixed z-[200] pointer-events-none rounded-lg border px-1.5 py-0.5 text-[10px] font-mono tabular-nums leading-none shadow-xs ${
              readingTheme === 'dark'
                ? 'bg-slate-800/95 border-slate-600 text-slate-200'
                : readingTheme === 'sepia'
                ? 'bg-[#F3E9D2]/95 border-[#E0D2B4] text-[#2C221E]'
                : 'bg-white/95 border-slate-200 text-slate-600'
            }`}
          >
            {timeHint.text}
          </div>,
          document.body
        )}

      {/* Context Menu: Mode 'info' (Chuột trái) & Mode 'tools' (Chuột phải) */}
      {wordContextMenu && wordContextMenu.mode === 'info' && (() => {
        const savedMatch = savedWordsByText.get(wordContextMenu.token.text);
        const synced = resolveSyncedWordData(wordContextMenu.token.text, {
          savedWord: savedMatch,
          customEntry: safeCustomDict[wordContextMenu.token.text],
          extraEntry: liveWordLookups[wordContextMenu.token.text],
          token: wordContextMenu.token,
        });
        return (
          <WordInfoPopover
            key={`${wordContextMenu.token.text}-${wordContextMenu.x}-${wordContextMenu.top ?? wordContextMenu.bottom}`}
            ref={contextMenuRef}
            id="word-context-menu"
            zIndexClass="z-[100]"
            wordText={wordContextMenu.token.text}
            pinyinText={synced.pinyin}
            translation={synced.translation}
            partOfSpeech={synced.partOfSpeech}
            hsk={synced.hskLevel}
            x={wordContextMenu.x}
            top={wordContextMenu.top}
            bottom={wordContextMenu.bottom}
            onClose={() => setWordContextMenu(null)}
            onOpenTools={() => {
              setWordContextMenu((current) =>
                current ? { ...current, mode: 'details' } : current
              );
              setWordDetailTab('vocab');
            }}
          />
        );
      })()}

      {wordContextMenu && wordContextMenu.mode === 'details' && (wordDetailTab as string) === 'vocab' && !googleImagesWord && !youglishWord && !isRadicalBreakdownOpen && (() => {
        const detailedToken = mergeTokenWithDictionaries(
          wordContextMenu.token,
          savedWordsByText.get(wordContextMenu.token.text),
          safeCustomDict[wordContextMenu.token.text],
          liveWordLookups[wordContextMenu.token.text]
        );
        const tabs = [
          { id: 'vocab' as const, label: 'Từ vựng', icon: BookOpen },
          { id: 'hanzi' as const, label: 'Hán tự', icon: Layers },
          { id: 'images' as const, label: 'Hình ảnh', icon: ImageIcon },
          { id: 'video' as const, label: 'Video', icon: Video },
        ];
        return (
          <>
          <div
            className="fixed inset-0 z-[100] flex items-center justify-center p-2 sm:p-4 md:p-6 bg-slate-900/60 backdrop-blur-sm"
            onClick={() => setWordContextMenu(null)}
          >
            <div
              className="w-full max-w-5xl h-[96dvh] sm:h-[95vh] overflow-hidden rounded-[28px] bg-white dark:bg-slate-900 border border-slate-100 dark:border-slate-800 shadow-2xl flex flex-col word-popover-enter"
              onClick={(event) => event.stopPropagation()}
            >
              <div className="flex items-center gap-0.5 sm:gap-1 px-2 sm:px-5 py-2 sm:py-3 border-b border-slate-100 dark:border-slate-800 bg-slate-50/80 dark:bg-slate-800/60 overflow-hidden shrink-0">
                {tabs.map((tab) => {
                  const Icon = tab.icon;
                  return (
                    <button
                      key={tab.id}
                      type="button"
                      onClick={() => {
                        setGoogleImagesWord(null);
                        setYouglishWord(null);
                        onCloseRadicalBreakdown?.();
                        setWordDetailTab(tab.id);
                        if (tab.id === 'hanzi') {
                          onOpenRadicalBreakdown?.(detailedToken.text);
                        }
                        if (tab.id === 'images') {
                          setGoogleImagesWord(detailedToken.text);
                          setGoogleImagesPinyin(detailedToken.pinyin);
                          setGoogleImagesTranslation(detailedToken.translation);
                        }
                        if (tab.id === 'video') {
                          setYouglishWord(detailedToken.text);
                          setYouglishPinyin(detailedToken.pinyin);
                          setYouglishTranslation(detailedToken.translation);
                        }
                      }}
                      className={`inline-flex items-center gap-1 sm:gap-1.5 px-1.5 sm:px-3 py-1.5 sm:py-2 rounded-lg sm:rounded-xl text-[10px] sm:text-sm font-semibold whitespace-nowrap transition-colors ${
                        wordDetailTab === tab.id
                          ? 'bg-white dark:bg-slate-700 text-indigo-600 dark:text-indigo-300 shadow-sm ring-1 ring-slate-200 dark:ring-slate-600'
                          : 'text-slate-500 hover:text-slate-800 hover:bg-white/70 dark:hover:bg-slate-700/60 dark:hover:text-slate-200'
                      }`}
                    >
                      <Icon className="w-3 h-3 sm:w-4 sm:h-4 shrink-0" />
                      {tab.label}
                    </button>
                  );
                })}
                <button
                  type="button"
                  onClick={() => setWordContextMenu(null)}
                  className="ml-auto p-1.5 sm:p-2 rounded-lg sm:rounded-xl text-slate-400 hover:text-slate-700 hover:bg-white dark:hover:bg-slate-700 dark:hover:text-white transition-colors shrink-0"
                  title="Đóng"
                  aria-label="Đóng"
                >
                  <X className="w-5 h-5" />
                </button>
              </div>

              <div className="flex-1 min-h-0 overflow-y-auto p-5 sm:p-7">
                {wordDetailTab === 'vocab' && (
                  <div className="flex flex-col items-center text-center">
                    <div
                      className="text-5xl sm:text-6xl font-bold text-slate-900 dark:text-white"
                      style={{ fontFamily: '"DFKAI-SB", "KaiTi", serif' }}
                    >
                      {detailedToken.text}
                    </div>
                    <div className="mt-3 text-lg font-mono font-semibold text-blue-600 dark:text-blue-400">
                      {detailedToken.pinyin || wordContextMenu.token.pinyin}
                    </div>
                    <div className="mt-2 text-lg font-bold text-slate-800 dark:text-slate-100">
                      {detailedToken.translation || wordContextMenu.token.translation || '(Chưa có nghĩa)'}
                    </div>
                    <div className="mt-3 flex items-center justify-center gap-2 text-sm font-semibold">
                      {detailedToken.partOfSpeech && <span className="text-amber-600">{detailedToken.partOfSpeech}</span>}
                      {detailedToken.partOfSpeech && detailedToken.hskLevel && <span className="text-slate-300">•</span>}
                      {detailedToken.hskLevel && <span className="text-indigo-600 dark:text-indigo-400">{detailedToken.hskLevel}</span>}
                    </div>
                    <div className="mt-6 flex items-center gap-2">
                      <button
                        type="button"
                        onClick={() => speakMandarin(detailedToken.text)}
                        className="px-4 py-2 rounded-xl bg-blue-50 text-blue-600 font-semibold inline-flex items-center gap-2"
                      >
                        <Volume2 className="w-4 h-4" /> Nghe phát âm
                      </button>
                      {onToggleSave && (
                        <button
                          type="button"
                          onClick={() => onToggleSave(detailedToken)}
                          className="px-4 py-2 rounded-xl bg-pink-50 text-pink-600 font-semibold inline-flex items-center gap-2"
                        >
                          <Heart className="w-4 h-4" /> {savedWordsByText.has(detailedToken.text) ? 'Bỏ lưu' : 'Lưu từ'}
                        </button>
                      )}
                    </div>
                  </div>
                )}

                {wordDetailTab === 'hanzi' && (
                  <div className="flex flex-col items-center text-center">
                    <Layers className="w-14 h-14 text-emerald-500" />
                    <p className="mt-3 text-slate-600 dark:text-slate-300">
                      Đang mở bộ thủ và bảng tập viết cho “{detailedToken.text}”...
                    </p>
                  </div>
                )}

                {wordDetailTab === 'images' && (
                  <div className="flex flex-col items-center text-center py-8">
                    <ImageIcon className="w-16 h-16 text-amber-500" />
                    <p className="mt-4 text-slate-600 dark:text-slate-300">Xem hình ảnh minh họa cho “{detailedToken.text}”.</p>
                    <button
                      type="button"
                      onClick={() => {
                        setGoogleImagesWord(detailedToken.text);
                        setGoogleImagesPinyin(detailedToken.pinyin);
                        setGoogleImagesTranslation(detailedToken.translation);
                      }}
                      className="mt-5 px-5 py-2.5 rounded-xl bg-amber-500 hover:bg-amber-600 text-white font-semibold inline-flex items-center gap-2"
                    >
                      <ImageIcon className="w-4 h-4" /> Mở thư viện hình ảnh
                    </button>
                  </div>
                )}

                {wordDetailTab === 'video' && (
                  <div className="flex flex-col items-center text-center py-8">
                    <Video className="w-16 h-16 text-purple-500" />
                    <p className="mt-4 text-slate-600 dark:text-slate-300">Xem “{detailedToken.text}” trong video ngữ cảnh thực tế.</p>
                    <button
                      type="button"
                      onClick={() => {
                        setYouglishWord(detailedToken.text);
                        setYouglishPinyin(detailedToken.pinyin);
                        setYouglishTranslation(detailedToken.translation);
                      }}
                      className="mt-5 px-5 py-2.5 rounded-xl bg-purple-600 hover:bg-purple-700 text-white font-semibold inline-flex items-center gap-2"
                    >
                      <Video className="w-4 h-4" /> Mở video ngữ cảnh
                    </button>
                  </div>
                )}
              </div>
            </div>
          </div>
          </>
        );
      })()}

      {/* CHUỘT PHẢI: Chỉ hiện các icon công cụ */}
      {wordContextMenu && wordContextMenu.mode === 'tools' && (
        <div
          key={`${wordContextMenu.token.text}-${wordContextMenu.x}-${wordContextMenu.top ?? wordContextMenu.bottom}-tools`}
          ref={contextMenuRef}
          id="word-context-menu"
          className="fixed z-[100] bg-white/98 dark:bg-slate-900/98 backdrop-blur-xl border border-slate-200 dark:border-slate-800 rounded-2xl shadow-2xl p-2 sm:p-2.5 flex flex-col gap-2 min-w-[260px] sm:min-w-[280px] max-w-[calc(100vw-24px)] sm:max-w-[360px] word-popover-enter"
          style={{
            top: wordContextMenu.top !== undefined ? `${wordContextMenu.top}px` : undefined,
            bottom: wordContextMenu.bottom !== undefined ? `${wordContextMenu.bottom}px` : undefined,
            left: `${wordContextMenu.x}px`,
          }}
          onMouseDown={(e) => e.stopPropagation()}
          onMouseUp={(e) => e.stopPropagation()}
          onClick={(e) => e.stopPropagation()}
          onContextMenu={(e) => {
            e.preventDefault();
            e.stopPropagation();
          }}
        >
          {/* Toolbar with action icons (căn giữa) */}
          {(() => {
            const syncedMenuToken = mergeTokenWithDictionaries(
              wordContextMenu.token,
              savedWordsByText.get(wordContextMenu.token.text),
              safeCustomDict[wordContextMenu.token.text],
              liveWordLookups[wordContextMenu.token.text]
            );
            return (
          <div className="relative flex flex-col gap-2 w-full">
            <button
              onClick={() => setWordContextMenu(null)}
              className="absolute top-0 right-0 z-10 p-1.5 sm:p-2 rounded-xl text-slate-400 hover:text-slate-600 dark:hover:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 transition cursor-pointer"
              title="Đóng"
              aria-label="Đóng menu từ"
            >
              <X className="w-4 h-4" />
            </button>
            <div className="text-center px-7 pb-2 border-b border-slate-100 dark:border-slate-800">
              <div className="text-sm font-mono font-semibold text-blue-600 dark:text-blue-400">
                {syncedMenuToken.pinyin || wordContextMenu.token.pinyin || wordContextMenu.token.text}
              </div>
              <div className="mt-1 text-sm font-bold text-slate-900 dark:text-white">
                {syncedMenuToken.translation || wordContextMenu.token.translation || "(Chưa có nghĩa)"}
              </div>
              {(syncedMenuToken.partOfSpeech || syncedMenuToken.hskLevel) && (
                <div className="mt-1.5 flex items-center justify-center gap-2 text-xs font-semibold">
                  {syncedMenuToken.partOfSpeech && (
                    <span className="text-amber-600 dark:text-amber-400">
                      {syncedMenuToken.partOfSpeech}
                    </span>
                  )}
                  {syncedMenuToken.partOfSpeech && syncedMenuToken.hskLevel && (
                    <span className="text-slate-300 dark:text-slate-600">•</span>
                  )}
                  {syncedMenuToken.hskLevel && (
                    <span className="text-indigo-600 dark:text-indigo-400">
                      {syncedMenuToken.hskLevel}
                    </span>
                  )}
                </div>
              )}
            </div>
            <div className="flex items-center justify-center gap-1 sm:gap-1.5 w-full">
            {/* 1. Phát âm (Volume2 - Màu xanh dương) */}
            <button
              onClick={() => {
                speakMandarin(syncedMenuToken.text, 1.0);
              }}
              className="p-2 sm:p-2.5 rounded-xl bg-blue-50 hover:bg-blue-100 dark:bg-blue-950/40 dark:hover:bg-blue-900/60 text-blue-600 dark:text-blue-400 transition-all flex items-center justify-center active:scale-95 group shadow-xs cursor-pointer"
              title="Nghe phát âm chuẩn"
            >
              <Volume2 className="w-4 h-4 group-hover:scale-110 transition-transform" />
            </button>

            {/* 2. Luyện đọc / Ghi âm (Mic - Màu nâu) */}
            <button
              onClick={() => handleToggleRecordContextWord(syncedMenuToken.text)}
              className={`p-2 sm:p-2.5 rounded-xl transition-all flex items-center justify-center active:scale-95 group shadow-xs cursor-pointer ${
                isContextRecording 
                  ? "bg-amber-800 text-white animate-pulse" 
                  : "bg-amber-50 hover:bg-amber-100 dark:bg-amber-950/40 dark:hover:bg-amber-900/60 text-amber-800 dark:text-amber-300"
              }`}
              title={isContextRecording ? "Dừng ghi âm" : "Ghi âm & Chấm điểm phát âm AI"}
            >
              {isContextRecording ? (
                <Square className="w-4 h-4 fill-current" />
              ) : (
                <Mic className="w-4 h-4 group-hover:scale-110 transition-transform" />
              )}
            </button>

            {/* 3. Chia các bộ thủ / Chiết tự (Layers - Màu xanh lá) */}
            {onOpenRadicalBreakdown && (
              <button
                onClick={() => {
                  onOpenRadicalBreakdown(syncedMenuToken.text);
                  setWordContextMenu(null);
                }}
                className="p-2 sm:p-2.5 rounded-xl bg-emerald-50 hover:bg-emerald-100 dark:bg-emerald-950/40 dark:hover:bg-emerald-900/60 text-emerald-600 dark:text-emerald-400 transition-all flex items-center justify-center active:scale-95 group shadow-xs cursor-pointer"
                title="Chia các bộ thủ (Chiết tự)"
              >
                <Layers className="w-4 h-4 group-hover:scale-110 transition-transform" />
              </button>
            )}

            {/* 4. Xem video ngữ cảnh YouGlish (Video - Màu tím) */}
            <button
              onClick={() => {
                setYouglishWord(syncedMenuToken.text);
                setYouglishPinyin(syncedMenuToken.pinyin);
                setYouglishTranslation(syncedMenuToken.translation);
                setWordContextMenu(null);
              }}
              className="p-2 sm:p-2.5 rounded-xl bg-purple-50 hover:bg-purple-100 dark:bg-purple-950/40 dark:hover:bg-purple-900/60 text-purple-600 dark:text-purple-400 transition-all flex items-center justify-center active:scale-95 group shadow-xs cursor-pointer"
              title="Xem video ngữ cảnh YouGlish"
            >
              <Video className="w-4 h-4 group-hover:scale-110 transition-transform" />
            </button>

            {/* 5. Xem hình ảnh Google Images (Ảnh - Màu vàng) */}
            <button
              onClick={() => {
                setGoogleImagesWord(syncedMenuToken.text);
                setGoogleImagesPinyin(syncedMenuToken.pinyin);
                setGoogleImagesTranslation(syncedMenuToken.translation);
                setWordContextMenu(null);
              }}
              className="p-2 sm:p-2.5 rounded-xl bg-amber-50 hover:bg-amber-100 dark:bg-amber-950/40 dark:hover:bg-amber-900/60 text-amber-500 hover:text-amber-600 dark:text-amber-400 transition-all flex items-center justify-center active:scale-95 group shadow-xs cursor-pointer"
              title="Xem hình ảnh Google Images"
            >
              <ImageIcon className="w-4 h-4 group-hover:scale-110 transition-transform" />
            </button>

            {/* 6. Lưu từ vựng (Lưu - Màu hồng) */}
            {onToggleSave && (() => {
              const isSaved = savedWordsByText.has(syncedMenuToken.text);
              return (
                <button
                  onClick={() => {
                    onToggleSave(syncedMenuToken);
                  }}
                  className={`p-2 sm:p-2.5 rounded-xl transition-all flex items-center justify-center active:scale-95 group shadow-xs cursor-pointer ${
                    isSaved
                      ? "bg-pink-500 text-white"
                      : "bg-pink-50 hover:bg-pink-100 dark:bg-pink-950/40 dark:hover:bg-pink-900/60 text-pink-600 dark:text-pink-400"
                  }`}
                  title={isSaved ? "Bỏ lưu từ" : "Lưu vào sổ từ"}
                >
                  <Heart className={`w-4 h-4 group-hover:scale-110 transition-transform ${isSaved ? "fill-white" : ""}`} />
                </button>
              );
            })()}

            {/* 7. Đánh dấu đã thuộc (Check) */}
            {onMarkKnown && (() => {
              const savedEntry = savedWordsByText.get(syncedMenuToken.text);
              const isSaved = Boolean(savedEntry);
              const isKnown = Boolean(savedEntry?.isKnown);
              if (!isSaved) return null;
              return (
                <button
                  onClick={() => {
                    onMarkKnown(syncedMenuToken);
                    setWordContextMenu(null);
                  }}
                  className={`p-2 sm:p-2.5 rounded-xl transition-all flex items-center justify-center active:scale-95 group shadow-xs cursor-pointer ${
                    isKnown
                      ? "bg-emerald-500 text-white"
                      : "bg-emerald-50 hover:bg-emerald-100 dark:bg-emerald-950/40 dark:hover:bg-emerald-900/60 text-emerald-600 dark:text-emerald-400"
                  }`}
                  title={isKnown ? "Đã thuộc" : "Đánh dấu đã thuộc"}
                >
                  <Check className="w-4 h-4 group-hover:scale-110 transition-transform" />
                </button>
              );
            })()}

            </div>
          </div>
            );
          })()}

          {/* Feedback & Score when practicing pronunciation */}
          {isContextEvaluating && (
            <div className="flex items-center justify-center gap-2 text-xs text-slate-500 font-medium py-1.5 border-t border-slate-100 dark:border-slate-800">
              <Loader2 className="w-3.5 h-3.5 animate-spin text-blue-500" />
              Đang chấm điểm phát âm...
            </div>
          )}

          {contextScore !== null && (
            <PronunciationResultCard
              text={wordContextMenu?.token?.text || ""}
              score={contextScore}
              feedback={contextFeedback}
              scoreExplanation={contextScoreExplanation}
              scoringSource={contextScoringSource}
              wordScores={contextWordScores}
              mispronounced={contextMispronounced}
              errorReasons={contextErrorReasons}
              recordedAudioUrl={contextAudioUrl}
              isPlayingRecord={isContextPlaying}
              onTogglePlayRecord={handleTogglePlayContextAudio}
              isAnalyzingErrors={isAnalyzingContextErrors}
              onAnalyzeErrors={(e) => {
                const textToAnalyze = wordContextMenu?.token?.text || "";
                void handleAnalyzeContextErrors(textToAnalyze, e);
              }}
              errorAnalysisResult={contextErrorAnalysisResult}
              compact
            />
          )}
        </div>
      )}

      {/* YouGlish Video Modal */}
      <YouglishModal
        isOpen={!!youglishWord}
        onClose={() => {
          setYouglishWord(null);
          setWordContextMenu(null);
          setWordDetailTab('vocab');
        }}
        initialWord={youglishWord || ""}
        pinyin={youglishPinyin}
        translation={youglishTranslation}
      />

      {/* Google Images Modal */}
      <GoogleImagesModal
        isOpen={!!googleImagesWord}
        onClose={() => {
          setGoogleImagesWord(null);
          setWordContextMenu(null);
          setWordDetailTab('vocab');
        }}
        initialWord={googleImagesWord || ""}
        pinyin={googleImagesPinyin}
        translation={googleImagesTranslation}
      />
      </div>

      {scrollNavState.hasOverflow && (
        <div
          className="pointer-events-none absolute bottom-3 right-3.5 sm:right-5 z-20 flex items-center gap-1.5"
          onMouseDown={(e) => e.stopPropagation()}
          onMouseUp={(e) => e.stopPropagation()}
        >
          <button
            type="button"
            onClick={handleScrollToTop}
            disabled={!scrollNavState.canScrollUp}
            aria-label="Lên đoạn văn đầu tiên"
            title="Lên đoạn văn đầu tiên"
            className={`pointer-events-auto w-9 h-9 rounded-full flex items-center justify-center border shadow-md backdrop-blur-xs transition-all duration-150 ${
              scrollNavState.canScrollUp
                ? 'bg-blue-600/90 hover:bg-blue-700 text-white border-blue-500/80 cursor-pointer hover:scale-105 active:scale-95'
                : 'bg-blue-200/85 text-blue-600 border-blue-300/80 cursor-not-allowed'
            }`}
          >
            <ArrowUp className="w-4 h-4" />
          </button>

          <button
            type="button"
            onClick={handleScrollToBottom}
            disabled={!scrollNavState.canScrollDown}
            aria-label="Xuống cuối đoạn văn"
            title="Xuống cuối đoạn văn"
            className={`pointer-events-auto w-9 h-9 rounded-full flex items-center justify-center border shadow-md backdrop-blur-xs transition-all duration-150 ${
              scrollNavState.canScrollDown
                ? 'bg-blue-600/90 hover:bg-blue-700 text-white border-blue-500/80 cursor-pointer hover:scale-105 active:scale-95'
                : 'bg-blue-200/85 text-blue-600 border-blue-300/80 cursor-not-allowed'
            }`}
          >
            <ArrowDown className="w-4 h-4" />
          </button>
        </div>
      )}
    </div>
  );
}
