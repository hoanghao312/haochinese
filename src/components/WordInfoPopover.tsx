import React, { useState, useRef, useLayoutEffect, useCallback } from "react";
import { ChevronUp, X } from "lucide-react";
import { speakMandarin } from "../utils/speech";
import { getPartOfSpeechTextColor, getHskTextColor } from "../utils/wordTypeColors";

interface WordInfoPopoverProps {
  id: string;
  zIndexClass?: string;
  wordText: string;
  pinyinText?: string;
  translation?: string;
  partOfSpeech?: string;
  hsk?: string;
  x: number;
  top?: number;
  bottom?: number;
  onClose: () => void;
  onOpenTools?: () => void;
}

const WordInfoPopover = React.forwardRef<HTMLDivElement, WordInfoPopoverProps>(function WordInfoPopover(
  {
    id,
    zIndexClass = "z-[100]",
    wordText,
    pinyinText,
    translation,
    partOfSpeech,
    hsk,
    x,
    top,
    bottom,
    onClose,
    onOpenTools,
  },
  forwardedRef
) {
  const [isExpanded, setIsExpanded] = useState(false);
  const localRef = useRef<HTMLDivElement | null>(null);

  const setCombinedRef = useCallback(
    (node: HTMLDivElement | null) => {
      localRef.current = node;
      if (typeof forwardedRef === "function") {
        forwardedRef(node);
      } else if (forwardedRef) {
        forwardedRef.current = node;
      }
    },
    [forwardedRef]
  );

  // Re-clamp popover inside viewport whenever opened or toggled between compact & expanded
  useLayoutEffect(() => {
    const el = localRef.current;
    if (!el) return;
    el.style.left = `${x}px`;
    el.style.top = top !== undefined ? `${top}px` : '';
    el.style.bottom = bottom !== undefined ? `${bottom}px` : '';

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
      if (top !== undefined) {
        el.style.top = `${Math.max(56, vh - bottomSafe - rect.height)}px`;
      }
    }
    if (rect.top < 54) {
      if (bottom !== undefined) {
        el.style.bottom = 'auto';
        el.style.top = '56px';
      }
    }
  }, [wordText, x, top, bottom, isExpanded]);

  return (
    <div
      ref={setCombinedRef}
      id={id}
      className={`fixed ${zIndexClass} bg-white/98 dark:bg-slate-900/98 backdrop-blur-xl border border-slate-200/85 dark:border-slate-800/90 rounded-2xl shadow-[0_10px_30px_-5px_rgba(15,23,42,0.12),0_4px_12px_-2px_rgba(15,23,42,0.06)] px-4 pt-3 pb-2.5 flex flex-col items-center min-w-[205px] max-w-[280px] word-popover-enter`}
      style={{
        top: top !== undefined ? `${top}px` : undefined,
        bottom: bottom !== undefined ? `${bottom}px` : undefined,
        left: `${x}px`,
      }}
      onPointerDown={(e) => e.stopPropagation()}
      onTouchStart={(e) => e.stopPropagation()}
      onMouseDown={(e) => e.stopPropagation()}
      onMouseUp={(e) => e.stopPropagation()}
      onClick={(e) => e.stopPropagation()}
      onContextMenu={(e) => {
        e.preventDefault();
        e.stopPropagation();
      }}
    >
      {/* Top row: balanced left spacer, centered Pinyin (+ optional Hanzi), non-overlapping right controls */}
      <div className="relative flex items-start justify-between gap-2 w-full">
        <span className="w-12 shrink-0" aria-hidden="true" />

        <div
          onClick={(e) => {
            e.stopPropagation();
            speakMandarin(wordText);
          }}
          className="flex-1 min-w-0 flex flex-col items-center justify-center cursor-pointer group hover:opacity-85 transition-opacity duration-150 active:scale-95 min-h-[22px]"
          title="Nhấp để nghe phát âm"
        >
          <span className="text-[14px] font-mono font-medium text-blue-600 dark:text-blue-400 tracking-wide leading-tight text-center">
            {pinyinText || wordText}
          </span>
        </div>

        <div className="w-12 shrink-0 flex items-center justify-end gap-0.5 relative z-20 -mt-1 -mr-1.5">
          <button
            type="button"
            onPointerDown={(e) => e.stopPropagation()}
            onMouseDown={(e) => e.stopPropagation()}
            onClick={(e) => {
              e.stopPropagation();
              if (onOpenTools) {
                onOpenTools();
              } else {
                setIsExpanded((prev) => !prev);
              }
            }}
            className="w-6 h-6 flex items-center justify-center rounded-full text-slate-400 hover:text-indigo-600 dark:hover:text-indigo-400 hover:bg-indigo-50/80 dark:hover:bg-slate-800/80 transition-colors cursor-pointer"
            title={onOpenTools ? "Mở các tính năng của từ" : isExpanded ? "Thu gọn" : "Xem thêm loại từ & HSK"}
            aria-label={onOpenTools ? "Mở các tính năng của từ" : isExpanded ? "Thu gọn" : "Xem thêm loại từ và HSK"}
            aria-expanded={onOpenTools ? undefined : isExpanded}
          >
            <ChevronUp
              className={`w-3.5 h-3.5 pointer-events-none transition-transform duration-150 ${isExpanded ? "rotate-180" : ""}`}
            />
          </button>
          <button
            type="button"
            onPointerDown={(e) => e.stopPropagation()}
            onMouseDown={(e) => e.stopPropagation()}
            onClick={(e) => {
              e.stopPropagation();
              onClose();
            }}
            className="w-6 h-6 flex items-center justify-center rounded-full text-slate-400 hover:text-slate-600 dark:hover:text-slate-200 hover:bg-slate-100/80 dark:hover:bg-slate-800/80 transition-colors cursor-pointer"
            title="Đóng"
            aria-label="Đóng"
          >
            <X className="w-3.5 h-3.5 pointer-events-none" />
          </button>
        </div>
      </div>

      {/* 2. Nghĩa tiếng Việt (always visible) */}
      <div
        className={`w-full text-center px-1 ${
          isExpanded
            ? "py-2 my-2 border-y border-slate-100 dark:border-slate-800/80"
            : "pt-1.5 mt-1.5 border-t border-slate-100 dark:border-slate-800/80"
        }`}
      >
        <p className="text-[15px] font-semibold text-slate-900 dark:text-white leading-snug break-words">
          {translation || "(Chưa có nghĩa)"}
        </p>
      </div>

      {/* 3. Loại từ & Cấp độ HSK (shown only when expanded) */}
      {isExpanded && (partOfSpeech || hsk) && (
        <div className="flex items-center justify-center gap-2 flex-wrap w-full pt-0.5">
          {partOfSpeech && (
            <span className={`text-[13.5px] font-semibold ${getPartOfSpeechTextColor(partOfSpeech)}`}>
              {partOfSpeech}
            </span>
          )}
          {partOfSpeech && hsk && (
            <span className="text-[12px] text-slate-300 dark:text-slate-600 select-none">•</span>
          )}
          {hsk && (
            <span className={`text-[13.5px] font-semibold ${getHskTextColor(hsk)}`}>
              {hsk}
            </span>
          )}
        </div>
      )}
    </div>
  );
});

export default WordInfoPopover;
