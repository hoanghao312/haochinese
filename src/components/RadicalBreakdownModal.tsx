import React, { useEffect, useRef, useState } from 'react';
import HanziWriter from 'hanzi-writer';
import { X, RotateCcw, Volume2, Play, Pause, Edit3, Sparkles, BookOpen, Layers, Search, Check, ChevronRight, Lightbulb, Video, Image as ImageIcon, Loader2, Eye } from 'lucide-react';
import { speakMandarin } from '../utils/speech';
import { PRECOMPUTED_CHARACTERS, CharacterDecomposition, WordDecompositionResult, decomposeWordInstantly } from '../data/hanziDecompositions';
import { pinyin as getPinyinPro } from 'pinyin-pro';
import YouglishModal from './YouglishModal';
import GoogleImagesModal from './GoogleImagesModal';

interface RadicalBreakdownModalProps {
  isOpen: boolean;
  onClose: () => void;
  initialWord?: string;
  lessonWords?: string[]; // Quick list of Chinese words from the current lesson
  hideLessonWords?: boolean; // When opened from vocabulary, hide the "Từ đã tô đen" row
}

// Memory cache for HanziWriter stroke data for ultra-fast 0ms rendering
const strokeDataMemoryCache = new Map<string, any>();

// Prefetch helper for character strokes
const prefetchHanziStroke = (char: string) => {
  if (!char || strokeDataMemoryCache.has(char)) return;
  try {
    const cached = localStorage.getItem("hanzi_stroke_" + char);
    if (cached) {
      strokeDataMemoryCache.set(char, JSON.parse(cached));
      return;
    }
  } catch (_) {}

  fetch(`/api/hanzi-data/${encodeURIComponent(char)}`)
    .then(r => (r.ok ? r.json() : null))
    .then(data => {
      if (data) {
        strokeDataMemoryCache.set(char, data);
        try {
          localStorage.setItem("hanzi_stroke_" + char, JSON.stringify(data));
        } catch (_) {}
      }
    })
    .catch(() => {});
};

// Tách bạch rõ ràng giữa Mẹo chiết tự (cấu tạo, ghép bộ) và Câu chuyện dễ nhớ (liên tưởng sinh động)
const getBreakdownAndStory = (charData?: CharacterDecomposition | null) => {
  if (!charData) return { breakdownTip: "", story: "" };

  let breakdownTip = charData.breakdownTip?.trim() || "";
  let story = charData.story?.trim() || "";

  if (!breakdownTip || !story) {
    const raw = charData.mnemonic?.trim() || "";
    
    // Nếu có dấu xuống dòng
    if (raw.includes("\n")) {
      const lines = raw.split("\n").map(l => l.trim()).filter(Boolean);
      if (lines.length >= 2) {
        if (!breakdownTip) breakdownTip = lines[0];
        if (!story) story = lines.slice(1).join(" ");
      }
    }

    if (!breakdownTip || !story) {
      // Tách theo câu kết thúc (. ! ? 。！？) without regex lookbehind for iOS Safari compatibility
      const sentences = raw.replace(/([.!?。！？])\s+/g, '$1\n').split('\n').map(s => s.trim()).filter(Boolean);
      if (sentences.length >= 2) {
        if (!breakdownTip) breakdownTip = sentences[0];
        if (!story) story = sentences.slice(1).join(" ");
      } else {
        if (!story) story = raw || `Hãy ghi nhớ chữ ${charData.char} (${charData.hanviet}) qua câu chuyện liên tưởng trực quan.`;
        if (!breakdownTip) {
          const compNames = charData.components && charData.components.length > 0
            ? charData.components.map(c => `${c.name} (${c.component})`).join(" + ")
            : (charData.radicalName || `Bộ ${charData.mainRadical}`);
          breakdownTip = `Chữ ${charData.char} có kết cấu ${charData.structure || 'chuẩn'}, chiết tự gồm: ${compNames}.`;
        }
      }
    }
  }

  return { breakdownTip, story };
};

const LOCAL_STORAGE_CACHE_KEY = "cached_radical_breakdowns_v7";

// Kiểm tra xem dữ liệu chiết tự của chữ có phải là dữ liệu giả/tạm ("Phần còn lại ...") hay không
const isPlaceholderCharData = (c?: CharacterDecomposition | null): boolean => {
  if (!c || !c.components || c.components.length === 0) return true;
  if (c.components.some(comp => comp.component === "..." || comp.name === "Phần còn lại")) return true;
  if (c.meaning?.startsWith("Chữ Hán:") && c.hanviet === c.char) return true;
  return false;
};

const isValidWordBreakdown = (res?: WordDecompositionResult | null): boolean => {
  if (!res || !res.characters || res.characters.length === 0) return false;
  return !res.characters.some(c => isPlaceholderCharData(c));
};

// Bộ nhớ đệm trong RAM cho truy xuất tức thì 0ms
const memoryBreakdownCache: Map<string, WordDecompositionResult> = new Map();

// Hàm lấy dữ liệu đã lưu từ bộ nhớ đệm (localStorage & RAM)
const getCachedBreakdown = (word: string): WordDecompositionResult | null => {
  const clean = word.trim();
  if (!clean) return null;
  if (memoryBreakdownCache.has(clean)) {
    const mem = memoryBreakdownCache.get(clean)!;
    if (isValidWordBreakdown(mem)) return mem;
    memoryBreakdownCache.delete(clean);
  }
  try {
    const raw = localStorage.getItem(LOCAL_STORAGE_CACHE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === "object" && parsed[clean] && isValidWordBreakdown(parsed[clean])) {
        memoryBreakdownCache.set(clean, parsed[clean]);
        return parsed[clean];
      }
    }
  } catch (e) {
    console.warn("Lỗi đọc cache chiết tự:", e);
  }
  return null;
};

// Hàm tự động lưu dữ liệu chiết tự của từ đã xem vào bộ nhớ đệm bền vững
const saveCachedBreakdown = (word: string, data: WordDecompositionResult) => {
  const clean = word.trim();
  if (!clean || !isValidWordBreakdown(data)) return;
  memoryBreakdownCache.set(clean, data);
  try {
    const raw = localStorage.getItem(LOCAL_STORAGE_CACHE_KEY);
    let parsed: Record<string, WordDecompositionResult> = {};
    if (raw) {
      try {
        parsed = JSON.parse(raw);
      } catch {
        parsed = {};
      }
    }
    parsed[clean] = data;
    // Giữ dung lượng tối đa 500 từ đã tra cứu
    const keys = Object.keys(parsed);
    if (keys.length > 500) {
      delete parsed[keys[0]];
    }
    localStorage.setItem(LOCAL_STORAGE_CACHE_KEY, JSON.stringify(parsed));
  } catch (e) {
    console.warn("Lỗi ghi cache chiết tự:", e);
  }
};

