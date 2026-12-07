import React from "react";
import { SyncConflictDetail, SyncConflictReport } from "../types";
import { Upload, Download, GitMerge, X, Laptop, Cloud, BookOpen, Folder as FolderIcon, Layers, RefreshCw } from "lucide-react";

export type ConflictResolutionChoice = "keep_local" | "keep_cloud" | "smart_merge";

export interface SyncResolutionProgress {
  percent: number;
  elapsedLabel: string;
  etaLabel?: string | null;
  detailLabel?: string;
}

interface AnkiSyncConflictModalProps {
  conflict: SyncConflictReport | null;
  isResolving?: boolean;
  syncProgress?: SyncResolutionProgress | null;
  onResolve: (choice: ConflictResolutionChoice) => void;
  onDismiss: () => void;
}

function SummaryCard({
  title,
  icon,
  tone,
  summary,
}: {
  title: string;
  icon: React.ReactNode;
  tone: "blue" | "emerald";
  summary: SyncConflictReport["localSummary"];
}) {
  const isBlue = tone === "blue";
  return (
    <div
      className={`rounded-xl border px-3 py-2 sm:py-2.5 space-y-1.5 ${
        isBlue
          ? "border-blue-200/80 dark:border-blue-900/50 bg-blue-50/50 dark:bg-blue-950/20"
          : "border-emerald-200/80 dark:border-emerald-900/50 bg-emerald-50/50 dark:bg-emerald-950/20"
      }`}
    >
      <div
        className={`flex items-center gap-1.5 font-bold text-xs sm:text-sm ${
          isBlue ? "text-blue-700 dark:text-blue-400" : "text-emerald-700 dark:text-emerald-400"
        }`}
      >
        {icon}
        <span className="truncate">{title}</span>
      </div>
      <div className="grid grid-cols-1 min-[360px]:grid-cols-2 gap-x-3 gap-y-1 text-[11px] sm:text-xs text-slate-700 dark:text-slate-300">
        <div className="flex items-center justify-between gap-2 whitespace-nowrap">
          <span className="flex items-center gap-1 text-slate-500 dark:text-slate-400">
            <Layers className="w-3 h-3 shrink-0" />
            <span>Từ vựng</span>
          </span>
          <span className="font-bold text-slate-900 dark:text-slate-100 tabular-nums">
            {summary.wordsCount} từ
          </span>
        </div>
        <div className="flex items-center justify-between gap-2 whitespace-nowrap">
          <span className="text-slate-500 dark:text-slate-400">Đã học/ôn</span>
          <span
            className={`font-semibold tabular-nums ${
              isBlue ? "text-blue-700 dark:text-blue-400" : "text-emerald-700 dark:text-emerald-400"
            }`}
          >
            {summary.reviewedCount} từ
          </span>
        </div>
        <div className="flex items-center justify-between gap-2 whitespace-nowrap">
          <span className="flex items-center gap-1 text-slate-500 dark:text-slate-400">
            <FolderIcon className="w-3 h-3 shrink-0" />
            <span>Thư mục</span>
          </span>
          <span className="font-bold text-slate-900 dark:text-slate-100 tabular-nums">
            {summary.foldersCount}
          </span>
        </div>
        <div className="flex items-center justify-between gap-2 whitespace-nowrap">
          <span className="flex items-center gap-1 text-slate-500 dark:text-slate-400">
            <BookOpen className="w-3 h-3 shrink-0" />
            <span>Bài học</span>
          </span>
          <span className="font-bold text-slate-900 dark:text-slate-100 tabular-nums">
            {summary.lessonsCount} bài
          </span>
        </div>
      </div>
    </div>
  );
}

