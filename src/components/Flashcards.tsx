import React, { useState, useEffect } from "react";
import { SavedWord, Folder } from "../types";
import { motion, AnimatePresence } from "motion/react";
import { speakMandarin, prefetchMandarinSpeech, cancelSpeech } from "../utils/speech";
import CustomFolderSelect from "./CustomFolderSelect";
import { calculateSM2 } from "../utils/sm2";
import { Loader2, ArrowRight, RotateCcw, Volume2, Check, BrainCircuit, RefreshCw, Maximize2, Minimize2, ArrowLeft, ArrowLeftRight, Folder as FolderIcon, FolderTree, Layers, Video, Image as ImageIcon, PauseCircle } from "lucide-react";
import RadicalBreakdownModal from "./RadicalBreakdownModal";
import YouglishModal from "./YouglishModal";
import GoogleImagesModal from "./GoogleImagesModal";
import { getHskLevel } from "../utils/hskLookup";
import { getPartOfSpeechTextColor, getHskTextColor } from "../utils/wordTypeColors";

interface FlashcardsProps {
  words: SavedWord[];
  folders?: Folder[];
  initialFolderId?: string | null;
  onReviewWord: (id: string, grade: number, mode: 'zh-vi' | 'vi-zh') => void; 
  onToggleWordStatus?: (id: string, isKnown: boolean) => void;
  onToggleSuspendWord?: (id: string | string[], isSuspended?: boolean) => void;
  onResetProgress?: (folderId: string | null, mode: 'zh-vi' | 'vi-zh') => void;
  onClose: () => void;
  learningMode: 'zh-vi' | 'vi-zh';
  onChangeMode?: (mode: 'zh-vi' | 'vi-zh') => void;
  onOpenRadicalBreakdown?: (word: string) => void;
}