export default function RadicalBreakdownModal({
  isOpen,
  onClose,
  initialWord = "是",
  lessonWords = [],
  hideLessonWords = false
}: RadicalBreakdownModalProps) {
  const [currentWord, setCurrentWord] = useState<string>(initialWord);
  const [searchInput, setSearchInput] = useState<string>("");
  const [isLoading, setIsLoading] = useState<boolean>(false);
  const [loadError, setLoadError] = useState<boolean>(false);
  const [showYouglish, setShowYouglish] = useState<boolean>(false);
  const [showGoogleImages, setShowGoogleImages] = useState<boolean>(false);
  const [imageSearchKeyword, setImageSearchKeyword] = useState<string>("");
  const [data, setData] = useState<WordDecompositionResult | null>(null);
  const [selectedCharIndex, setSelectedCharIndex] = useState<number>(0);
  const currentRequestIdRef = useRef<number>(0);
  const decomposeAbortRef = useRef<AbortController | null>(null);
  const speakCompTimerRef = useRef<number | null>(null);
  
  // HanziWriter state
  const writerContainerRef = useRef<HTMLDivElement>(null);
  const writerRef = useRef<any>(null);
  const [isAnimating, setIsAnimating] = useState<boolean>(false);
  const [isQuizMode, setIsQuizMode] = useState<boolean>(false);
  const [quizScore, setQuizScore] = useState<string | null>(null);
  const [isOutlineOnly, setIsOutlineOnly] = useState<boolean>(false);
  const [animationSpeed, setAnimationSpeed] = useState<number>(1.0);

  // Filter unique valid Chinese words that the user highlighted/selected
  const filteredLessonWords = React.useMemo(() => {
    const list: string[] = [];
    const seen = new Set<string>();

    // Add words passed from user selection (tô đen)
    lessonWords.forEach(w => {
      const clean = w.trim();
      if (clean && /[\u4e00-\u9fa5]/.test(clean) && !seen.has(clean)) {
        list.push(clean);
        seen.add(clean);
      }
    });

    // If initialWord is provided and not yet in list, include it
    if (initialWord && /[\u4e00-\u9fa5]/.test(initialWord.trim())) {
      const cleanInit = initialWord.trim();
      if (!seen.has(cleanInit)) {
        list.push(cleanInit);
      }
    }

    return list;
  }, [lessonWords, initialWord]);

  // Synchronize initialWord on open
  useEffect(() => {
    if (isOpen) {
      const target = initialWord?.trim() || "是";
      setCurrentWord(target);
      setSelectedCharIndex(0);
      setData(null);
      setLoadError(false);
      setIsLoading(true);
      loadDecomposition(target);
    } else {
      decomposeAbortRef.current?.abort();
      decomposeAbortRef.current = null;
      if (speakCompTimerRef.current !== null) {
        clearTimeout(speakCompTimerRef.current);
        speakCompTimerRef.current = null;
      }
      setSpeakingComp(null);
    }
    return () => {
      decomposeAbortRef.current?.abort();
      decomposeAbortRef.current = null;
      if (speakCompTimerRef.current !== null) {
        clearTimeout(speakCompTimerRef.current);
        speakCompTimerRef.current = null;
      }
    };
  }, [isOpen, initialWord]);

  useEffect(() => {
    if (!isOpen) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !showYouglish && !showGoogleImages) {
        e.stopPropagation();
        onClose();
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [isOpen, showYouglish, showGoogleImages, onClose]);

  // Tự động tải trước nét chữ (prefetch) cho danh sách từ vựng khi mở modal
  useEffect(() => {
    if (isOpen && filteredLessonWords.length > 0) {
      filteredLessonWords.forEach(w => {
        Array.from(w).filter(c => /[\u4e00-\u9fa5]/.test(c)).forEach(c => prefetchHanziStroke(c));
      });
    }
  }, [isOpen, filteredLessonWords]);

  // Fetch or load decomposition
  const loadDecomposition = (wordToLoad: string) => {
    const cleanWord = wordToLoad.trim();
    if (!cleanWord) {
      setIsLoading(false);
      return;
    }

    decomposeAbortRef.current?.abort();
    const controller = new AbortController();
    decomposeAbortRef.current = controller;

    // Track request ID to ignore any slow in-flight responses from previously viewed words
    currentRequestIdRef.current += 1;
    const thisRequestId = currentRequestIdRef.current;

    setIsQuizMode(false);
    setQuizScore(null);
    setSelectedCharIndex(0);
    setLoadError(false);

    // Xoá ngay lập tức dữ liệu cũ để không bao giờ hiện nội dung của từ vựng khác
    setData(null);

    const chineseChars = Array.from(cleanWord).filter(c => /[\u4e00-\u9fa5]/.test(c));
    if (chineseChars.length === 0) {
      setIsLoading(false);
      return;
    }

    setIsLoading(true);
    chineseChars.forEach(c => prefetchHanziStroke(c));

    // 1. KIỂM TRA DỮ LIỆU ĐÃ TÍNH TOÁN SẴN CHUẨN XÁC (Ưu tiên số 1 - 0ms):
    const hasAllPrecomputed = chineseChars.every(c => Boolean(PRECOMPUTED_CHARACTERS[c]));
    if (hasAllPrecomputed) {
      const instantResult = decomposeWordInstantly(cleanWord);
      if (currentRequestIdRef.current !== thisRequestId) return;
      setData(instantResult);
      saveCachedBreakdown(cleanWord, instantResult);
      setIsLoading(false);
      return;
    }

    // 2. KIỂM TRA BỘ NHỚ ĐỆM (RAM / LocalStorage) - Chỉ nhận dữ liệu thật, không nhận dữ liệu tạm
    const cached = getCachedBreakdown(cleanWord);
    if (cached && cached.word === cleanWord && isValidWordBreakdown(cached)) {
      if (currentRequestIdRef.current !== thisRequestId) return;
      setData(cached);
      setIsLoading(false);
      return;
    }

    const fetchDecompositionOnce = async () => {
      const attemptController = new AbortController();
      const abortRelay = () => attemptController.abort();
      controller.signal.addEventListener("abort", abortRelay, { once: true });
      const timeoutId = window.setTimeout(() => attemptController.abort(), 20000);
      try {
        const res = await fetch("/api/decompose-word", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          signal: attemptController.signal,
          body: JSON.stringify({ word: cleanWord })
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        return await res.json();
      } finally {
        clearTimeout(timeoutId);
        controller.signal.removeEventListener("abort", abortRelay);
      }
    };

    // 3. Tải dữ liệu phân tích bộ thủ chuẩn xác từ máy chủ (kèm retry 1 lần nếu nghẽn tạm thời)
    (async () => {
      try {
        let result: WordDecompositionResult | null = null;
        try {
          result = await fetchDecompositionOnce();
        } catch (firstErr) {
          if (controller.signal.aborted) throw firstErr;
          await new Promise(resolve => window.setTimeout(resolve, 400));
          if (controller.signal.aborted) throw firstErr;
          result = await fetchDecompositionOnce();
        }
        if (currentRequestIdRef.current !== thisRequestId) return;
        if (result && result.characters && result.characters.length > 0) {
          const normalizedResult: WordDecompositionResult = {
            ...result,
            word: cleanWord,
          };
          setData(normalizedResult);
          if (isValidWordBreakdown(normalizedResult)) {
            saveCachedBreakdown(cleanWord, normalizedResult);
          } else {
            setLoadError(true);
          }
        } else {
          setLoadError(true);
        }
        setIsLoading(false);
      } catch (err: any) {
        if (currentRequestIdRef.current !== thisRequestId) return;
        if (err?.name !== "AbortError" || !controller.signal.aborted) {
          setLoadError(true);
          setIsLoading(false);
        }
      }
    })();
  };

  // Lấy các chữ Hán trong từ hiện tại
  const chineseCharsInCurrentWord = React.useMemo(() => {
    return Array.from(currentWord).filter(c => /[\u4e00-\u9fa5]/.test(c));
  }, [currentWord]);

  // Luôn tính Pinyin chuẩn xác cho từng chữ Hán trong từ hiện tại (đồng bộ 100% khi ấn vào từng chữ)
  const charPinyinList = React.useMemo(() => {
    if (chineseCharsInCurrentWord.length === 0) return [];
    const clean = chineseCharsInCurrentWord.join("");
    const proArr = getPinyinPro(clean, { type: "array", toneType: "symbol" });
    return chineseCharsInCurrentWord.map((ch, idx) => {
      const fromData = data?.word === currentWord ? data?.characters?.[idx]?.pinyin : "";
      return fromData || proArr[idx] || getPinyinPro(ch, { toneType: "symbol" }) || "";
    });
  }, [chineseCharsInCurrentWord, data, currentWord]);

  // Ký tự đang hiển thị: LUÔN LUÔN thuộc currentWord, tuyệt đối không lấy từ vựng cũ!
  const activeChar = chineseCharsInCurrentWord[selectedCharIndex] || chineseCharsInCurrentWord[0] || "";

  // Dữ liệu chỉ hợp lệ khi data thuộc đúng từ currentWord hiện tại
  const isDataMatching = Boolean(data && data.word?.trim() === currentWord.trim() && data.characters && data.characters.length > 0);

  // activeCharData CHỈ ĐƯỢC PHÉP dùng khi có dữ liệu chuẩn xác (từ PRECOMPUTED_CHARACTERS hoặc từ server đã phân tích thật)
  const activeCharData: CharacterDecomposition | null = React.useMemo(() => {
    if (!activeChar) return null;
    if (PRECOMPUTED_CHARACTERS[activeChar]) {
      return PRECOMPUTED_CHARACTERS[activeChar];
    }
    if (!isDataMatching || !data?.characters) return null;
    const found = data.characters.find(c => c.char === activeChar) 
      || (data.characters[selectedCharIndex]?.char === activeChar ? data.characters[selectedCharIndex] : null) 
      || null;
    if (!found || isPlaceholderCharData(found)) return null;
    return found;
  }, [isDataMatching, data, activeChar, selectedCharIndex]);

  // Trạng thái đang tải của chữ hiện tại
  const isCurrentCharLoading = isLoading && !activeCharData && chineseCharsInCurrentWord.length > 0;

  // Initialize or re-render HanziWriter when activeChar changes
  useEffect(() => {
    if (!isOpen || !writerContainerRef.current || !activeChar || !/[\u4e00-\u9fa5]/.test(activeChar)) {
      if (writerContainerRef.current) writerContainerRef.current.innerHTML = "";
      return;
    }

    // Clear previous writer
    writerContainerRef.current.innerHTML = "";
    setIsAnimating(false);
    setIsQuizMode(false);
    setQuizScore(null);

    try {
      const writer = HanziWriter.create(writerContainerRef.current, activeChar, {
        width: 215,
        height: 215,
        padding: 14,
        showOutline: true,
        showCharacter: true,
        strokeAnimationSpeed: animationSpeed,
        delayBetweenStrokes: 120,
        // EXACT COLOR SCHEME AS IN USER'S IMAGE:
        // Radical strokes in RED (#dc2626), remaining component in NAVY BLUE (#1e3a8a)!
        radicalColor: '#dc2626',
        strokeColor: '#1e3a8a',
        outlineColor: '#94a3b8', // Nét mờ xám mềm mại, rõ nét chuẩn xác như ảnh mẫu
        drawingColor: '#2563eb',
        highlightColor: '#f59e0b',
        strokeHighlightSpeed: 1.6,
        showHintAfterMisses: 2,
        charDataLoader: (char, onComplete, onErr) => {
          // 0ms instant loading from RAM cache
          if (strokeDataMemoryCache.has(char)) {
            onComplete(strokeDataMemoryCache.get(char));
            return;
          }
          // 0ms instant loading from localStorage
          try {
            const cached = localStorage.getItem("hanzi_stroke_" + char);
            if (cached) {
              const parsed = JSON.parse(cached);
              strokeDataMemoryCache.set(char, parsed);
              onComplete(parsed);
              return;
            }
          } catch (_) {}

          // Use our cached server endpoint with fallback to CDN
          fetch(`/api/hanzi-data/${encodeURIComponent(char)}`)
            .then(res => {
              if (!res.ok) throw new Error("Server cache miss");
              return res.json();
            })
            .then(data => {
              strokeDataMemoryCache.set(char, data);
              try {
                localStorage.setItem("hanzi_stroke_" + char, JSON.stringify(data));
              } catch (_) {}
              onComplete(data);
            })
            .catch(() => {
              fetch(`https://cdn.jsdelivr.net/npm/hanzi-writer-data@2.0/${encodeURIComponent(char)}.json`)
                .then(r => r.json())
                .then(data => {
                  strokeDataMemoryCache.set(char, data);
                  try {
                    localStorage.setItem("hanzi_stroke_" + char, JSON.stringify(data));
                  } catch (_) {}
                  onComplete(data);
                })
                .catch(onErr);
            });
        }
      });

      writerRef.current = writer;

      // Nếu đang bật chế độ chỉ hiện nét mờ (như ảnh của user): ẩn nét màu, chỉ hiện nét mờ
      if (isOutlineOnly) {
        writer.hideCharacter();
        writer.showOutline();
        setIsAnimating(false);
      } else {
        // Animate once on load
        writer.showOutline();
        writer.animateCharacter({
          onComplete: () => setIsAnimating(false)
        });
        setIsAnimating(true);
      }
    } catch (e) {
      console.warn("HanziWriter initialization error:", e);
    }

    return () => {
      if (writerRef.current) {
        try {
          writerRef.current.cancelQuiz?.();
        } catch (_) {}
      }
    };
  }, [isOpen, activeChar, animationSpeed]);

  const [currentQuizStroke, setCurrentQuizStroke] = useState<number>(0);

  // Chỉ gợi ý đúng 1 nét hiện tại để người dùng nhớ lại, không vẽ lại nguyên từ
  const handleHintStroke = () => {
    if (!writerRef.current) return;
    const strokeIndex = currentQuizStroke;
    writerRef.current.highlightStroke(strokeIndex);
    setQuizScore(`💡 Gợi ý nét thứ ${strokeIndex + 1}! Nét vừa nháy sáng để bạn nhớ lại.`);
  };

  // Replay animation function (top-right circular button ↻)
  const handleReplay = () => {
    if (!writerRef.current) return;
    if (isQuizMode) {
      handleHintStroke();
      return;
    }
    setIsOutlineOnly(false);
    setIsQuizMode(false);
    setQuizScore(null);
    setIsAnimating(true);
    writerRef.current.showOutline();
    writerRef.current.animateCharacter({
      onComplete: () => setIsAnimating(false)
    });
  };

  // Bật/tắt chế độ chỉ hiện nét mờ (chuẩn như ảnh người dùng gửi)
  const handleToggleOutlineOnly = () => {
    if (!writerRef.current) return;
    if (isQuizMode) {
      writerRef.current.cancelQuiz();
      setIsQuizMode(false);
      setQuizScore(null);
    }
    if (!isOutlineOnly) {
      setIsOutlineOnly(true);
      setIsAnimating(false);
      writerRef.current.hideCharacter();
      writerRef.current.showOutline();
    } else {
      setIsOutlineOnly(false);
      writerRef.current.showOutline();
      writerRef.current.showCharacter();
    }
  };

  // Toggle quiz mode (tập viết)
  const handleToggleQuiz = () => {
    if (!writerRef.current) return;
    if (isQuizMode) {
      writerRef.current.cancelQuiz();
      setIsQuizMode(false);
      setQuizScore(null);
      if (isOutlineOnly) {
        writerRef.current.hideCharacter();
        writerRef.current.showOutline();
      } else {
        writerRef.current.showOutline();
        writerRef.current.showCharacter();
      }
    } else {
      setIsOutlineOnly(false);
      setIsQuizMode(true);
      setCurrentQuizStroke(0);
      setQuizScore("Hãy vẽ nét theo nét mờ mẫu trên ô...");
      // Đảm bảo nét mờ luôn hiện rõ trên ô kẻ khi tập viết để đồ theo
      writerRef.current.showOutline();
      writerRef.current.quiz({
        showHintAfterMisses: 2,
        highlightColor: '#f59e0b',
        strokeHighlightSpeed: 1.6,
        onMistake: (strokeData: any) => {
          setCurrentQuizStroke(strokeData.strokeNum);
          if (strokeData.mistakesOnStroke >= 2) {
            setQuizScore(`💡 Gợi ý: Nét thứ ${strokeData.strokeNum + 1} vừa nháy sáng trên ô!`);
          } else {
            setQuizScore(`Chưa đúng nét thứ ${strokeData.strokeNum + 1}! Hãy đồ theo nét mờ mẫu.`);
          }
        },
        onCorrectStroke: (strokeData: any) => {
          setCurrentQuizStroke(strokeData.strokeNum + 1);
          setQuizScore(`Đúng nét ${strokeData.strokeNum + 1}/${strokeData.totalStrokes}!`);
        },
        onComplete: (summary: any) => {
          if (summary.totalMistakes === 0) {
            setQuizScore("🎉 Xuất sắc! Bạn đã viết hoàn hảo không sai nét nào!");
          } else {
            setQuizScore(`Hoàn thành! Bạn mắc ${summary.totalMistakes} lỗi nhỏ.`);
          }
        }
      });
    }
  };

  const handleSpeak = (text: string) => {
    speakMandarin(text);
  };

  const [speakingComp, setSpeakingComp] = useState<string | null>(null);

  const handleSpeakComponent = (comp: { component: string; pinyin?: string; name: string }) => {
    const textToSpeak = comp.component;
    setSpeakingComp(comp.component);
    speakMandarin(textToSpeak);
    if (speakCompTimerRef.current !== null) {
      clearTimeout(speakCompTimerRef.current);
    }
    speakCompTimerRef.current = window.setTimeout(() => {
      speakCompTimerRef.current = null;
      setSpeakingComp((prev) => (prev === comp.component ? null : prev));
    }, 1200);
  };

  const handleSelectWord = (word: string) => {
    setCurrentWord(word);
    setSelectedCharIndex(0);
    loadDecomposition(word);
    speakMandarin(word);
  };

  const handleSearchSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (searchInput.trim()) {
      handleSelectWord(searchInput.trim());
      setSearchInput("");
    }
  };

  if (!isOpen) return null;

  return (
    <div 
      className="fixed inset-0 z-[100020] flex items-center justify-center p-2 sm:p-4 md:p-6 bg-slate-900/60 backdrop-blur-sm animate-in fade-in duration-200"
      onClick={onClose}
    >
      <div 
        className="bg-white dark:bg-slate-900 rounded-[28px] shadow-2xl border border-slate-100 dark:border-slate-800 w-full max-w-5xl max-h-[95vh] flex flex-col overflow-hidden"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Modal Header */}
        <div className="flex items-center justify-between px-4 sm:px-6 py-3 border-b border-slate-100 dark:border-slate-800 bg-slate-50/50 dark:bg-slate-800/40 shrink-0">
          <div className="flex items-center gap-2.5 sm:gap-3">
            <div className="w-9 h-9 sm:w-10 sm:h-10 rounded-2xl bg-gradient-to-tr from-rose-500 to-red-600 flex items-center justify-center text-white shadow-md shadow-rose-500/20 shrink-0">
              <Layers className="w-4 h-4 sm:w-5 sm:h-5" />
            </div>
            <div>
              <h3 className="text-base sm:text-lg font-bold text-slate-800 dark:text-slate-100 flex items-center gap-2">
                Chiết tự & Phân tích Bộ thủ
                <span className="text-[11px] font-semibold px-2 py-0.5 rounded-full bg-rose-100 dark:bg-rose-900/40 text-rose-700 dark:text-rose-300">
                  Bộ thủ màu Đỏ
                </span>
              </h3>
              <p className="text-[11px] sm:text-xs text-slate-500 dark:text-slate-400">
                Phân rã cấu tạo chữ Hán theo các bộ thủ & thành phần trực quan
              </p>
            </div>
          </div>

          <div className="flex items-center gap-2">
            <form onSubmit={handleSearchSubmit} className="flex items-center gap-1.5">
              <div className="relative">
                <input
                  type="text"
                  placeholder="Nhập từ/chữ Hán..."
                  value={searchInput}
                  onChange={(e) => setSearchInput(e.target.value)}
                  className="w-28 sm:w-44 px-3 py-1.5 pl-8 text-xs font-medium rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 text-slate-800 dark:text-slate-100 outline-none focus:border-rose-500 focus:ring-2 focus:ring-rose-500/20"
                />
                <Search className="w-3.5 h-3.5 text-slate-400 absolute left-2.5 top-1/2 -translate-y-1/2" />
              </div>
              <button
                type="submit"
                className="px-2.5 sm:px-3 py-1.5 text-xs font-semibold rounded-xl bg-slate-800 text-white hover:bg-slate-900 transition shrink-0"
              >
                Tra
              </button>
            </form>

            <button
              onClick={onClose}
              className="p-1.5 sm:p-2 rounded-xl text-slate-400 hover:text-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800 transition"
              title="Đóng"
            >
              <X className="w-5 h-5" />
            </button>
          </div>
        </div>

        {/* Quick Lesson Words Strip (Only show when not hidden and has highlighted words) */}
        {!hideLessonWords && filteredLessonWords.length > 0 && (
          <div className="px-5 py-2 border-b border-slate-100 dark:border-slate-800 bg-white dark:bg-slate-900 flex items-center gap-2 overflow-x-auto [scrollbar-width:none] [-ms-overflow-style:none] [&::-webkit-scrollbar]:hidden shrink-0">
            <span className="text-xs font-bold text-slate-400 shrink-0 flex items-center gap-1">
              <BookOpen className="w-3.5 h-3.5" /> Từ đã tô đen:
            </span>
            {filteredLessonWords.map((word, idx) => (
              <button
                key={idx}
                onClick={() => handleSelectWord(word)}
                className={`px-2.5 py-0.5 rounded-lg text-xs font-bold transition shrink-0 ${
                  currentWord === word
                    ? "bg-rose-600 text-white shadow-sm"
                    : "bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300 hover:bg-rose-50 hover:text-rose-600"
                }`}
              >
                {word}
              </button>
            ))}
          </div>
        )}

        {/* Modal Content Body */}
        <div className="flex-1 overflow-y-auto custom-scrollbar p-3.5 sm:p-5 space-y-3.5 sm:space-y-4">
          
          {/* Word Overview & Character Attributes Integrated Top Strip */}
          <div className="flex flex-wrap items-center justify-between gap-3 p-3 sm:px-4 sm:py-2.5 rounded-2xl bg-gradient-to-r from-emerald-50/70 via-slate-50/80 to-blue-50/70 dark:from-slate-800/90 dark:via-slate-800 dark:to-slate-900 border border-slate-200/80 dark:border-slate-700/80 shadow-2xs">
            {/* Left: Word + Pinyin + Speaker */}
            <div className="flex items-center gap-3 sm:gap-4 flex-wrap">
              <span 
                className="text-2xl sm:text-3xl font-extrabold text-slate-900 dark:text-white tracking-wider shrink-0 flex items-center gap-0.5"
                style={{ fontFamily: '"Microsoft YaHei", "微软雅黑", sans-serif' }}
              >
                {chineseCharsInCurrentWord.length > 1 ? (
                  chineseCharsInCurrentWord.map((ch, idx) => (
                    <button
                      key={idx}
                      type="button"
                      onClick={() => {
                        setSelectedCharIndex(idx);
                        handleSpeak(ch);
                      }}
                      className={`px-1.5 py-0.5 rounded-xl transition-all cursor-pointer ${
                        selectedCharIndex === idx
                          ? "text-[#32CD32] bg-emerald-100/90 dark:bg-emerald-950/70 font-black shadow-2xs ring-1 ring-emerald-400"
                          : "text-slate-900 dark:text-white hover:text-[#32CD32] hover:bg-slate-100/80"
                      }`}
                      title={`Nhấn để phân tích và nghe phát âm chữ ${ch}`}
                    >
                      {ch}
                    </button>
                  ))
                ) : (
                  <button
                    type="button"
                    onClick={() => handleSpeak(currentWord)}
                    className="px-1.5 py-0.5 rounded-xl transition-colors cursor-pointer text-[#32CD32] hover:text-[#28a428] font-bold"
                    title={`Nhấn để nghe phát âm chữ ${currentWord}`}
                  >
                    {currentWord}
                  </button>
                )}
              </span>

              {charPinyinList.length > 0 && (
                <span className="text-sm sm:text-base font-bold font-mono bg-white/90 dark:bg-slate-800 px-3 py-1 rounded-xl border border-emerald-300/70 dark:border-emerald-800/60 shadow-2xs whitespace-nowrap flex items-center gap-1.5">
                  <span className="text-[#32CD32]">[</span>
                  {chineseCharsInCurrentWord.length > 1 ? (
                    charPinyinList.map((py, idx) => (
                      <button
                        key={idx}
                        type="button"
                        onClick={() => {
                          setSelectedCharIndex(idx);
                          handleSpeak(chineseCharsInCurrentWord[idx]);
                        }}
                        className={`transition-colors cursor-pointer ${
                          selectedCharIndex === idx
                            ? "text-[#32CD32] font-black underline decoration-[#32CD32] decoration-2 underline-offset-4"
                            : "text-slate-600 dark:text-slate-300 hover:text-[#32CD32]"
                        }`}
                        title={`Nghe phát âm chữ ${chineseCharsInCurrentWord[idx]} (${py})`}
                      >
                        {py}
                      </button>
                    ))
                  ) : (
                    <button
                      type="button"
                      onClick={() => handleSpeak(currentWord)}
                      className="text-[#32CD32] font-extrabold cursor-pointer"
                      title={`Nghe phát âm chữ ${currentWord}`}
                    >
                      {charPinyinList[0]}
                    </button>
                  )}
                  <span className="text-[#32CD32]">]</span>
                </span>
              )}

              <button
                onClick={() => handleSpeak(currentWord)}
                className="p-1.5 sm:p-2 rounded-xl bg-white dark:bg-slate-700 text-blue-600 dark:text-blue-400 hover:bg-blue-50 dark:hover:bg-slate-600 border border-blue-100 dark:border-slate-600 shadow-2xs hover:scale-105 active:scale-95 transition cursor-pointer"
                title="Phát âm toàn bộ từ"
              >
                <Volume2 className="w-4 h-4 sm:w-4.5 sm:h-4.5" />
              </button>
            </div>

            {/* Right: Character Attributes Badges (Hán Việt, Số nét, Kết cấu) */}
            <div className="flex flex-wrap items-center gap-1.5 sm:gap-2">
              {!isCurrentCharLoading && activeCharData?.hanviet && (
                <div className="px-2.5 py-1 rounded-xl bg-rose-50 dark:bg-rose-900/30 border border-rose-200 dark:border-rose-800 text-rose-700 dark:text-rose-300 text-xs font-bold shadow-2xs">
                  Hán Việt: <span className="font-extrabold">{activeCharData.hanviet}</span>
                </div>
              )}
              {!isCurrentCharLoading && activeCharData?.strokeCount ? (
                <div className="px-2.5 py-1 rounded-xl bg-blue-50 dark:bg-blue-900/30 border border-blue-200 dark:border-blue-800 text-blue-700 dark:text-blue-300 text-xs font-semibold shadow-2xs">
                  Tổng: <b>{activeCharData.strokeCount} nét</b>
                </div>
              ) : null}
              {!isCurrentCharLoading && activeCharData?.structure && (
                <div className="px-2.5 py-1 rounded-xl bg-amber-50 dark:bg-amber-900/30 border border-amber-200 dark:border-amber-800 text-amber-700 dark:text-amber-300 text-xs font-semibold shadow-2xs">
                  Kết cấu: <b>{activeCharData.structure}</b>
                </div>
              )}
            </div>
          </div>

          {/* Main Content Grid: Left (Mizi-ge Card) vs Right (Radical Breakdown Details) */}
          <div className="grid grid-cols-1 md:grid-cols-12 gap-4 sm:gap-5 items-start">
            
            {/* Left Column: The Mizi-ge (米字格) Character Card */}
            <div className="md:col-span-5 flex flex-col items-center">
              
              {/* Card Container */}
              <div className="relative w-[230px] h-[230px] sm:w-[245px] sm:h-[245px] bg-[#f8f9fa] dark:bg-slate-800/80 rounded-[28px] shadow-sm border border-slate-200 dark:border-slate-700/80 flex items-center justify-center p-2 select-none overflow-hidden group">
                
                {/* Rice-Grid (米字格) Guidelines: center vertical, center horizontal, and dashed diagonals */}
                <div className="absolute inset-0 pointer-events-none">
                  {/* Horizontal midline */}
                  <div className="absolute top-1/2 left-0 right-0 h-[1px] bg-slate-300/60 dark:bg-slate-600/40 -translate-y-1/2" />
                  {/* Vertical midline */}
                  <div className="absolute left-1/2 top-0 bottom-0 w-[1px] bg-slate-300/60 dark:bg-slate-600/40 -translate-x-1/2" />
                  {/* Diagonal dashed line (top-left to bottom-right) */}
                  <svg className="absolute inset-0 w-full h-full" xmlns="http://www.w3.org/2000/svg">
                    <line x1="0" y1="0" x2="100%" y2="100%" stroke="rgba(203, 213, 225, 0.45)" strokeWidth="1" strokeDasharray="4 4" />
                    <line x1="0" y1="100%" x2="100%" y2="0" stroke="rgba(203, 213, 225, 0.45)" strokeWidth="1" strokeDasharray="4 4" />
                  </svg>
                </div>

                {/* Circular Replay Button ↻ at Top-Right */}
                <button
                  onClick={handleReplay}
                  className="absolute top-2.5 right-2.5 z-10 w-8 h-8 rounded-full bg-slate-200/80 hover:bg-slate-300/90 dark:bg-slate-700 dark:hover:bg-slate-600 text-slate-700 dark:text-slate-200 flex items-center justify-center transition-all shadow-sm active:scale-90"
                  title={isQuizMode ? "Gợi ý 1 nét tiếp theo để nhớ lại" : "Xem lại hoạt họa viết từng nét"}
                >
                  <RotateCcw className={`w-3.5 h-3.5 ${isAnimating ? 'animate-spin' : ''}`} />
                </button>

                {/* HanziWriter Canvas mount point */}
                <div 
                  ref={writerContainerRef} 
                  className={`relative z-0 flex items-center justify-center ${!isQuizMode ? "cursor-pointer" : "cursor-crosshair"}`}
                  onClick={!isQuizMode ? handleReplay : undefined}
                  title={!isQuizMode ? "Nhấn để xem lại hoạt họa nét vẽ" : undefined}
                />

                {/* Quiz feedback overlay */}
                {isQuizMode && quizScore && (
                  <div className="absolute bottom-2 left-2 right-2 text-center text-xs font-bold py-1 px-2 bg-white/95 dark:bg-slate-900/95 rounded-xl text-blue-600 dark:text-blue-400 shadow-sm border border-blue-200 dark:border-blue-800">
                    {quizScore}
                  </div>
                )}
              </div>

              {/* Action Buttons below Mizi-ge Card */}
              <div className="flex flex-wrap items-center justify-center gap-1.5 mt-2.5 w-full">
                {!isQuizMode ? (
                  <button
                    onClick={handleReplay}
                    className="flex items-center gap-1 px-2.5 py-1.5 rounded-xl bg-slate-100 hover:bg-slate-200 dark:bg-slate-800 dark:hover:bg-slate-700 text-slate-700 dark:text-slate-200 text-xs font-semibold transition"
                    title="Xem hoạt họa viết cả chữ"
                  >
                    <Play className="w-3.5 h-3.5 fill-current" />
                    Phát nét
                  </button>
                ) : (
                  <button
                    onClick={handleHintStroke}
                    className="flex items-center gap-1 px-2.5 py-1.5 rounded-xl bg-amber-500 hover:bg-amber-600 text-white text-xs font-bold transition shadow-sm active:scale-95"
                    title="Chỉ gợi ý 1 nét tiếp theo để nhớ lại, không vẽ lại nguyên từ"
                  >
                    <Lightbulb className="w-3.5 h-3.5" />
                    Gợi ý 1 nét
                  </button>
                )}

                <button
                  onClick={handleToggleQuiz}
                  className={`flex items-center gap-1 px-2.5 py-1.5 rounded-xl text-xs font-semibold transition ${
                    isQuizMode
                      ? "bg-blue-600 text-white shadow-sm"
                      : "bg-blue-50 dark:bg-blue-900/30 text-blue-600 dark:text-blue-300 hover:bg-blue-100"
                  }`}
                >
                  <Edit3 className="w-3.5 h-3.5" />
                  {isQuizMode ? "Dừng viết" : "Tập viết"}
                </button>

                <button
                  onClick={handleToggleOutlineOnly}
                  className={`flex items-center gap-1 px-2.5 py-1.5 rounded-xl text-xs font-semibold border transition active:scale-95 ${
                    isOutlineOnly
                      ? "bg-slate-800 dark:bg-slate-100 text-white dark:text-slate-900 border-slate-800 shadow-sm ring-1 ring-slate-400/40"
                      : "bg-white dark:bg-slate-800 border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-200 hover:bg-slate-50"
                  }`}
                  title="Hiển thị nét mờ mẫu trên ô kẻ"
                >
                  <Eye className="w-3.5 h-3.5" />
                  Nét mờ
                </button>

                <button
                  onClick={() => handleSpeak(activeChar)}
                  className="p-1.5 rounded-xl bg-rose-50 dark:bg-rose-900/30 text-rose-600 dark:text-rose-300 hover:bg-rose-100 transition"
                  title="Nghe phát âm chữ này"
                >
                  <Volume2 className="w-4 h-4" />
                </button>

                {/* Tốc độ viết (0.5x, 1x, 1.5x) */}
                <div className="flex items-center gap-1 text-[11px] text-slate-500 dark:text-slate-400 font-medium">
                  {[0.5, 1.0, 1.5].map((spd) => (
                    <button
                      key={spd}
                      onClick={() => setAnimationSpeed(spd)}
                      className={`px-1.5 py-1 rounded-lg text-[10px] font-bold transition active:scale-95 ${
                        animationSpeed === spd
                          ? "bg-slate-700 dark:bg-slate-200 text-white dark:text-slate-900 shadow-2xs"
                          : "bg-slate-100 hover:bg-slate-200 dark:bg-slate-800 text-slate-600 dark:text-slate-300"
                      }`}
                    >
                      {spd}x
                    </button>
                  ))}
                </div>
              </div>

              {/* Color Legend below Mizi-ge Card */}
              <div className="flex items-center justify-center gap-3.5 mt-2 text-xs font-semibold">
                <div className="flex items-center gap-1.5">
                  <span className="w-2.5 h-2.5 rounded-full bg-[#dc2626] shadow-sm inline-block" />
                  <span className="text-slate-600 dark:text-slate-300 text-[11px] sm:text-xs">
                    Bộ thủ chính: <b className="text-rose-600">{activeCharData?.mainRadical || (isCurrentCharLoading ? "..." : "Đỏ")}</b>
                  </span>
                </div>
                <div className="flex items-center gap-1.5">
                  <span className="w-2.5 h-2.5 rounded-full bg-[#1e3a8a] shadow-sm inline-block" />
                  <span className="text-slate-600 dark:text-slate-300 text-[11px] sm:text-xs">
                    Thành phần còn lại
                  </span>
                </div>
              </div>
            </div>

            {/* Right Column: Detailed Radical & Component Breakdown */}
            <div className="md:col-span-7 space-y-2">
              
              {/* Header Title of Components */}
              <div className="flex items-center justify-between pb-0.5">
                <h4 className="text-xs font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400">
                  Cấu tạo chia các bộ thủ & thành phần {!isCurrentCharLoading && activeCharData?.components ? `(${activeCharData.components.length})` : ''}
                </h4>
                <span className="text-[10px] sm:text-[11px] text-slate-400">Bấm vào bộ thủ để nghe âm đọc</span>
              </div>

              {/* Components Breakdown Cards (Chia các bộ phận/bộ thủ) */}
              {isCurrentCharLoading ? (
                <div className="p-8 rounded-2xl bg-[#f8f9fa] dark:bg-slate-800/80 border border-slate-200 dark:border-slate-700/80 flex flex-col items-center justify-center gap-2 text-slate-500 min-h-[140px]">
                  <Loader2 className="w-5 h-5 animate-spin text-rose-500" />
                  <span className="text-xs font-medium">Đang tải cấu tạo bộ thủ của chữ {activeChar}...</span>
                </div>
              ) : activeCharData?.components && activeCharData.components.length > 0 ? (
                <div className="flex flex-col gap-2">
                  {activeCharData.components.map((comp, cIdx) => {
                    const isMainRadical = comp.color === '#dc2626' || comp.component === activeCharData.mainRadical;
                    const isSpeakingThis = speakingComp === comp.component;
                    return (
                      <div
                        key={cIdx}
                        onClick={() => handleSpeakComponent(comp)}
                        className={`p-3 sm:p-3.5 rounded-2xl border transition-all cursor-pointer select-none group relative bg-[#f8f9fa] dark:bg-slate-800/80 active:scale-[0.99] ${
                          isMainRadical
                            ? "border-red-200/90 dark:border-red-900/50 hover:border-red-300 dark:hover:border-red-700 hover:bg-red-50/50 dark:hover:bg-red-950/20 shadow-2xs"
                            : "border-blue-200/90 dark:border-blue-900/50 hover:border-blue-300 dark:hover:border-blue-700 hover:bg-blue-50/50 dark:hover:bg-blue-950/20 shadow-2xs"
                        } ${
                          isSpeakingThis
                            ? (isMainRadical
                                ? "ring-2 ring-red-500 border-red-500 shadow-sm"
                                : "ring-2 ring-blue-600 border-blue-600 shadow-sm")
                            : "hover:shadow-xs"
                        }`}
                        title={`Nhấn để nghe phát âm tiếng Trung: ${comp.component} (${comp.pinyin || ''})`}
                      >
                        <div className="flex items-start gap-3">
                          {/* Radical Glyph Badge lớn, nổi bật */}
                          <div
                            className={`w-10 h-10 sm:w-11 sm:h-11 rounded-xl flex items-center justify-center text-xl sm:text-2xl font-bold text-white shadow-sm shrink-0 transition-transform group-hover:scale-105 ${
                              isMainRadical ? "bg-[#dc2626]" : "bg-[#1e3a8a]"
                            } ${isSpeakingThis ? "animate-pulse ring-2 ring-white" : ""}`}
                          >
                            {comp.component}
                          </div>

                          {/* Khối thông tin chi tiết */}
                          <div className="flex-1 min-w-0">
                            {/* Hàng 1: Tên bộ thủ + Huy hiệu phân loại + Nút loa */}
                            <div className="flex items-center justify-between gap-2">
                              <h5 className={`text-[14px] sm:text-[15px] font-bold truncate ${isMainRadical ? "text-red-950 dark:text-red-100" : "text-blue-950 dark:text-blue-100"}`}>
                                {comp.name}
                              </h5>

                              <div className="flex items-center gap-1.5 shrink-0">
                                <span
                                  className={`text-[10px] font-bold px-2 py-0.5 rounded-full whitespace-nowrap ${
                                    isMainRadical
                                      ? "bg-red-100 dark:bg-red-900/60 text-red-800 dark:text-red-200"
                                      : "bg-blue-100 dark:bg-blue-900/60 text-blue-800 dark:text-blue-200"
                                  }`}
                                >
                                  {isMainRadical ? "Bộ thủ chính" : "Thành phần"}
                                </span>
                                <button
                                  type="button"
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    handleSpeakComponent(comp);
                                  }}
                                  className={`p-1 rounded-lg transition-all ${
                                    isSpeakingThis
                                      ? (isMainRadical ? "bg-red-600 text-white shadow-sm animate-pulse" : "bg-blue-600 text-white shadow-sm animate-pulse")
                                      : (isMainRadical
                                          ? "bg-white dark:bg-slate-700 text-red-600 hover:bg-red-100 dark:hover:bg-red-900/50 shadow-xs"
                                          : "bg-white dark:bg-slate-700 text-blue-600 hover:bg-blue-100 dark:hover:bg-blue-900/50 shadow-xs")
                                  }`}
                                  title="Nghe phát âm"
                                >
                                  <Volume2 className="w-3.5 h-3.5" />
                                </button>
                              </div>
                            </div>

                            {/* Hàng 2: Âm Hán Việt, Pinyin & số nét */}
                            <div className="flex items-center flex-wrap gap-x-2 gap-y-0.5 text-xs text-slate-500 dark:text-slate-400 mt-0.5">
                              {comp.hanviet && (
                                <span>
                                  Âm Hán Việt: <b className="text-slate-800 dark:text-slate-200 font-semibold">{comp.hanviet}</b>
                                </span>
                              )}
                              {comp.pinyin && (
                                <span className={`font-mono font-bold px-1.5 py-0.2 rounded text-[11px] ${isMainRadical ? "bg-red-50 dark:bg-red-950/60 text-red-600 dark:text-red-400" : "bg-blue-50 dark:bg-blue-950/60 text-blue-600 dark:text-blue-400"}`}>
                                  [{comp.pinyin}]
                                </span>
                              )}
                              {comp.strokes ? (
                                <span className="text-[11px] text-slate-400 dark:text-slate-500 font-normal">
                                  • {comp.strokes} nét
                                </span>
                              ) : null}
                            </div>

                            {/* Hàng 3: Ý nghĩa */}
                            {comp.meaning && (
                              <p className="text-xs text-slate-600 dark:text-slate-300 mt-1 leading-snug">
                                {comp.meaning}
                              </p>
                            )}

                            {/* Hàng 4: Vai trò cấu tạo */}
                            {comp.role && (
                              <div className="mt-1.5 pt-1.5 border-t border-slate-200/60 dark:border-slate-700/60 flex items-center gap-1.5 text-[11px] text-slate-500 dark:text-slate-400">
                                <span className={`w-1.5 h-1.5 rounded-full shrink-0 ${isMainRadical ? "bg-red-500" : "bg-blue-500"}`} />
                                <span className="text-slate-500 dark:text-slate-400 shrink-0 font-medium">Vai trò:</span>
                                <span className="text-slate-800 dark:text-slate-200 font-medium">{comp.role}</span>
                              </div>
                            )}
                          </div>
                        </div>
                      </div>
                    );
                  })}
                </div>
              ) : chineseCharsInCurrentWord.length === 0 ? (
                <div className="p-4 rounded-2xl bg-[#f8f9fa] dark:bg-slate-800 text-xs text-slate-500 dark:text-slate-400 border border-slate-200 dark:border-slate-700 text-center">
                  Không có chữ Hán nào trong "{currentWord}" để phân tích bộ thủ.
                </div>
              ) : (
                <div className="p-4 rounded-2xl bg-[#f8f9fa] dark:bg-slate-800 text-xs text-slate-600 dark:text-slate-300 border border-slate-200 dark:border-slate-700 flex flex-col items-center gap-2 text-center">
                  <p>
                    {loadError
                      ? `Không thể tải chi tiết bộ thủ cho chữ "${activeChar}".`
                      : `Chưa có dữ liệu chiết tự chi tiết cho chữ "${activeChar}".`}
                  </p>
                  <button
                    type="button"
                    onClick={() => loadDecomposition(currentWord)}
                    className="px-3 py-1.5 rounded-xl bg-rose-600 hover:bg-rose-700 text-white text-xs font-semibold transition cursor-pointer"
                  >
                    Thử tải lại
                  </button>
                </div>
              )}
            </div>
          </div>
        </div>

        {/* Modal Footer */}
        <div className="px-5 py-2 border-t border-slate-100 dark:border-slate-800 bg-slate-50/50 dark:bg-slate-800/40 flex items-center justify-between shrink-0">
          <div className="text-xs text-slate-500 flex items-center gap-1.5">
            <span className="w-2 h-2 rounded-full bg-emerald-500 animate-pulse" />
            <span>Mẹo: Bạn có thể nhấn vào từng chữ Hán ở thanh trên để xem bộ thủ riêng của chữ đó.</span>
          </div>
        </div>
      </div>

      {/* YouGlish Video Modal */}
      <YouglishModal
        isOpen={showYouglish}
        onClose={() => setShowYouglish(false)}
        initialWord={currentWord}
        pinyin={data?.pinyin}
        translation={data?.translation}
      />

      {/* Google Images Modal */}
      <GoogleImagesModal
        isOpen={showGoogleImages}
        onClose={() => {
          setShowGoogleImages(false);
          setImageSearchKeyword("");
        }}
        initialWord={currentWord}
        pinyin={data?.pinyin}
        translation={data?.translation}
        initialQuery={imageSearchKeyword || currentWord}
      />
    </div>
  );
}