function ConflictDiffSection({
  title,
  count,
  unitLabel,
  emptyLabel,
  icon,
  items,
  itemHeading,
}: {
  title: string;
  count: number;
  unitLabel: string;
  emptyLabel: string;
  icon: React.ReactNode;
  items: SyncConflictDetail[];
  itemHeading: string;
}) {
  return (
    <div className="rounded-xl bg-white dark:bg-slate-900/70 border border-slate-200/80 dark:border-slate-700/70 overflow-hidden">
      <div className="flex items-center justify-between gap-2 px-2.5 sm:px-3 py-2 bg-slate-100/80 dark:bg-slate-800/80 border-b border-slate-200/70 dark:border-slate-700/70">
        <div className="flex items-center gap-1.5 text-[11px] sm:text-xs font-bold text-slate-800 dark:text-slate-100 min-w-0">
          {icon}
          <span className="truncate">{title}</span>
        </div>
        <span className="text-[11px] font-semibold px-2 py-0.5 rounded-full bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-300 tabular-nums whitespace-nowrap shrink-0">
          {count} {unitLabel}
        </span>
      </div>

      {items.length === 0 ? (
        <div className="px-3 py-2.5 text-xs text-slate-400 dark:text-slate-500">
          {emptyLabel}
        </div>
      ) : (
        <div className="max-h-48 sm:max-h-44 overflow-y-auto divide-y divide-slate-100 dark:divide-slate-800">
          {/* Desktop 3-column table header */}
          <div className="hidden sm:grid sticky top-0 z-10 grid-cols-12 gap-2 px-3 py-1.5 bg-slate-50/95 dark:bg-slate-900/95 backdrop-blur-sm border-b border-slate-200/70 dark:border-slate-800 text-[10px] font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400">
            <div className="col-span-4">{itemHeading}</div>
            <div className="col-span-4 text-blue-700 dark:text-blue-400">Trên máy này</div>
            <div className="col-span-4 text-emerald-700 dark:text-emerald-400">Trên Cloud</div>
          </div>

          {items.map((item, idx) => {
            const diffs = item.diffs && item.diffs.length > 0 ? item.diffs : null;
            return (
              <div
                key={`${item.entityType}-${item.key}-${idx}`}
                className="px-2.5 sm:px-3 py-2 sm:py-1.5 text-[11px] hover:bg-slate-50/60 dark:hover:bg-slate-800/30 transition-colors"
              >
                {diffs ? (
                  <>
                    {/* Mobile stacked readable layout */}
                    <div className="sm:hidden space-y-1.5">
                      <div className="font-bold text-xs text-slate-900 dark:text-slate-100 break-words leading-snug">
                        {item.label}
                      </div>
                      {diffs.map((d, dIdx) => (
                        <div
                          key={`m-${d.field}-${dIdx}`}
                          className={`space-y-1 ${dIdx > 0 ? "pt-1.5 border-t border-dashed border-slate-100 dark:border-slate-800" : ""}`}
                        >
                          <div className="text-[10px] font-semibold uppercase tracking-wide text-slate-400 dark:text-slate-500">
                            {d.field}
                          </div>
                          <div className="flex flex-col gap-1">
                            <div className="flex items-start gap-1.5">
                              <span className="shrink-0 font-semibold text-blue-700 dark:text-blue-400 w-[52px] pt-0.5">
                                Máy này:
                              </span>
                              <span className="px-1.5 py-0.5 rounded bg-blue-50 dark:bg-blue-950/40 text-blue-700 dark:text-blue-300 font-medium break-words leading-snug">
                                {d.localValue}
                              </span>
                            </div>
                            <div className="flex items-start gap-1.5">
                              <span className="shrink-0 font-semibold text-emerald-700 dark:text-emerald-400 w-[52px] pt-0.5">
                                Cloud:
                              </span>
                              <span className="px-1.5 py-0.5 rounded bg-emerald-50 dark:bg-emerald-950/40 text-emerald-700 dark:text-emerald-300 font-medium break-words leading-snug">
                                {d.cloudValue}
                              </span>
                            </div>
                          </div>
                        </div>
                      ))}
                    </div>

                    {/* Desktop 3-column table layout */}
                    <div className="hidden sm:block">
                      {diffs.map((d, dIdx) => (
                        <div
                          key={`d-${d.field}-${dIdx}`}
                          className={`grid grid-cols-12 gap-2 items-start ${dIdx > 0 ? "mt-1 pt-1 border-t border-dashed border-slate-100 dark:border-slate-800/80" : ""}`}
                        >
                          <div className="col-span-4 min-w-0">
                            {dIdx === 0 ? (
                              <div className="font-bold text-slate-800 dark:text-slate-100 break-words leading-snug">
                                {item.label}
                              </div>
                            ) : null}
                            <div className="text-[10px] text-slate-400 dark:text-slate-500 font-medium">
                              {d.field}
                            </div>
                          </div>
                          <div className="col-span-4 min-w-0">
                            <span className="inline-block px-1.5 py-0.5 rounded bg-blue-50 dark:bg-blue-950/40 text-blue-700 dark:text-blue-300 font-medium break-words leading-snug">
                              {d.localValue}
                            </span>
                          </div>
                          <div className="col-span-4 min-w-0">
                            <span className="inline-block px-1.5 py-0.5 rounded bg-emerald-50 dark:bg-emerald-950/40 text-emerald-700 dark:text-emerald-300 font-medium break-words leading-snug">
                              {d.cloudValue}
                            </span>
                          </div>
                        </div>
                      ))}
                    </div>
                  </>
                ) : (
                  <div className="flex flex-col sm:grid sm:grid-cols-12 gap-1 sm:gap-2 sm:items-center">
                    <div className="sm:col-span-4 font-bold text-slate-800 dark:text-slate-100 break-words">
                      {item.label}
                    </div>
                    <div className="sm:col-span-8 text-slate-500 dark:text-slate-400">
                      {item.reason}
                    </div>
                  </div>
                )}
              </div>
            );
          })}

          {count > items.length && (
            <div className="px-3 py-1.5 text-[11px] text-slate-400 dark:text-slate-500 bg-slate-50/70 dark:bg-slate-800/40">
              Đang hiển thị {items.length} / {count} {unitLabel}.
            </div>
          )}
        </div>
      )}
    </div>
  );
}