export default function Flashcards({ words, folders = [], initialFolderId = null, onReviewWord, onToggleWordStatus, onToggleSuspendWord, onResetProgress, onClose, learningMode, onChangeMode, onOpenRadicalBreakdown }: FlashcardsProps) {
  const [selectedFolderId, setSelectedFolderId] = useState<string | null>(initialFolderId);
  const [includeSubfolders, setIncludeSubfolders] = useState<boolean>(true);
  const [dueWords, setDueWords] = useState<SavedWord[]>([]);
  const [currentIndex, setCurrentIndex] = useState(0);
  const [showAnswer, setShowAnswer] = useState(false);
  const [sessionCompleted, setSessionCompleted] = useState(false);
  const [completedCount, setCompletedCount] = useState(0);
  const [initialDueCount, setInitialDueCount] = useState(0);
  const [hasStartedSession, setHasStartedSession] = useState(false);
  const [isExpanded, setIsExpanded] = useState(false);
  const [hanziInput, setHanziInput] = useState("");
  const [isCorrect, setIsCorrect] = useState<boolean | null>(null);
  const [isInternalRadicalOpen, setIsInternalRadicalOpen] = useState(false);
  const [internalRadicalWord, setInternalRadicalWord] = useState<string>("是");
  const [showYouglish, setShowYouglish] = useState(false);
  const [showGoogleImages, setShowGoogleImages] = useState(false);

  const progressPercent = sessionCompleted || initialDueCount === 0 
    ? 100 
    : Math.min(100, Math.round((completedCount / initialDueCount) * 100));

  const handleOpenRadicals = (wordText: string) => {
    if (onOpenRadicalBreakdown) {
      onOpenRadicalBreakdown(wordText);
    } else {
      setInternalRadicalWord(wordText);
      setIsInternalRadicalOpen(true);
    }
  };
  useEffect(() => {
    setSelectedFolderId(initialFolderId);
    setHasStartedSession(false);
  }, [initialFolderId]);

  useEffect(() => {
    return () => {
      cancelSpeech();
    };
  }, []);

  useEffect(() => {
    const className = 'flashcards-active';
    const wasActive = document.body.classList.contains(className);
    document.body.classList.add(className);

    return () => {
      if (!wasActive) {
        document.body.classList.remove(className);
      }
    };
  }, []);

  const matchesSelectedFolder = (wordFolderId?: string | null) => {
    if (!selectedFolderId || selectedFolderId === 'all') return true;
    if (selectedFolderId === 'uncategorized') return !wordFolderId;
    if (wordFolderId === selectedFolderId) return true;
    if (!includeSubfolders) return false;
    const visited = new Set<string>();
    let currentParent = folders.find(f => f.id === wordFolderId)?.parentId;
    while (currentParent && !visited.has(currentParent)) {
      if (currentParent === selectedFolderId) return true;
      visited.add(currentParent);
      currentParent = folders.find(f => f.id === currentParent)?.parentId;
    }
    return false;
  };

  useEffect(() => {
    if (hasStartedSession) return;
    // Filter due words
    const now = Date.now();
    const due = words.filter(w => {
      if (!matchesSelectedFolder(w.folderId)) return false;
      if (w.isKnown || w.isSuspended) return false;
      const nextReviewDate = learningMode === 'zh-vi' ? w.nextReviewDateZhVi : w.nextReviewDateViZh;
      return !nextReviewDate || nextReviewDate <= now;
    });
    const shuffled = [...due];
    for (let i = shuffled.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [shuffled[i], shuffled[j]] = [shuffled[j], shuffled[i]];
    }
    setDueWords(shuffled);
    setCurrentIndex(0);
    setShowAnswer(false);
    setSessionCompleted(false);
    setCompletedCount(0);
    setInitialDueCount(due.length);
  }, [words, folders, learningMode, selectedFolderId, hasStartedSession, includeSubfolders]);

  useEffect(() => {
    if (!showAnswer) {
      setHanziInput("");
      setIsCorrect(null);
    }
  }, [showAnswer]);

  const currentWord = dueWords[currentIndex];

  // Prefetch current card and next upcoming cards so flipping to the back plays cached audio instantaneously
  useEffect(() => {
    if (!dueWords.length || sessionCompleted) return;
    const windowWords = dueWords.slice(currentIndex, currentIndex + 3);
    windowWords.forEach((w) => {
      if (w?.text) {
        prefetchMandarinSpeech(w.text);
      }
    });
  }, [dueWords, currentIndex, sessionCompleted]);

  const revealAnswer = () => {
    if (!currentWord || showAnswer) return;
    if (learningMode === 'vi-zh' && hanziInput.trim()) {
      setIsCorrect(hanziInput.trim() === currentWord.text);
    }
    speakMandarin(currentWord.text, 1.0);
    setShowAnswer(true);
  };

  const handleSpeak = (e?: React.MouseEvent) => {
    if (e) e.stopPropagation();
    if (currentWord) {
      speakMandarin(currentWord.text, 1.0);
    }
  };

  const handleGrade = (grade: number) => {
    if (currentWord) {
      if (!hasStartedSession) setHasStartedSession(true);
      
      onReviewWord(currentWord.id, grade, learningMode);

      let newDueWords = [...dueWords];
      let newLength = dueWords.length;

      if (grade === 4) { // Easy
        setCompletedCount(prev => prev + 1);
      }
      
      if (grade === 1) { // Again
        const insertIndex = Math.min(currentIndex + 3, newDueWords.length);
        newDueWords.splice(insertIndex, 0, currentWord);
        newLength++;
      } else if (grade === 2) { // Hard
        const insertIndex = Math.min(currentIndex + 5, newDueWords.length);
        newDueWords.splice(insertIndex, 0, currentWord);
        newLength++;
      } else if (grade === 3) { // Good
        newDueWords.push(currentWord);
        newLength++;
      }
      
      setDueWords(newDueWords);

      if (currentIndex < newLength - 1) {
        setCurrentIndex(prev => prev + 1);
        setShowAnswer(false);
      } else {
        setSessionCompleted(true);
      }
    }
  };

  const handleMarkAsKnown = () => {
    if (!currentWord) return;
    if (!hasStartedSession) setHasStartedSession(true);

    if (onToggleWordStatus) {
      onToggleWordStatus(currentWord.id, true);
    } else {
      try {
        const stored = localStorage.getItem("saved_chinese_words");
        if (stored) {
          const list: SavedWord[] = JSON.parse(stored);
          const updated = list.map(w => w.id === currentWord.id ? { ...w, isKnown: true, lastModified: Date.now() } : w);
          localStorage.setItem("saved_chinese_words", JSON.stringify(updated));
        }
      } catch (err) {
        console.error("Error updating word isKnown:", err);
      }
    }

    onReviewWord(currentWord.id, 4, learningMode);

    setCompletedCount(prev => prev + 1);

    if (currentIndex < dueWords.length - 1) {
      setCurrentIndex(prev => prev + 1);
      setShowAnswer(false);
    } else {
      setSessionCompleted(true);
    }
  };

  const handleSuspendCard = () => {
    if (!currentWord) return;
    if (!hasStartedSession) setHasStartedSession(true);

    if (onToggleSuspendWord) {
      onToggleSuspendWord(currentWord.id, true);
    } else {
      try {
        const stored = localStorage.getItem("saved_chinese_words");
        if (stored) {
          const list: SavedWord[] = JSON.parse(stored);
          const updated = list.map(w => w.id === currentWord.id ? { ...w, isSuspended: true, lastModified: Date.now() } : w);
          localStorage.setItem("saved_chinese_words", JSON.stringify(updated));
        }
      } catch (err) {
        console.error("Error suspending word:", err);
      }
    }

    setCompletedCount(prev => prev + 1);

    if (currentIndex < dueWords.length - 1) {
      setCurrentIndex(prev => prev + 1);
      setShowAnswer(false);
    } else {
      setSessionCompleted(true);
    }
  };


  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      const isTextInput = (e.target instanceof HTMLInputElement && e.target.type !== 'checkbox' && e.target.type !== 'radio') || e.target instanceof HTMLTextAreaElement;
      if (isTextInput && !showAnswer) return;
      if (isInternalRadicalOpen || showYouglish || showGoogleImages) return;
      if (!currentWord || sessionCompleted) return;

      // Phím tắt @ (Shift+2) để tạm hoãn thẻ (Anki Toggle Suspend)
      if (e.key === '@' || (e.shiftKey && e.code === 'Digit2')) {
        e.preventDefault();
        handleSuspendCard();
        return;
      }

      // Phím tắt số 5 để chuyển từ vựng sang phần đã biết
      if (e.key === '5' || e.code === 'Digit5' || e.code === 'Numpad5') {
        e.preventDefault();
        handleMarkAsKnown();
        return;
      }

      if (!showAnswer && (e.code === 'Space' || e.code === 'Enter')) {
        e.preventDefault();
        revealAnswer();
      } else if (showAnswer) {
        if (e.code === 'KeyR' || e.key === 'r' || e.key === 'R') {
          e.preventDefault();
          setShowAnswer(false);
        } else if (e.key === '1') {
          e.preventDefault();
          handleGrade(1);
        } else if (e.key === '2') {
          e.preventDefault();
          handleGrade(2);
        } else if (e.key === '3' || e.code === 'Space') {
          e.preventDefault();
          handleGrade(3);
        } else if (e.key === '4') {
          e.preventDefault();
          handleGrade(4);
        }
      }
    };

    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [currentWord, showAnswer, sessionCompleted, dueWords, currentIndex, hasStartedSession, learningMode, onReviewWord, onToggleWordStatus, onToggleSuspendWord, hanziInput, isInternalRadicalOpen, showYouglish, showGoogleImages]);

  const containerClass = isExpanded 
    ? "fixed inset-0 z-50 bg-white/95 dark:bg-slate-900/95 backdrop-blur flex flex-col items-center overflow-y-auto px-4 py-4 sm:py-6"
    : "max-w-xl mx-auto py-4 flex flex-col items-center";

  const totalWordsInFolder = words.filter(w => !w.isKnown && !w.isSuspended && matchesSelectedFolder(w.folderId)).length;

  return (
    <div className={containerClass}>
      <div className={`w-full flex justify-between items-center mb-4 max-w-xl mx-auto gap-4`}>
        <div className="flex flex-wrap items-center gap-3">
          <button 
            onClick={() => {
              if (onChangeMode) {
                onChangeMode(learningMode === 'zh-vi' ? 'vi-zh' : 'zh-vi');
                setHasStartedSession(false);
              }
            }}
            className="flex w-fit items-center gap-1.5 text-xs font-semibold px-3 py-1.5 bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700 transition-colors text-slate-600 dark:text-slate-300 rounded-full shadow-sm cursor-pointer"
            title="Đổi chiều ôn tập"
          >
            <ArrowLeftRight className="w-3.5 h-3.5" />
            {learningMode === 'zh-vi' ? 'Hán-Việt' : 'Việt-Hán'}
          </button>
          {folders.length > 0 && (
            <div className="flex items-center gap-1">
              <CustomFolderSelect
                folders={folders}
                selectedFolderId={selectedFolderId}
                onSelectFolder={(id) => {
                  setSelectedFolderId(id);
                  setHasStartedSession(false);
                }}
              />
            </div>
          )}
          {onResetProgress && (
            <button
              onClick={() => {
              setHasStartedSession(false);
              console.log("Reset button clicked!", { selectedFolderId, learningMode });
              if (onResetProgress) {
                onResetProgress(selectedFolderId, learningMode);
              }
            }}
              className="p-1.5 text-slate-400 hover:text-red-500 dark:hover:text-red-400 transition-colors bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-full shadow-sm"
              title="Học lại từ đầu"
            >
              <RotateCcw className="w-4 h-4" />
            </button>
          )}
        </div>
        <div className="flex items-center gap-1 sm:gap-2">
          {dueWords.length > 0 && !sessionCompleted && (
            <span className="text-sm font-medium text-slate-500 dark:text-slate-400 hidden sm:inline mr-2">
              <span className="text-slate-800 dark:text-slate-100">{Math.min(completedCount, initialDueCount)}</span> / {initialDueCount}
            </span>
          )}
          <button 
            onClick={() => setIsExpanded(!isExpanded)} 
            className="p-2 text-slate-400 hover:text-slate-600 dark:hover:text-slate-200 transition-colors"
            title={isExpanded ? "Thu nhỏ" : "Mở rộng"}
          >
            {isExpanded ? <Minimize2 className="w-5 h-5" /> : <Maximize2 className="w-5 h-5" />}
          </button>
          <button
            onClick={onClose}
            className="inline-flex h-10 w-10 items-center justify-center text-slate-500 hover:text-slate-700 dark:text-slate-400 dark:hover:text-slate-200 transition-colors bg-slate-100 dark:bg-slate-800 rounded-full hover:bg-slate-200 dark:hover:bg-slate-700"
            title="Quay về danh sách từ vựng"
            aria-label="Quay về danh sách từ vựng"
          >
            <ArrowLeft className="w-5 h-5" />
          </button>
        </div>
      </div>
      
      {/* Progress Bar */}
      {dueWords.length > 0 && (
        <div className="w-full max-w-xl mx-auto mb-4 px-1">
          <div className="relative h-4.5 w-full bg-slate-200 dark:bg-slate-700 rounded-full overflow-hidden flex items-center justify-center shadow-inner">
            <div 
              className="h-full bg-emerald-500 transition-all duration-500 ease-out absolute left-0 top-0 bottom-0" 
              style={{ width: `${progressPercent}%` }}
            >
              <div className="absolute top-0.5 left-2 right-2 h-1 bg-white/20 rounded-full"></div>
            </div>
            <span className="relative z-10 text-[10.5px] font-extrabold tracking-wide text-slate-800 dark:text-slate-100 drop-shadow-[0_1px_1px_rgba(255,255,255,0.7)] dark:drop-shadow-[0_1px_1px_rgba(0,0,0,0.8)] select-none">
              {progressPercent}%
            </span>
          </div>
        </div>
      )}


      {totalWordsInFolder === 0 ? (
        <div className="flex flex-col items-center justify-center py-12 px-4 text-center flex-1">
          <div className="w-16 h-16 bg-slate-100 dark:bg-slate-800 rounded-full flex items-center justify-center mb-4">
            <Check className="w-8 h-8 text-green-500" />
          </div>
          <h3 className="text-xl font-bold text-slate-800 dark:text-slate-100 mb-2">Không còn từ vựng nào</h3>
          <p className="text-slate-500 dark:text-slate-400 mb-6">Thư mục này hiện không có từ vựng nào cần học.</p>
          {onResetProgress && (
            <button
              onClick={() => {
              setHasStartedSession(false);
              console.log("Reset button clicked!", { selectedFolderId, learningMode });
              if (onResetProgress) {
                onResetProgress(selectedFolderId, learningMode);
              }
            }}
              className="px-6 py-2.5 bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-700 hover:bg-slate-50 dark:hover:bg-slate-700 text-slate-600 dark:text-slate-300 font-semibold rounded-full shadow-sm transition-colors flex items-center gap-2"
            >
              <RotateCcw className="w-4 h-4" /> Học lại từ đầu
            </button>
          )}
        </div>
      ) : dueWords.length === 0 || sessionCompleted ? (
        <div className="flex flex-col items-center justify-center py-12 px-4 text-center flex-1">
          <div className="w-16 h-16 bg-emerald-100 dark:bg-emerald-900/40 rounded-full flex items-center justify-center mb-4">
            <BrainCircuit className="w-8 h-8 text-emerald-500" />
          </div>
          <h3 className="text-xl font-bold text-slate-800 dark:text-slate-100 mb-2">Tuyệt vời!</h3>
          <p className="text-slate-500 dark:text-slate-400 mb-6">Bạn đã hoàn thành phiên ôn tập flashcard hiện tại.</p>
          {onResetProgress && (
            <button
              onClick={() => {
              setHasStartedSession(false);
              console.log("Reset button clicked!", { selectedFolderId, learningMode });
              if (onResetProgress) {
                onResetProgress(selectedFolderId, learningMode);
              }
            }}
              className="px-6 py-2.5 bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-700 hover:bg-slate-50 dark:hover:bg-slate-700 text-slate-600 dark:text-slate-300 font-semibold rounded-full shadow-sm transition-colors flex items-center gap-2"
            >
              <RotateCcw className="w-4 h-4" /> Học lại từ đầu
            </button>
          )}
        </div>
      ) : (
        <>
          <div className={`w-full mt-2 relative max-w-xl mx-auto perspective-1200 ${isExpanded ? 'flex-1 flex flex-col justify-center' : ''}`}>
            <AnimatePresence mode="wait">
              <motion.div
                key={currentWord.id + "-" + learningMode}
                initial={{ opacity: 0, x: 20, scale: 0.98 }}
                animate={{ opacity: 1, x: 0, scale: 1 }}
                exit={{ opacity: 0, x: -20, scale: 0.98 }}
                transition={{ duration: 0.22, ease: "easeOut" }}
                className="w-full relative"
              >
                <motion.div
                  className="relative w-full min-h-[290px] md:min-h-[310px] cursor-pointer preserve-3d"
                  animate={{ rotateY: showAnswer ? 180 : 0 }}
                  transition={{ duration: 0.55, ease: [0.25, 1, 0.5, 1] }}
                  style={{ transformStyle: 'preserve-3d' }}
                  onClick={() => {
                    if (!showAnswer) {
                      revealAnswer();
                    } else {
                      setShowAnswer(false);
                    }
                  }}
                >
                  {/* FRONT FACE */}
                  <div
                    className="absolute inset-0 w-full h-full backface-hidden rounded-3xl p-6 md:p-8 flex flex-col items-center justify-between bg-white text-slate-800 border-2 border-slate-200/90 dark:bg-slate-900 dark:border-slate-800 dark:text-slate-100 shadow-xl hover:border-amber-400 dark:hover:border-amber-600 transition-colors overflow-hidden"
                    style={{ backfaceVisibility: 'hidden', WebkitBackfaceVisibility: 'hidden' }}
                  >
                    {/* Top Action Buttons (Front Face) */}
                    <div className="absolute top-4 right-4 z-10 flex items-center gap-1.5">
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          handleSuspendCard();
                        }}
                        className="p-2.5 rounded-full hover:bg-amber-50 dark:hover:bg-amber-950/40 transition-colors text-slate-400 hover:text-amber-600 dark:hover:text-amber-400 bg-white/90 dark:bg-slate-800/90 border border-slate-100 dark:border-slate-700/70 shadow-xs cursor-pointer"
                        title="Tạm hoãn thẻ này (Anki Suspend • @)"
                      >
                        <PauseCircle className="w-4 h-4" />
                      </button>
                      {learningMode === 'zh-vi' && (
                        <button 
                          type="button"
                          onClick={handleSpeak}
                          className="p-2.5 rounded-full hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors text-slate-500 hover:text-amber-500 bg-white/90 dark:bg-slate-800/90 border border-slate-100 dark:border-slate-700/70 shadow-xs cursor-pointer"
                          title="Phát âm"
                        >
                          <Volume2 className="w-4 h-4" />
                        </button>
                      )}
                    </div>

                    <div className="w-full flex-1 flex flex-col items-center justify-center py-2">
                      {learningMode === 'zh-vi' ? (
                        <div 
                          className="text-6xl md:text-7xl font-bold text-center tracking-wide text-green-600 dark:text-green-400" 
                          style={{ fontFamily: '"DFKAI-SB", "KaiTi", serif' }}
                        >
                          {currentWord.text}
                        </div>
                      ) : (
                        <div className="w-full flex-1 flex flex-col items-center justify-center gap-5 sm:gap-6 py-2">
                          <div className="w-full max-w-md text-center px-4">
                            <p className="text-2xl sm:text-3xl font-extrabold text-slate-900 dark:text-white leading-relaxed break-words">
                              {currentWord.translation}
                            </p>
                          </div>
                          <input 
                            type="text" 
                            value={hanziInput}
                            onChange={(e) => setHanziInput(e.target.value)}
                            onClick={(e) => e.stopPropagation()}
                            onKeyDown={(e) => {
                              if (e.key === 'Enter') {
                                e.preventDefault();
                                e.stopPropagation();
                                revealAnswer();
                              }
                            }}
                            placeholder="Nhập Hán tự..."
                            className="w-full max-w-[260px] text-center text-xl sm:text-2xl font-bold py-2.5 px-4 bg-slate-50 dark:bg-slate-800 border-2 border-slate-300 dark:border-slate-700 rounded-2xl focus:border-amber-500 focus:bg-white dark:focus:bg-slate-800 focus:ring-4 focus:ring-amber-500/15 outline-none transition-all shadow-2xs dark:text-slate-100 placeholder:text-slate-400 placeholder:text-base placeholder:font-normal"
                            style={{ fontFamily: '"DFKAI-SB", "KaiTi", "PingFang SC", "Microsoft YaHei", sans-serif' }}
                            autoFocus
                          />
                        </div>
                      )}
                    </div>

                    <div className="w-full flex flex-col items-center gap-2 pt-2">
                      <button 
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          revealAnswer();
                        }}
                        className="px-6 py-2.5 bg-amber-500 hover:bg-amber-600 active:scale-95 text-white font-semibold rounded-full shadow-md shadow-amber-500/20 transition-all flex items-center gap-2 cursor-pointer text-sm"
                      >
                        <RefreshCw className="w-4 h-4" /> Xem đáp án
                      </button>
                    </div>
                  </div>

                  {/* BACK FACE */}
                  <div
                    className="absolute inset-0 w-full h-full backface-hidden rounded-3xl px-6 py-7 md:px-10 md:py-8 flex flex-col items-center justify-between bg-gradient-to-b from-amber-50/40 via-white to-amber-50/20 dark:from-slate-900 dark:via-slate-900 dark:to-slate-900 text-slate-800 dark:text-slate-100 border border-amber-200/90 dark:border-amber-700/50 shadow-xl overflow-hidden"
                    style={{
                      backfaceVisibility: 'hidden',
                      WebkitBackfaceVisibility: 'hidden',
                      transform: 'rotateY(180deg)',
                    }}
                  >
                    {/* Result and actions use normal document flow so they never overlap the word. */}
                    {learningMode === 'vi-zh' && isCorrect !== null && (
                      <div
                        role="status"
                        className={`h-7 inline-flex items-center justify-center self-center -mt-3 mb-0.5 text-xs font-bold px-3 rounded-full whitespace-nowrap ${
                          isCorrect
                            ? 'bg-emerald-100 text-emerald-700 dark:bg-emerald-900/40 dark:text-emerald-400'
                            : 'bg-red-100 text-red-700 dark:bg-red-900/40 dark:text-red-400'
                        }`}
                      >
                        {isCorrect ? '✓ Chính xác' : '✗ Chưa đúng'}
                      </div>
                    )}

                    <div className="h-11 flex items-center justify-center -mt-1 gap-1.5 sm:gap-2 shrink-0">
                      {currentWord && /[\u4e00-\u9fa5]/.test(currentWord.text) && (
                        <button 
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            handleOpenRadicals(currentWord.text);
                          }}
                          className="inline-flex h-11 w-11 items-center justify-center rounded-full hover:bg-emerald-50 dark:hover:bg-emerald-950/40 text-emerald-500 hover:text-emerald-600 dark:text-emerald-400 transition-colors bg-white/95 dark:bg-slate-800/90 border border-slate-100 dark:border-slate-700/70 shadow-xs cursor-pointer"
                          title="Chia các bộ thủ (Chiết tự)"
                          aria-label="Chia bộ thủ"
                        >
                          <Layers className="w-4 h-4" />
                        </button>
                      )}
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          setShowYouglish(true);
                        }}
                        className="inline-flex h-11 w-11 items-center justify-center rounded-full hover:bg-red-50 dark:hover:bg-red-950/40 text-red-500 hover:text-red-600 dark:text-red-400 transition-colors bg-white/95 dark:bg-slate-800/90 border border-slate-100 dark:border-slate-700/70 shadow-xs cursor-pointer"
                        title="Xem video thực tế trên YouGlish"
                        aria-label="Xem video phát âm thực tế"
                      >
                        <Video className="w-4 h-4" />
                      </button>
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          setShowGoogleImages(true);
                        }}
                        className="inline-flex h-11 w-11 items-center justify-center rounded-full hover:bg-sky-50 dark:hover:bg-sky-950/40 text-sky-500 hover:text-sky-600 dark:text-sky-400 transition-colors bg-white/95 dark:bg-slate-800/90 border border-slate-100 dark:border-slate-700/70 shadow-xs cursor-pointer"
                        title="Xem hình ảnh minh họa"
                        aria-label="Xem hình ảnh minh họa"
                      >
                        <ImageIcon className="w-4 h-4" />
                      </button>
                      <button 
                        type="button"
                        onClick={handleSpeak}
                        className="inline-flex h-11 w-11 items-center justify-center rounded-full hover:bg-amber-50 dark:hover:bg-slate-800 transition-colors text-amber-600 dark:text-amber-400 bg-white/95 dark:bg-slate-800/90 border border-slate-100 dark:border-slate-700/70 shadow-xs cursor-pointer"
                        title="Phát âm"
                        aria-label="Nghe phát âm"
                      >
                        <Volume2 className="w-4 h-4" />
                      </button>
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          handleSuspendCard();
                        }}
                        className="inline-flex h-11 w-11 items-center justify-center rounded-full hover:bg-amber-50 dark:hover:bg-amber-950/40 text-amber-500 hover:text-amber-600 dark:text-amber-400 transition-colors bg-white/95 dark:bg-slate-800/90 border border-slate-100 dark:border-slate-700/70 shadow-xs cursor-pointer"
                        title="Tạm hoãn thẻ này (Anki Suspend • @)"
                        aria-label="Tạm hoãn thẻ"
                      >
                        <PauseCircle className="w-4 h-4" />
                      </button>
                    </div>

                    {/* Center Typography Stack (Hanzi -> Pinyin -> Hairline -> Meaning -> Metadata) */}
                    <div className="w-full flex-1 min-h-0 flex flex-col items-center justify-center py-1 text-center">
                      <div 
                        className="text-5xl md:text-6xl font-bold text-center tracking-wider text-green-600 dark:text-green-400 leading-none mb-3 select-text"
                        style={{ fontFamily: '"DFKAI-SB", "KaiTi", serif' }}
                      >
                        {currentWord.text}
                      </div>
                      
                      <div className="text-xl md:text-2xl font-semibold text-indigo-600 dark:text-indigo-400 tracking-wide mb-3">
                        {currentWord.pinyin}
                      </div>

                      {/* Clean Unboxed Meaning */}
                      <p className="text-xl sm:text-2xl md:text-[26px] font-bold text-slate-900 dark:text-slate-100 leading-snug max-w-md px-2 text-balance mb-3">
                        {currentWord.translation}
                      </p>

                      {/* Unboxed Metadata: Part of Speech · HSK Level */}
                      <div className="flex items-center justify-center gap-2 flex-wrap text-sm">
                        {currentWord.partOfSpeech && (
                          <span className="font-semibold text-amber-600 dark:text-amber-300">
                            {currentWord.partOfSpeech}
                          </span>
                        )}
                        {currentWord.partOfSpeech && (currentWord.hskLevel || getHskLevel(currentWord.text)) && (
                          <span className="text-slate-300 dark:text-slate-600 select-none">·</span>
                        )}
                        {(() => {
                          const hsk = currentWord.hskLevel || getHskLevel(currentWord.text);
                          if (!hsk) return null;
                          return (
                            <span className={`font-semibold ${getHskTextColor(hsk)}`}>
                              {hsk}
                            </span>
                          );
                        })()}
                      </div>
                    </div>
                  </div>
                </motion.div>
              </motion.div>
            </AnimatePresence>
          </div>

          <AnimatePresence>
            {showAnswer && (
              <motion.div 
                initial={{ opacity: 0, y: 12 }}
                animate={{ opacity: 1, y: 0 }}
                exit={{ opacity: 0, y: 8 }}
                transition={{ duration: 0.25 }}
                className="w-full max-w-xl mx-auto mt-3 md:mt-4 pb-4"
              >
                <div className="grid grid-cols-4 gap-2 sm:gap-3 max-w-md mx-auto">
                  <button 
                    type="button"
                    onClick={() => handleGrade(1)} 
                    className="py-2.5 px-2 bg-white dark:bg-slate-800 text-red-500 dark:text-red-400 rounded-2xl shadow-sm border border-red-200 dark:border-red-900/40 hover:bg-red-50 dark:hover:bg-red-950/30 transition-all font-semibold flex flex-col items-center justify-center active:scale-95 cursor-pointer"
                    title="Học lại (Phím 1)"
                  >
                    <span className="text-xs sm:text-sm">Học lại</span>
                  </button>
                  <button 
                    type="button"
                    onClick={() => handleGrade(2)} 
                    className="py-2.5 px-2 bg-white dark:bg-slate-800 text-amber-600 dark:text-amber-400 rounded-2xl shadow-sm border border-amber-200 dark:border-amber-900/40 hover:bg-amber-50 dark:hover:bg-amber-950/30 transition-all font-semibold flex flex-col items-center justify-center active:scale-95 cursor-pointer"
                    title="Khó (Phím 2)"
                  >
                    <span className="text-xs sm:text-sm">Khó</span>
                  </button>
                  <button 
                    type="button"
                    onClick={() => handleGrade(3)} 
                    className="py-2.5 px-2 bg-white dark:bg-slate-800 text-emerald-600 dark:text-emerald-400 rounded-2xl shadow-sm border border-emerald-200 dark:border-emerald-900/40 hover:bg-emerald-50 dark:hover:bg-emerald-950/30 transition-all font-semibold flex flex-col items-center justify-center active:scale-95 cursor-pointer"
                    title="Tốt (Phím 3 hoặc Space)"
                  >
                    <span className="text-xs sm:text-sm">Tốt</span>
                  </button>
                  <button 
                    type="button"
                    onClick={() => handleGrade(4)} 
                    className="py-2.5 px-2 bg-white dark:bg-slate-800 text-blue-600 dark:text-blue-400 rounded-2xl shadow-sm border border-blue-200 dark:border-blue-900/40 hover:bg-blue-50 dark:hover:bg-blue-950/30 transition-all font-semibold flex flex-col items-center justify-center active:scale-95 cursor-pointer"
                    title="Dễ (Phím 4)"
                  >
                    <span className="text-xs sm:text-sm">Dễ</span>
                  </button>
                </div>
              </motion.div>
            )}
          </AnimatePresence>
      </>
      )}

      {isInternalRadicalOpen && (
        <RadicalBreakdownModal
          isOpen={isInternalRadicalOpen}
          onClose={() => setIsInternalRadicalOpen(false)}
          initialWord={internalRadicalWord}
        />
      )}

      {currentWord && (
        <YouglishModal
          isOpen={showYouglish}
          onClose={() => setShowYouglish(false)}
          initialWord={currentWord.text}
          pinyin={currentWord.pinyin}
          translation={currentWord.translation}
        />
      )}

      {currentWord && (
        <GoogleImagesModal
          isOpen={showGoogleImages}
          onClose={() => setShowGoogleImages(false)}
          initialWord={currentWord.text}
          pinyin={currentWord.pinyin}
          translation={currentWord.translation}
          initialQuery={currentWord.text}
        />
      )}
    </div>
  );
}
