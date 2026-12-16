import React, { useState, useEffect } from 'react';
import { BookOpen, X, Users, User, Folder as FolderIcon, Loader2 } from 'lucide-react';
import { motion, AnimatePresence } from 'motion/react';
import { Folder, SavedWord } from '../types';
import {
  StoryFormat,
  StoryFilterType,
  StoryGenerationOptions,
  getFolderPath,
  getDescendantFolderIds,
} from '../utils/storyGenerator';

interface StoryGeneratorModalProps {
  isOpen: boolean;
  onClose: () => void;
  savedWords: SavedWord[];
  folders: Folder[];
  initialFilterType?: StoryFilterType;
  initialFolderId?: string;
  targetSaveFolderId?: string;
  targetSaveFolderName?: string | null;
  allowTopicMode?: boolean;
  isGenerating?: boolean;
  streamProgressChars?: number;
  errorMessage?: string | null;
  submitLabel?: string;
  onSubmit: (options: StoryGenerationOptions) => void;
}

export default function StoryGeneratorModal({
  isOpen,
  onClose,
  savedWords,
  folders,
  initialFilterType = 'vocab',
  initialFolderId = '',
  targetSaveFolderId = '',
  targetSaveFolderName = null,
  allowTopicMode = false,
  isGenerating = false,
  streamProgressChars = 0,
  errorMessage = null,
  submitLabel = 'Gửi',
  onSubmit,
}: StoryGeneratorModalProps) {
  const [storyFormat, setStoryFormat] = useState<StoryFormat>('dialogue');
  const [storyFilterType, setStoryFilterType] = useState<StoryFilterType>(initialFilterType);
  const [storyUnknownStart, setStoryUnknownStart] = useState<string>('1');
  const [storyUnknownEnd, setStoryUnknownEnd] = useState<string>('20');
  const [storyLength, setStoryLength] = useState(200);
  const [storyCount, setStoryCount] = useState(1);
  const [storyFolderId, setStoryFolderId] = useState<string>(initialFolderId);
  const [saveFolderId, setSaveFolderId] = useState<string>(targetSaveFolderId);
  const [storyTopic, setStoryTopic] = useState<string>('');

  useEffect(() => {
    if (!isOpen) return;
    setStoryFilterType(initialFilterType);
    setSaveFolderId(
      folders.some((folder) => folder.id === targetSaveFolderId)
        ? targetSaveFolderId
        : ''
    );
    if (initialFolderId) {
      setStoryFolderId(initialFolderId);
    } else if (folders.length > 0 && !storyFolderId) {
      setStoryFolderId(folders[0].id);
    }
  }, [isOpen, initialFilterType, initialFolderId, targetSaveFolderId, folders]);

  useEffect(() => {
    if (!isOpen) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !isGenerating) {
        onClose();
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [isOpen, isGenerating, onClose]);

  const unknownCount = savedWords.filter((w) => !w.isKnown).length;
  const upperBound = Math.max(1, unknownCount);
  const selectedSaveFolder = folders.find((folder) => folder.id === saveFolderId);
  const selectedSaveFolderName = selectedSaveFolder
    ? getFolderPath(folders, selectedSaveFolder.id)
    : targetSaveFolderName;

  const normalizeRangeValue = (raw: string, fallback: number): number => {
    const parsed = parseInt(raw, 10);
    const val = Number.isNaN(parsed) ? fallback : parsed;
    return Math.max(1, Math.min(val, upperBound));
  };

  const handleRangeChange = (setter: React.Dispatch<React.SetStateAction<string>>, value: string) => {
    if (value === '') {
      setter('');
      return;
    }
    const digitsOnly = value.replace(/\D/g, '');
    if (digitsOnly === '') {
      setter('');
      return;
    }
    const parsed = parseInt(digitsOnly, 10);
    if (!Number.isNaN(parsed)) {
      setter(String(Math.min(parsed, upperBound)));
    }
  };

  return (
    <AnimatePresence>
      {isOpen && (
        <div
          key="story-generator-modal-backdrop"
          className="fixed inset-0 z-[110] flex items-center justify-center bg-black/40 backdrop-blur-sm p-4"
        >
          <motion.div
            initial={{ scale: 0.95, opacity: 0 }}
            animate={{ scale: 1, opacity: 1 }}
            exit={{ scale: 0.95, opacity: 0 }}
            className="bg-white dark:bg-slate-800 rounded-2xl shadow-xl border border-slate-200 dark:border-slate-700 w-full max-w-md overflow-hidden flex flex-col max-h-[92dvh]"
          >
            <div className="flex items-center justify-between p-4 border-b border-slate-100 dark:border-slate-700 shrink-0">
              <h3 className="text-lg font-bold text-slate-800 dark:text-slate-100 flex items-center gap-2">
                <BookOpen className="w-5 h-5 text-amber-500" /> Tạo câu chuyện
              </h3>
              <button
                type="button"
                onClick={onClose}
                className="p-1 text-slate-400 hover:text-slate-600 dark:hover:text-slate-200 rounded-full hover:bg-slate-100 dark:hover:bg-slate-700 transition-colors cursor-pointer"
                title={isGenerating ? 'Hủy tạo câu chuyện' : 'Đóng'}
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            <div className="p-5 flex flex-col gap-4 overflow-y-auto flex-1 min-h-0">
              {targetSaveFolderName && (
                <div className="flex flex-col gap-1.5 px-3.5 py-3 rounded-xl bg-amber-50 dark:bg-amber-900/25 border border-amber-200 dark:border-amber-800/70">
                  <label
                    htmlFor="story-save-folder"
                    className="flex items-center gap-2 text-xs sm:text-sm font-medium text-amber-800 dark:text-amber-200"
                  >
                    <FolderIcon className="w-4 h-4 text-amber-600 dark:text-amber-400 shrink-0" />
                    Tự động lưu vào thư mục
                  </label>
                  <select
                    id="story-save-folder"
                    disabled={isGenerating}
                    value={saveFolderId}
                    onChange={(event) => setSaveFolderId(event.target.value)}
                    className="w-full bg-white dark:bg-slate-900 border border-amber-200 dark:border-amber-800 text-slate-700 dark:text-slate-200 rounded-xl px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-amber-500 disabled:opacity-60"
                  >
                    {[...folders]
                      .sort((a, b) =>
                        getFolderPath(folders, a.id).localeCompare(getFolderPath(folders, b.id))
                      )
                      .map((folder) => (
                        <option key={folder.id} value={folder.id}>
                          {getFolderPath(folders, folder.id)}
                        </option>
                      ))}
                  </select>
                </div>
              )}

              {/* Lựa chọn hình thức: Hội thoại (Nam & Nữ) hoặc Đoạn văn (1 người) */}
              <div className="flex flex-col gap-2">
                <label className="text-sm font-medium text-slate-700 dark:text-slate-300">
                  Hình thức câu chuyện
                </label>
                <div className="grid grid-cols-2 gap-2">
                  <button
                    type="button"
                    disabled={isGenerating}
                    onClick={() => setStoryFormat('dialogue')}
                    className={`py-2 px-3 text-xs sm:text-sm font-semibold rounded-xl border flex items-center justify-center gap-1.5 transition-all cursor-pointer disabled:opacity-60 ${
                      storyFormat === 'dialogue'
                        ? 'bg-amber-100 dark:bg-amber-900/40 border-amber-400 text-amber-700 dark:text-amber-300 shadow-xs'
                        : 'bg-white dark:bg-slate-900 border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-400 hover:bg-slate-50 dark:hover:bg-slate-800'
                    }`}
                  >
                    <Users className="w-4 h-4 text-amber-600 dark:text-amber-400" />
                    <span>Hội thoại (Nam & Nữ)</span>
                  </button>
                  <button
                    type="button"
                    disabled={isGenerating}
                    onClick={() => setStoryFormat('passage')}
                    className={`py-2 px-3 text-xs sm:text-sm font-semibold rounded-xl border flex items-center justify-center gap-1.5 transition-all cursor-pointer disabled:opacity-60 ${
                      storyFormat === 'passage'
                        ? 'bg-amber-100 dark:bg-amber-900/40 border-amber-400 text-amber-700 dark:text-amber-300 shadow-xs'
                        : 'bg-white dark:bg-slate-900 border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-400 hover:bg-slate-50 dark:hover:bg-slate-800'
                    }`}
                  >
                    <User className="w-4 h-4 text-amber-600 dark:text-amber-400" />
                    <span>Đoạn văn (1 người)</span>
                  </button>
                </div>
              </div>

              <div className="flex flex-col gap-2">
                <label className="text-sm font-medium text-slate-700 dark:text-slate-300">
                  Số lượng {storyFormat === 'dialogue' ? 'đoạn hội thoại' : 'câu chuyện'}
                </label>
                <div className="flex gap-2">
                  {[1, 2, 3, 4, 5].map((count) => (
                    <button
                      key={count}
                      type="button"
                      disabled={isGenerating}
                      onClick={() => setStoryCount(count)}
                      className={`flex-1 py-2 text-sm font-bold rounded-xl border transition-all cursor-pointer disabled:opacity-60 ${
                        storyCount === count
                          ? 'bg-amber-100 dark:bg-amber-900/40 border-amber-300 text-amber-700 dark:text-amber-400 shadow-sm'
                          : 'bg-white dark:bg-slate-900 border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-400 hover:bg-slate-50'
                      }`}
                    >
                      {count}
                    </button>
                  ))}
                </div>
              </div>

              <div className="flex flex-col gap-2">
                <label className="text-sm font-medium text-slate-700 dark:text-slate-300">
                  Độ dài mỗi {storyFormat === 'dialogue' ? 'đoạn hội thoại' : 'câu chuyện'} (chữ)
                </label>
                <div className="flex gap-2">
                  {[100, 200, 300].map((len) => (
                    <button
                      key={len}
                      type="button"
                      disabled={isGenerating}
                      onClick={() => setStoryLength(len)}
                      className={`flex-1 py-2 text-sm font-bold rounded-xl border transition-all cursor-pointer disabled:opacity-60 ${
                        storyLength === len
                          ? 'bg-amber-100 dark:bg-amber-900/40 border-amber-300 text-amber-700 dark:text-amber-400 shadow-sm'
                          : 'bg-white dark:bg-slate-900 border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-400 hover:bg-slate-50'
                      }`}
                    >
                      {len}
                    </button>
                  ))}
                </div>
              </div>

              <div className="flex bg-slate-100 dark:bg-slate-900 p-1 rounded-xl gap-1">
                <button
                  type="button"
                  disabled={isGenerating}
                  onClick={() => setStoryFilterType('vocab')}
                  className={`flex-1 py-1.5 text-xs sm:text-sm font-medium rounded-lg transition-all cursor-pointer disabled:opacity-60 ${
                    storyFilterType === 'vocab'
                      ? 'bg-white dark:bg-slate-700 text-amber-600 shadow-sm'
                      : 'text-slate-500 hover:text-slate-700'
                  }`}
                >
                  Theo từ vựng
                </button>
                <button
                  type="button"
                  disabled={isGenerating}
                  onClick={() => {
                    setStoryFilterType('folder');
                    if (folders && folders.length > 0 && !storyFolderId) {
                      setStoryFolderId(folders[0].id);
                    }
                  }}
                  className={`flex-1 py-1.5 text-xs sm:text-sm font-medium rounded-lg transition-all cursor-pointer disabled:opacity-60 ${
                    storyFilterType === 'folder'
                      ? 'bg-white dark:bg-slate-700 text-amber-600 shadow-sm'
                      : 'text-slate-500 hover:text-slate-700'
                  }`}
                >
                  Theo thư mục
                </button>
                {allowTopicMode && (
                  <button
                    type="button"
                    disabled={isGenerating}
                    onClick={() => setStoryFilterType('topic')}
                    className={`flex-1 py-1.5 text-xs sm:text-sm font-medium rounded-lg transition-all cursor-pointer disabled:opacity-60 ${
                      storyFilterType === 'topic'
                        ? 'bg-white dark:bg-slate-700 text-amber-600 shadow-sm'
                        : 'text-slate-500 hover:text-slate-700'
                    }`}
                  >
                    Theo chủ đề
                  </button>
                )}
              </div>

              {storyFilterType === 'vocab' ? (
                <div className="flex flex-col gap-4">
                  <div className="flex flex-col gap-2">
                    <div className="flex items-center gap-2">
                      <span className="text-sm text-slate-500">Từ số</span>
                      <input
                        type="number"
                        inputMode="numeric"
                        disabled={isGenerating}
                        min={1}
                        max={upperBound}
                        value={storyUnknownStart}
                        onChange={(e) => handleRangeChange(setStoryUnknownStart, e.target.value)}
                        onBlur={() => setStoryUnknownStart((prev) => String(normalizeRangeValue(prev, 1)))}
                        className="flex-1 bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded-xl px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-amber-500 disabled:opacity-60"
                      />
                      <span className="text-sm text-slate-500">đến</span>
                      <input
                        type="number"
                        inputMode="numeric"
                        disabled={isGenerating}
                        min={1}
                        max={upperBound}
                        value={storyUnknownEnd}
                        onChange={(e) => handleRangeChange(setStoryUnknownEnd, e.target.value)}
                        onBlur={() => setStoryUnknownEnd((prev) => String(normalizeRangeValue(prev, Math.min(20, upperBound))))}
                        className="flex-1 bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded-xl px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-amber-500 disabled:opacity-60"
                      />
                    </div>
                  </div>
                </div>
              ) : storyFilterType === 'folder' ? (
                <div className="flex flex-col gap-2">
                  <label className="text-sm font-medium text-slate-700 dark:text-slate-300">
                    Chọn thư mục từ vựng
                  </label>
                  <div className="relative">
                    <select
                      disabled={isGenerating}
                      value={storyFolderId}
                      onChange={(e) => setStoryFolderId(e.target.value)}
                      className="w-full appearance-none bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-300 rounded-xl px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-amber-500 pr-8 disabled:opacity-60"
                    >
                      {folders && folders.length > 0 ? (
                        [...folders]
                          .sort((a, b) =>
                            getFolderPath(folders, a.id).localeCompare(getFolderPath(folders, b.id))
                          )
                          .map((f) => {
                            const validFolderIds = [f.id, ...getDescendantFolderIds(folders, f.id)];
                            const wordCount = savedWords.filter(
                              (w) => w.folderId && validFolderIds.includes(w.folderId)
                            ).length;
                            return (
                              <option key={f.id} value={f.id}>
                                {getFolderPath(folders, f.id)} ({wordCount} từ)
                              </option>
                            );
                          })
                      ) : (
                        <option value="">Không có thư mục nào</option>
                      )}
                    </select>
                    <div className="absolute inset-y-0 right-3 flex items-center pointer-events-none">
                      <svg
                        className="w-4 h-4 text-slate-400"
                        fill="none"
                        stroke="currentColor"
                        viewBox="0 0 24 24"
                      >
                        <path
                          strokeLinecap="round"
                          strokeLinejoin="round"
                          strokeWidth="2"
                          d="M19 9l-7 7-7-7"
                        />
                      </svg>
                    </div>
                  </div>
                </div>
              ) : (
                <div className="flex flex-col gap-2">
                  <label className="text-sm font-medium text-slate-700 dark:text-slate-300">
                    Chủ đề hoặc từ khóa câu chuyện
                  </label>
                  <input
                    type="text"
                    disabled={isGenerating}
                    value={storyTopic}
                    onChange={(e) => setStoryTopic(e.target.value)}
                    placeholder={
                      selectedSaveFolderName
                        ? `Mặc định theo thư mục "${selectedSaveFolderName}"...`
                        : 'VD: Giao tiếp công việc, đi mua sắm, du lịch...'
                    }
                    className="w-full bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded-xl px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-amber-500 disabled:opacity-60"
                  />
                  <p className="text-xs text-slate-400">
                    Để trống sẽ tự tạo câu chuyện tự nhiên dựa trên tên thư mục hiện tại.
                  </p>
                </div>
              )}
            </div>

            {(errorMessage || isGenerating) && (
              <div className="px-5 pt-2 pb-1 flex flex-col gap-2 shrink-0 border-t border-slate-100 dark:border-slate-700/60 bg-white dark:bg-slate-800">
                {errorMessage && (
                  <div className="px-3.5 py-2.5 rounded-xl bg-rose-50 dark:bg-rose-900/30 border border-rose-200 dark:border-rose-800 text-xs sm:text-sm text-rose-700 dark:text-rose-300 font-medium">
                    {errorMessage}
                  </div>
                )}

                {isGenerating && (
                  <div className="flex items-center gap-2.5 px-3.5 py-2.5 rounded-xl bg-amber-50/70 dark:bg-amber-900/25 border border-amber-200 dark:border-amber-800 text-xs sm:text-sm text-amber-800 dark:text-amber-200 font-medium">
                    <Loader2 className="w-4 h-4 animate-spin text-amber-500 shrink-0" />
                    <span>
                      Đang tạo câu chuyện & tự động lưu vào thư mục
                      {streamProgressChars > 0 ? ` (${streamProgressChars} ký tự)...` : '...'}
                    </span>
                  </div>
                )}
              </div>
            )}

            <div className="p-4 border-t border-slate-100 dark:border-slate-700 flex justify-end gap-2 bg-slate-50 dark:bg-slate-800/50 shrink-0">
              <button
                type="button"
                onClick={onClose}
                className="px-4 py-2 rounded-xl text-sm font-medium text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-700 transition-colors cursor-pointer"
              >
                Hủy
              </button>
              <button
                type="button"
                disabled={isGenerating}
                onClick={() =>
                  onSubmit({
                    format: storyFormat,
                    count: storyCount,
                    length: storyLength,
                    filterType: storyFilterType,
                    unknownStart: normalizeRangeValue(storyUnknownStart, 1),
                    unknownEnd: normalizeRangeValue(storyUnknownEnd, Math.min(20, upperBound)),
                    folderId: storyFolderId,
                    saveFolderId,
                    topic: storyTopic,
                  })
                }
                className="px-4 py-2 rounded-xl text-sm font-medium bg-amber-500 hover:bg-amber-600 disabled:opacity-60 text-white transition-colors cursor-pointer flex items-center gap-2"
              >
                {isGenerating && <Loader2 className="w-4 h-4 animate-spin" />}
                <span>{isGenerating ? 'Đang tạo...' : submitLabel}</span>
              </button>
            </div>
          </motion.div>
        </div>
      )}
    </AnimatePresence>
  );
}