export default function AnkiSyncConflictModal({
  conflict,
  isResolving = false,
  syncProgress = null,
  onResolve,
  onDismiss,
}: AnkiSyncConflictModalProps) {
  if (!conflict) return null;

  const wordItems = conflict.divergentItems.filter((item) => item.entityType === "word");
  const lessonItems = conflict.divergentItems.filter((item) => item.entityType === "lesson");
  const wordDiffTotal = conflict.totalWordDiffs ?? wordItems.length;
  const lessonDiffTotal = conflict.totalLessonDiffs ?? lessonItems.length;

  return (
    <div
      className="fixed inset-0 z-[120] bg-slate-900/60 backdrop-blur-sm flex items-center justify-center p-2 sm:p-4"
      role="dialog"
      aria-modal="true"
      aria-label="Xác nhận đồng bộ dữ liệu"
    >
      <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl shadow-2xl w-full max-w-4xl max-h-[94dvh] flex flex-col overflow-hidden animate-in fade-in zoom-in-95 duration-200">
        {/* Sticky Top Bar */}
        <div className="shrink-0 flex items-center justify-between px-3.5 sm:px-4 py-2.5 border-b border-slate-100 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-800/40">
          <div className="text-xs sm:text-sm font-bold text-slate-800 dark:text-slate-100">
            Xác nhận đồng bộ dữ liệu
          </div>
          <button
            type="button"
            onClick={onDismiss}
            disabled={isResolving}
            className="p-1 text-slate-400 hover:text-slate-600 dark:hover:text-slate-200 hover:bg-slate-200/70 dark:hover:bg-slate-700 rounded-full transition-colors cursor-pointer disabled:opacity-50"
            title="Để sau (tạm dừng đồng bộ tự động)"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Scrollable Comparison Body */}
        <div className="flex-1 min-h-0 overflow-y-auto p-2.5 sm:p-4 space-y-2.5">
          {/* Side-by-side Compact Comparison Cards */}
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 sm:gap-2.5">
            <SummaryCard
              title="Trên máy này"
              icon={<Laptop className="w-3.5 h-3.5 shrink-0" />}
              tone="blue"
              summary={conflict.localSummary}
            />
            <SummaryCard
              title="Trên Cloud (Thiết bị khác)"
              icon={<Cloud className="w-3.5 h-3.5 shrink-0" />}
              tone="emerald"
              summary={conflict.cloudSummary}
            />
          </div>

          {/* Separated Vocabulary & Lesson Diff Sections */}
          {(conflict.reasons.length > 0 || wordItems.length > 0 || lessonItems.length > 0) && (
            <div className="rounded-xl bg-slate-50 dark:bg-slate-800/60 border border-slate-200/80 dark:border-slate-700/70 px-2.5 sm:px-3 py-2 sm:py-2.5 space-y-2">
              <div className="flex flex-wrap items-center justify-between gap-1.5">
                <div className="text-[10.5px] sm:text-[11px] font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400">
                  Chi tiết điểm khác biệt phát hiện được
                </div>
                {conflict.reasons.length > 0 && (
                  <div className="flex flex-wrap gap-1.5">
                    {conflict.reasons.map((r, idx) => (
                      <span
                        key={`reason-${idx}`}
                        className="text-[11px] px-2 py-0.5 rounded-full bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-300 font-medium"
                      >
                        {r}
                      </span>
                    ))}
                  </div>
                )}
              </div>

              <div className="space-y-2">
                <ConflictDiffSection
                  title="Khác biệt Từ vựng"
                  count={wordDiffTotal}
                  unitLabel="từ khác"
                  emptyLabel="Không có từ vựng nào khác biệt giữa 2 bản."
                  icon={<Layers className="w-3.5 h-3.5 text-indigo-600 dark:text-indigo-400 shrink-0" />}
                  items={wordItems}
                  itemHeading="Từ vựng / Mục khác"
                />
                <ConflictDiffSection
                  title="Khác biệt Bài học"
                  count={lessonDiffTotal}
                  unitLabel="bài khác"
                  emptyLabel="Không có bài học nào khác biệt giữa 2 bản."
                  icon={<BookOpen className="w-3.5 h-3.5 text-amber-600 dark:text-amber-400 shrink-0" />}
                  items={lessonItems}
                  itemHeading="Bài học / Mục khác"
                />
              </div>
            </div>
          )}
        </div>

        {/* Pinned Bottom Resolution Footer (always visible on mobile without scrolling) */}
        <div className="shrink-0 border-t border-slate-100 dark:border-slate-800 bg-white dark:bg-slate-900 px-2.5 sm:px-4 py-2 sm:py-3 space-y-2">
          {isResolving && syncProgress && (
            <div className="rounded-xl border border-indigo-200 dark:border-indigo-800 bg-indigo-50/80 dark:bg-indigo-950/40 px-3 py-2 space-y-1">
              <div className="flex items-center justify-between gap-2 text-xs font-bold text-indigo-700 dark:text-indigo-300">
                <span className="flex items-center gap-2">
                  <RefreshCw className="w-3.5 h-3.5 animate-spin shrink-0" />
                  Đang đồng bộ dữ liệu...
                </span>
                <span className="tabular-nums">{syncProgress.percent}%</span>
              </div>
              <div className="w-full h-1.5 rounded-full bg-indigo-100 dark:bg-indigo-900/60 overflow-hidden">
                <div
                  className="h-full bg-indigo-600 dark:bg-indigo-400 rounded-full transition-all duration-200"
                  style={{ width: `${syncProgress.percent}%` }}
                />
              </div>
              <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-indigo-700/80 dark:text-indigo-300/80 font-medium">
                <span>
                  Thời gian: <strong className="tabular-nums">{syncProgress.elapsedLabel}</strong>
                  {syncProgress.etaLabel ? ` • Còn ~${syncProgress.etaLabel}` : ""}
                </span>
                {syncProgress.detailLabel && <span className="tabular-nums">{syncProgress.detailLabel}</span>}
              </div>
            </div>
          )}

          <div className="grid grid-cols-1 sm:grid-cols-3 gap-1.5 sm:gap-2">
            <button
              type="button"
              disabled={isResolving}
              onClick={() => onResolve("keep_local")}
              className="w-full flex items-center sm:items-start gap-2 sm:gap-2.5 px-3 py-2 sm:py-2.5 rounded-xl bg-blue-600 hover:bg-blue-700 text-white font-semibold transition-all shadow-sm cursor-pointer disabled:opacity-60 text-left"
            >
              <Upload className="w-4 h-4 shrink-0 sm:mt-0.5" />
              <div className="min-w-0">
                <div className="text-xs font-bold leading-snug">Giữ bản trên máy này</div>
                <div className="text-[11px] text-blue-100 font-normal leading-tight mt-0.5">
                  Tải lên &amp; thay thế bản Cloud
                </div>
              </div>
            </button>

            <button
              type="button"
              disabled={isResolving}
              onClick={() => onResolve("keep_cloud")}
              className="w-full flex items-center sm:items-start gap-2 sm:gap-2.5 px-3 py-2 sm:py-2.5 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white font-semibold transition-all shadow-sm cursor-pointer disabled:opacity-60 text-left"
            >
              <Download className="w-4 h-4 shrink-0 sm:mt-0.5" />
              <div className="min-w-0">
                <div className="text-xs font-bold leading-snug">Giữ bản trên Cloud</div>
                <div className="text-[11px] text-emerald-100 font-normal leading-tight mt-0.5">
                  Tải về máy (có tự lưu dự phòng)
                </div>
              </div>
            </button>

            <button
              type="button"
              disabled={isResolving}
              onClick={() => onResolve("smart_merge")}
              className="w-full flex items-center sm:items-start gap-2 sm:gap-2.5 px-3 py-2 sm:py-2.5 rounded-xl bg-slate-100 hover:bg-slate-200 dark:bg-slate-800 dark:hover:bg-slate-700 text-slate-800 dark:text-slate-100 border border-slate-200 dark:border-slate-700 font-semibold transition-all cursor-pointer disabled:opacity-60 text-left"
            >
              <GitMerge className="w-4 h-4 text-indigo-600 dark:text-indigo-400 shrink-0 sm:mt-0.5" />
              <div className="min-w-0">
                <div className="text-xs font-bold leading-snug">Gộp tự động 2 bên</div>
                <div className="text-[11px] text-slate-500 dark:text-slate-400 font-normal leading-tight mt-0.5">
                  Giữ tiến độ &amp; bài học mới hơn
                </div>
              </div>
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
