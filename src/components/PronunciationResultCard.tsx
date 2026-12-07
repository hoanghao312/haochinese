import React, { useState, useEffect } from 'react';
import { pinyin } from 'pinyin-pro';
import { Loader2, Pause, Play, Sparkles } from 'lucide-react';
import { speakMandarin } from '../utils/speech';
import {
  PronunciationErrorAnalysis,
  WordPronunciationScore,
} from '../utils/pronunciationRecorder';

interface PronunciationResultCardProps {
  text: string;
  score: number;
  feedback?: string | null;
  scoreExplanation?: string | null;
  scoringSource?: string | null;
  wordScores?: WordPronunciationScore[];
  mispronounced?: string[];
  errorReasons?: Record<string, string>;
  recordedAudioUrl?: string | null;
  isPlayingRecord?: boolean;
  onTogglePlayRecord?: (e?: React.MouseEvent) => void;
  isAnalyzingErrors?: boolean;
  onAnalyzeErrors?: (e?: React.MouseEvent) => void;
  errorAnalysisResult?: PronunciationErrorAnalysis | null;
  compact?: boolean;
}

export const PronunciationResultCard: React.FC<PronunciationResultCardProps> = ({
  text,
  score,
  feedback,
  scoreExplanation,
  scoringSource,
  wordScores,
  mispronounced = [],
  errorReasons = {},
  recordedAudioUrl,
  isPlayingRecord = false,
  onTogglePlayRecord,
  isAnalyzingErrors = false,
  onAnalyzeErrors,
  errorAnalysisResult,
  compact = false,
}) => {
  const [selectedCharIndex, setSelectedCharIndex] = useState<number | null>(null);

  // Build uniform per-character score cells even if older responses lack wordScores
  const chars = Array.from(text || '');
  const hanziOnly = chars.filter((c) => /[\u4e00-\u9fa5]/.test(c)).join('');
  let hanziPinyins: string[] = [];
  if (hanziOnly) {
    try {
      hanziPinyins = pinyin(hanziOnly, { type: 'array' });
    } catch {
      hanziPinyins = [];
    }
  }

  let hanziCursor = 0;
  const cells = chars.map((char, rawIdx) => {
    const isHanzi = /[\u4e00-\u9fa5]/.test(char);
    const isPunctuation = /[.,!?;:\s\n\r\t，。！？、：；（）《》“”‘’]/.test(char);
    if (!isHanzi) {
      return {
        rawIdx,
        hanziIdx: -1,
        char,
        pinyin: '',
        isHanzi: false,
        isPunctuation,
        score: null as number | null,
        status: 'good' as const,
        reason: '',
      };
    }

    const hIdx = hanziCursor++;
    const ws = wordScores?.[hIdx];
    const py = ws?.pinyin || hanziPinyins[hIdx] || '';
    const isLegacyMis = mispronounced.some((m) => m.includes(char) || char.includes(m));
    const charScore =
      typeof ws?.score === 'number'
        ? Math.round(ws.score)
        : isLegacyMis
          ? Math.max(35, Math.min(68, Math.round(score) - 15))
          : Math.round(score);
    const status: 'good' | 'fair' | 'poor' =
      ws?.status || (charScore >= 85 ? 'good' : charScore >= 65 ? 'fair' : 'poor');
    const reason =
      ws?.reason ||
      errorReasons[char] ||
      (status === 'good'
        ? 'Phát âm rõ ràng'
        : status === 'fair'
          ? 'Thanh điệu hoặc âm tiết hơi nhẹ'
          : 'Phát âm chưa chuẩn hoặc bị lướt');

    return {
      rawIdx,
      hanziIdx: hIdx,
      char,
      pinyin: py,
      isHanzi: true,
      isPunctuation: false,
      score: charScore,
      status,
      reason,
    };
  });

  const hanziCells = cells.filter((c) => c.isHanzi);
  const weakCells = hanziCells.filter((c) => (c.score ?? 100) < 85);

  // Auto-select the weakest character so its cause is immediately visible
  useEffect(() => {
    if (weakCells.length > 0) {
      const lowest = [...weakCells].sort((a, b) => (a.score ?? 100) - (b.score ?? 100))[0];
      setSelectedCharIndex(lowest.rawIdx);
    } else {
      setSelectedCharIndex(null);
    }
  }, [text, score, wordScores?.length]);

  const activeInspectCell =
    selectedCharIndex !== null ? cells.find((c) => c.rawIdx === selectedCharIndex) : null;

  const displayExplanation =
    (scoreExplanation || '').trim() ||
    (weakCells.length > 0
      ? `Tổng ${Math.round(score)}/100: Cần cải thiện ở ${weakCells
          .slice(0, 3)
          .map((c) => `「${c.char}」 (${c.score}đ)`)
          .join(', ')}.`
      : feedback || '');

  return (
    <div
      className={`bg-white dark:bg-slate-900 rounded-xl border border-slate-100 dark:border-slate-800 w-full shadow-sm overflow-hidden ${
        compact ? 'max-w-full' : 'max-w-[330px]'
      }`}
      onMouseDown={(e) => e.stopPropagation()}
      onMouseUp={(e) => e.stopPropagation()}
    >
      <div className="p-2.5 sm:p-3 border-b border-slate-100 dark:border-slate-800 bg-slate-50/80 dark:bg-slate-800/60 flex flex-col items-center justify-center gap-1.5">
        <div className="flex items-center justify-center gap-2 flex-wrap w-full">
          <div
            className={`px-3 py-1 rounded-full text-sm sm:text-base font-bold ${
              score >= 85
                ? 'bg-emerald-100 text-emerald-700 dark:bg-emerald-950/60 dark:text-emerald-300'
                : score >= 65
                  ? 'bg-amber-100 text-amber-700 dark:bg-amber-950/60 dark:text-amber-300'
                  : 'bg-red-100 text-red-700 dark:bg-red-950/60 dark:text-red-300'
            }`}
          >
            {Math.round(score)}
            <span className="text-xs font-semibold opacity-60">/100</span>
          </div>

          {onAnalyzeErrors && (
            <button
              type="button"
              onClick={onAnalyzeErrors}
              disabled={isAnalyzingErrors}
              className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full text-xs font-bold bg-indigo-50 dark:bg-indigo-950/50 text-indigo-700 dark:text-indigo-300 hover:bg-indigo-100 dark:hover:bg-indigo-900/60 border border-indigo-200 dark:border-indigo-800/60 transition cursor-pointer disabled:opacity-60"
              title="Trợ lý AI phân tích lỗi phát âm và gợi ý luyện tập"
            >
              {isAnalyzingErrors ? (
                <Loader2 className="w-3.5 h-3.5 animate-spin" />
              ) : (
                <Sparkles className="w-3.5 h-3.5" />
              )}
              <span>{isAnalyzingErrors ? 'Đang phân tích...' : 'Phân tích lỗi'}</span>
            </button>
          )}

          {recordedAudioUrl && onTogglePlayRecord && (
            <button
              type="button"
              onClick={onTogglePlayRecord}
              className="p-1.5 sm:p-2 rounded-full bg-blue-50 dark:bg-blue-950/50 text-blue-600 dark:text-blue-400 hover:bg-blue-100 dark:hover:bg-blue-900/60 transition-colors border border-blue-100 dark:border-blue-800/60 cursor-pointer"
              title="Nghe lại bản ghi âm"
            >
              {isPlayingRecord ? (
                <Pause className="w-3.5 h-3.5" />
              ) : (
                <Play className="w-3.5 h-3.5" />
              )}
            </button>
          )}
        </div>

        {scoringSource === 'acoustic-fallback' && (
          <span className="text-[10px] font-semibold px-2 py-0.5 rounded-full bg-slate-200/70 dark:bg-slate-700 text-slate-600 dark:text-slate-300">
            Chấm theo âm lượng &amp; nhịp âm thanh cục bộ
          </span>
        )}

        {displayExplanation && (
          <p className="text-[12px] text-slate-700 dark:text-slate-200 text-center font-medium leading-snug px-1">
            {displayExplanation}
          </p>
        )}
      </div>

      <div className="p-2.5 sm:p-3 bg-white dark:bg-slate-900 space-y-2.5">
        {hanziCells.length > 0 && (
          <div className="flex flex-wrap justify-center gap-1.5">
            {cells.map((cell) => {
              if (!cell.isHanzi) {
                if (cell.char.trim() === '') return null;
                return (
                  <span
                    key={cell.rawIdx}
                    className="text-base text-slate-300 dark:text-slate-600 self-center"
                  >
                    {cell.char}
                  </span>
                );
              }
              const isSelected = selectedCharIndex === cell.rawIdx;
              const charColorClass =
                cell.status === 'good'
                  ? 'text-emerald-600 dark:text-emerald-400'
                  : cell.status === 'fair'
                    ? 'text-amber-600 dark:text-amber-400 font-bold'
                    : 'text-rose-600 dark:text-rose-400 font-bold';
              const scoreBadgeClass =
                cell.status === 'good'
                  ? 'bg-emerald-50 text-emerald-700 border-emerald-200 dark:bg-emerald-950/50 dark:text-emerald-300 dark:border-emerald-800/60'
                  : cell.status === 'fair'
                    ? 'bg-amber-50 text-amber-700 border-amber-200 dark:bg-amber-950/50 dark:text-amber-300 dark:border-amber-800/60'
                    : 'bg-rose-50 text-rose-700 border-rose-200 dark:bg-rose-950/50 dark:text-rose-300 dark:border-rose-800/60';

              return (
                <button
                  key={cell.rawIdx}
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    setSelectedCharIndex(cell.rawIdx);
                    speakMandarin(cell.char, 0.85);
                  }}
                  title={`${cell.char} (${cell.pinyin}): ${cell.score}đ — ${cell.reason}. Bấm để nghe phát âm`}
                  className={`flex flex-col items-center px-1.5 py-1 rounded-lg border transition-all cursor-pointer ${
                    isSelected
                      ? 'border-indigo-400 bg-indigo-50/60 dark:bg-indigo-950/40 ring-1 ring-indigo-300'
                      : 'border-transparent hover:border-slate-200 dark:hover:border-slate-700 hover:bg-slate-50 dark:hover:bg-slate-800/50'
                  }`}
                >
                  {cell.pinyin && (
                    <span className="text-[11px] text-blue-600 dark:text-blue-400 font-medium leading-none mb-0.5 select-none">
                      {cell.pinyin}
                    </span>
                  )}
                  <span className={`text-base sm:text-lg leading-tight ${charColorClass}`}>
                    {cell.char}
                  </span>
                  <span
                    className={`mt-0.5 px-1.5 py-0.2 rounded-full text-[10px] font-bold border tabular-nums ${scoreBadgeClass}`}
                  >
                    {cell.score}đ
                  </span>
                </button>
              );
            })}
          </div>
        )}

        {activeInspectCell && activeInspectCell.isHanzi && (
          <div
            className={`px-2.5 py-1.5 rounded-lg border text-[11px] text-left leading-snug flex items-center justify-between gap-2 ${
              activeInspectCell.status === 'good'
                ? 'bg-emerald-50/70 border-emerald-200 text-emerald-800 dark:bg-emerald-950/30 dark:border-emerald-800/60 dark:text-emerald-200'
                : activeInspectCell.status === 'fair'
                  ? 'bg-amber-50/80 border-amber-200 text-amber-900 dark:bg-amber-950/30 dark:border-amber-800/60 dark:text-amber-200'
                  : 'bg-rose-50/80 border-rose-200 text-rose-900 dark:bg-rose-950/30 dark:border-rose-800/60 dark:text-rose-200'
            }`}
          >
            <div>
              <strong>
                {activeInspectCell.char} ({activeInspectCell.pinyin}) · {activeInspectCell.score}/100đ:
              </strong>{' '}
              {activeInspectCell.reason}
            </div>
          </div>
        )}

        {errorAnalysisResult && (
          <div className="pt-2 border-t border-slate-100 dark:border-slate-800 text-left space-y-2 max-h-52 overflow-y-auto">
            <div className="text-[11.5px] text-indigo-700 dark:text-indigo-300 font-semibold leading-snug">
              💡 {errorAnalysisResult.summary}
            </div>
            {errorAnalysisResult.errors.map((err, idx) => (
              <div
                key={idx}
                className="p-2 rounded-lg bg-red-50/70 dark:bg-red-950/30 border border-red-100 dark:border-red-900/50 text-[11px] space-y-1"
              >
                <div className="font-bold text-red-700 dark:text-red-400 flex items-center justify-between">
                  <span>
                    {err.char} ({err.pinyin}) — {err.errorType}
                  </span>
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      speakMandarin(err.char, 0.8);
                    }}
                    className="text-blue-600 dark:text-blue-400 hover:underline font-semibold cursor-pointer"
                  >
                    🔊 Nghe
                  </button>
                </div>
                <div className="text-slate-700 dark:text-slate-300">• Lỗi: {err.issue}</div>
                <div className="text-emerald-800 dark:text-emerald-300 font-medium">
                  🎯 Gợi ý: {err.practiceTip}
                </div>
              </div>
            ))}
            {errorAnalysisResult.generalTips?.length > 0 && (
              <div className="p-2 rounded-lg bg-emerald-50/70 dark:bg-emerald-950/30 border border-emerald-100 dark:border-emerald-900/50 text-[11px] space-y-1">
                <div className="font-bold text-emerald-700 dark:text-emerald-300">
                  ✨ Mẹo luyện chung:
                </div>
                {errorAnalysisResult.generalTips.map((tip, idx) => (
                  <div key={idx} className="text-slate-700 dark:text-slate-300">
                    • {tip}
                  </div>
                ))}
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
};
