import React, { useState, useEffect, useRef } from 'react';
import { SavedLesson, SavedWord, Folder as FolderType } from '../types';
import { Folder as FolderIcon, FileText, ChevronRight, Clock, Trash2, X, Edit2, Check, CheckCircle2, FolderPlus, Plus, ChevronDown, ChevronUp, MoreVertical, Headphones, Sparkles } from 'lucide-react';
import { motion, AnimatePresence } from 'motion/react';
import ConfirmModal from './ConfirmModal';
import StoryGeneratorModal from './StoryGeneratorModal';
import {
  StoryFilterType,
  StoryGenerationOptions,
  buildStoryGenerationContext,
  buildStoryPrompt,
  generateStoriesStream,
  getDescendantFolderIds,
  getFolderPath,
  parseGeneratedLessons,
} from '../utils/storyGenerator';

interface SavedLessonsListProps {
  lessons: SavedLesson[];
  folders: FolderType[];
  savedWords?: SavedWord[];
  activeFolderId: string | null;
  setActiveFolderId: (id: string | null) => void;
  onOpenLesson: (lesson: SavedLesson) => void;
  onOpenListening?: (lesson: SavedLesson) => void;
  onOpenVirtualTutor?: () => void;
  onCreateLessons?: (newLessons: Array<{ title: string; text: string; folderId: string | null }>) => SavedLesson[];
  onDeleteLesson: (lessonId: string) => void;
  onDeleteFolder: (folderId: string) => void;
  onCreateFolder: (name: string, parentId?: string | null) => void;
  onUpdateFolder: (id: string, newName: string) => void;
  onMoveFolder: (draggedId: string, targetId: string | null) => void;
  onEditLessonTitle: (lessonId: string, newTitle: string) => void;
}

export default function SavedLessonsList({ 
  lessons, 
  folders, 
  savedWords = [],
  activeFolderId, 
  setActiveFolderId, 
  onOpenLesson, 
  onOpenListening,
  onOpenVirtualTutor,
  onCreateLessons,
  onDeleteLesson, 
  onDeleteFolder, 
  onCreateFolder, 
  onUpdateFolder, 
  onMoveFolder, 
  onEditLessonTitle 
}: SavedLessonsListProps) {
  const [confirmAction, setConfirmAction] = useState<{title: string, message: string, onConfirm: () => void} | null>(null);
  const [editingLessonId, setEditingLessonId] = useState<string | null>(null);
  const [editTitle, setEditTitle] = useState("");

  const [showFolderModal, setShowFolderModal] = useState(false);
  const [newFolderName, setNewFolderName] = useState("");
  const [editingFolderId, setEditingFolderId] = useState<string | null>(null);
  const [editingFolderName, setEditingFolderName] = useState("");
  const [folderToDelete, setFolderToDelete] = useState<string | null>(null);
  const [addingSubfolderTo, setAddingSubfolderTo] = useState<string | null>(null);
  const [subfolderName, setSubfolderName] = useState("");
  const [expandedFolders, setExpandedFolders] = useState<Set<string>>(new Set());
  const [draggedFolderId, setDraggedFolderId] = useState<string | null>(null);
  const [dragOverFolderId, setDragOverFolderId] = useState<string | null>(null);
  const [folderContextMenu, setFolderContextMenu] = useState<{
    folderId: string | 'all' | 'uncategorized';
    folderName: string;
    x: number;
    y: number;
  } | null>(null);

  const [storyModalTarget, setStoryModalTarget] = useState<{
    folderId: string;
    folderName: string;
    initialFilterType: StoryFilterType;
    initialFolderId: string;
  } | null>(null);
  const [isGeneratingStory, setIsGeneratingStory] = useState(false);
  const [storyProgressChars, setStoryProgressChars] = useState(0);
  const [storyError, setStoryError] = useState<string | null>(null);
  const [toastMessage, setToastMessage] = useState<string | null>(null);
  const [completedStoryNotice, setCompletedStoryNotice] = useState<{
    folderName: string;
    lessons: SavedLesson[];
  } | null>(null);
  const [editingNoticeLessonId, setEditingNoticeLessonId] = useState<string | null>(null);
  const [editingNoticeTitle, setEditingNoticeTitle] = useState("");
  const storyAbortRef = useRef<AbortController | null>(null);

  const handleCloseCompletedNotice = () => {
    setEditingNoticeLessonId(null);
    setEditingNoticeTitle("");
    setCompletedStoryNotice(null);
  };

  const handleSaveNoticeLessonTitle = (lessonId: string) => {
    const trimmed = editingNoticeTitle.trim();
    if (!trimmed) return;
    onEditLessonTitle(lessonId, trimmed);
    setCompletedStoryNotice((prev) =>
      prev
        ? {
            ...prev,
            lessons: prev.lessons.map((item) =>
              item.id === lessonId ? { ...item, title: trimmed } : item
            ),
          }
        : null
    );
    setEditingNoticeLessonId(null);
    setEditingNoticeTitle("");
  };

  useEffect(() => {
    return () => {
      storyAbortRef.current?.abort();
      storyAbortRef.current = null;
    };
  }, []);

  const showToast = (msg: string) => {
    setToastMessage(msg);
    setTimeout(() => setToastMessage(null), 4000);
  };

  const openStoryModalForFolder = (folderId: string) => {
    const folder = folders.find((f) => f.id === folderId);
    const folderName = getFolderPath(folders, folderId) || folder?.name || 'Thư mục';
    const validIds = [folderId, ...getDescendantFolderIds(folders, folderId)];
    const folderHasWords = savedWords.some((w) => w.folderId && validIds.includes(w.folderId));
    const hasUnknownWords = savedWords.some((w) => !w.isKnown);
    const fallbackWordFolder = folders.find((f) => {
      const fValidIds = [f.id, ...getDescendantFolderIds(folders, f.id)];
      return savedWords.some((w) => w.folderId && fValidIds.includes(w.folderId));
    });

    setStoryError(null);
    setStoryProgressChars(0);
    setStoryModalTarget({
      folderId,
      folderName,
      initialFilterType: folderHasWords ? 'folder' : hasUnknownWords ? 'vocab' : 'topic',
      initialFolderId: folderHasWords ? folderId : fallbackWordFolder?.id || folderId,
    });
  };

  const handleCloseStoryModal = () => {
    if (storyAbortRef.current) {
      storyAbortRef.current.abort();
      storyAbortRef.current = null;
    }
    setIsGeneratingStory(false);
    setStoryProgressChars(0);
    setStoryError(null);
    setStoryModalTarget(null);
  };

  const handleSubmitStoryGeneration = async (options: StoryGenerationOptions) => {
    if (!storyModalTarget || isGeneratingStory) return;
    const targetFolder = folders.find((folder) => folder.id === options.saveFolderId);
    const targetFolderId = targetFolder?.id || storyModalTarget.folderId;
    const targetFolderName =
      getFolderPath(folders, targetFolderId) ||
      targetFolder?.name ||
      storyModalTarget.folderName;

    const { prompt, error, useFreeChat } = buildStoryPrompt({
      savedWords,
      folders,
      options,
      structuredLessonOutput: true,
      targetFolderName,
    });

    if (error || !prompt) {
      setStoryError(error || 'Không thể tạo yêu cầu câu chuyện.');
      return;
    }

    storyAbortRef.current?.abort();
    const controller = new AbortController();
    storyAbortRef.current = controller;

    setStoryError(null);
    setStoryProgressChars(0);
    setIsGeneratingStory(true);

    try {
      const compactContext = buildStoryGenerationContext(savedWords, options, folders);
      const rawText = await generateStoriesStream({
        prompt,
        documentContext: compactContext,
        endpoint: useFreeChat || !compactContext ? '/api/chat' : '/api/notebook-chat',
        signal: controller.signal,
        onProgress: (partial) => setStoryProgressChars(partial.length),
      });

      if (controller.signal.aborted) return;

      const parsedLessons = parseGeneratedLessons(rawText, options.count, targetFolderName);
      if (parsedLessons.length === 0) {
        setStoryError('AI không trả về câu chuyện tiếng Trung hợp lệ. Vui lòng thử lại.');
        return;
      }

      const lessonsToSave = parsedLessons.map((item) => ({
        title: item.title,
        text: item.text,
        folderId: targetFolderId,
      }));

      let createdLessons: SavedLesson[] = [];
      if (onCreateLessons) {
        const res = onCreateLessons(lessonsToSave);
        if (Array.isArray(res)) {
          createdLessons = res;
        }
      }

      if (createdLessons.length === 0) {
        const now = Date.now();
        createdLessons = lessonsToSave.map((item, idx) => ({
          id: `lesson-${now}-${idx}-${Math.random().toString(36).slice(2, 6)}`,
          title: item.title,
          text: item.text,
          folderId: item.folderId,
          savedAt: now + idx,
        }));
        if (!onCreateLessons) {
          try {
            const existing = JSON.parse(localStorage.getItem('saved_chinese_lessons') || '[]');
            localStorage.setItem('saved_chinese_lessons', JSON.stringify([...createdLessons, ...existing]));
          } catch {}
        }
      }

      storyAbortRef.current = null;
      setIsGeneratingStory(false);
      setStoryProgressChars(0);
      setStoryModalTarget(null);
      setActiveFolderId(targetFolderId);
      setCompletedStoryNotice({
        folderName: targetFolderName,
        lessons: createdLessons,
      });
      showToast(
        lessonsToSave.length > 1
          ? `Tạo hoàn thành ${lessonsToSave.length} câu chuyện trong thư mục "${targetFolderName}"!`
          : `Tạo hoàn thành câu chuyện trong thư mục "${targetFolderName}"!`
      );
    } catch (err: any) {
      if (err?.name === 'AbortError' || controller.signal.aborted) return;
      setStoryError(err?.message || 'Đã xảy ra lỗi khi tạo câu chuyện. Vui lòng thử lại.');
    } finally {
      if (storyAbortRef.current === controller) {
        storyAbortRef.current = null;
        setIsGeneratingStory(false);
      }
    }
  };

  const displayedLessons = (activeFolderId === 'all'
    ? lessons
    : activeFolderId === null || activeFolderId === 'uncategorized'
      ? lessons.filter(l => !l.folderId)
      : lessons.filter(l => l.folderId === activeFolderId)
  ).sort((a, b) => a.title.localeCompare(b.title, undefined, { numeric: true, sensitivity: 'base' }));

  useEffect(() => {
    const handleClickOutside = () => setFolderContextMenu(null);
    document.addEventListener('click', handleClickOutside);
    return () => document.removeEventListener('click', handleClickOutside);
  }, []);

  return (
    <div className="w-full max-w-[1400px] mx-auto h-[calc(100vh-100px)] min-h-[600px] flex flex-col md:flex-row gap-6 relative">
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

      {/* Delete Folder Modal */}
      <ConfirmModal
        isOpen={!!folderToDelete}
        title="Xóa thư mục"
        message="Bạn có chắc chắn muốn xóa thư mục này? Các bài đọc bên trong cũng sẽ bị xóa."
        onConfirm={() => {
          if (folderToDelete) {
            onDeleteFolder(folderToDelete);
            setFolderToDelete(null);
          }
        }}
        onCancel={() => setFolderToDelete(null)}
      />

      {/* Main Content */}
      <div className="flex-1 flex flex-col w-full min-w-0 min-h-0 gap-3">
        <div className="flex flex-col flex-1 min-h-0 bg-white dark:bg-slate-900 rounded-xl border border-slate-200 dark:border-slate-700/50 overflow-hidden">
          <div className="p-4 border-b border-slate-100 dark:border-slate-800 flex justify-between items-center bg-slate-50 dark:bg-slate-800/50 flex-wrap gap-2">
            <h2 className="text-xl font-bold text-slate-800 dark:text-slate-100 flex items-center gap-2">
              {activeFolderId !== null && (
                <button 
                  onClick={() => setActiveFolderId(folders.find(f => f.id === activeFolderId)?.parentId || null)}
                  className="p-1.5 hover:bg-slate-200 dark:hover:bg-slate-700 rounded-lg text-slate-500 transition-colors mr-1 shrink-0 cursor-pointer"
                  title="Quay lại"
                >
                  <ChevronRight className="w-5 h-5 rotate-180" />
                </button>
              )}
              {activeFolderId === null ? (
                'Thư viện bài học'
              ) : (
                <div className="flex items-center gap-2 min-w-0">
                  <FolderIcon className="w-6 h-6 text-blue-500 fill-blue-500/20 shrink-0" />
                  <span className="truncate">{folders.find(f => f.id === activeFolderId)?.name || 'Thư mục'}</span>
                </div>
              )}
            </h2>
            <div className="flex items-center gap-2 flex-wrap">
              {activeFolderId !== null && activeFolderId !== 'all' && activeFolderId !== 'uncategorized' && (
                <button
                  type="button"
                  onClick={() => openStoryModalForFolder(activeFolderId)}
                  className="px-3 py-1.5 text-xs font-medium bg-amber-50 text-amber-700 hover:bg-amber-100 dark:bg-amber-900/30 dark:text-amber-300 dark:hover:bg-amber-900/50 border border-amber-200 dark:border-amber-800 rounded-full transition-colors shrink-0 flex items-center cursor-pointer shadow-2xs"
                  title="Tạo câu chuyện và tự động lưu vào thư mục này"
                >
                  <span className="font-semibold mr-1">✨</span> Tạo câu chuyện
                </button>
              )}
              {onOpenVirtualTutor && (
                <button
                  type="button"
                  onClick={onOpenVirtualTutor}
                  className="flex items-center gap-1.5 py-1.5 px-3 bg-gradient-to-r from-indigo-500 via-purple-500 to-pink-500 hover:from-indigo-600 hover:to-pink-600 text-white rounded-lg transition-all shadow-xs shrink-0 cursor-pointer text-sm font-semibold hover:shadow-md"
                  title="Học phát âm cùng nhân vật ảo AI (Virtual Pronunciation Tutor)"
                >
                  <Sparkles className="w-4 h-4 text-amber-300 animate-pulse" />
                  <span>Học cùng nhân vật AI</span>
                </button>
              )}
              <button
                onClick={() => {
                  setAddingSubfolderTo(activeFolderId);
                  setNewFolderName("");
                  setShowFolderModal(true);
                }}
                className="flex items-center gap-1.5 py-1.5 px-3 bg-blue-500 hover:bg-blue-600 text-white rounded-lg transition-all shadow-sm shrink-0 cursor-pointer"
              >
                <FolderPlus className="w-4 h-4" />
                <span className="text-sm font-semibold hidden sm:inline">Tạo thư mục</span>
              </button>
            </div>
          </div>
          
          <div className="p-4 overflow-y-auto custom-scrollbar flex-1">
            {(() => {
              const displayedFolders = activeFolderId === null 
                ? folders.filter(f => !f.parentId)
                : folders.filter(f => f.parentId === activeFolderId);
                
              return (
                <div className="flex flex-col h-full">
                  {displayedFolders.length > 0 && (
                    <div className="mb-6">
                      <div className="flex flex-col gap-3">
                        {displayedFolders.map(f => (
                          <button
                            key={f.id}
                            type="button"
                            onClick={() => setActiveFolderId(f.id)}
                            onContextMenu={(e) => {
                              e.preventDefault();
                              setFolderContextMenu({ folderId: f.id, folderName: f.name, x: e.clientX, y: e.clientY });
                            }}
                            className="group flex items-center gap-3.5 p-4 bg-gradient-to-r from-white via-blue-50/30 to-indigo-50/50 dark:from-slate-800 dark:via-slate-800 dark:to-indigo-950/25 border border-slate-200/90 dark:border-slate-700 rounded-2xl hover:-translate-y-0.5 hover:border-blue-300 dark:hover:border-blue-600 hover:shadow-md hover:shadow-blue-100/60 dark:hover:shadow-none transition-all text-left cursor-pointer overflow-hidden relative"
                          >
                            <div className="absolute inset-y-0 left-0 w-1 bg-gradient-to-b from-blue-400 to-indigo-500 opacity-70 group-hover:opacity-100 transition-opacity" />
                            <div className="p-2.5 bg-blue-100/80 dark:bg-blue-500/15 text-blue-600 dark:text-blue-400 rounded-xl shrink-0 ring-1 ring-blue-200/60 dark:ring-blue-500/20">
                              <FolderIcon className="w-6 h-6 fill-blue-500/20 transition-transform group-hover:scale-105" />
                            </div>
                            <div className="flex-1 min-w-0 text-center">
                              <h4 className="font-bold text-slate-800 dark:text-slate-100 truncate tracking-tight">{f.name}</h4>
                              <p className="text-xs text-slate-500 dark:text-slate-400 mt-1 flex items-center justify-center gap-2">
                                <span className="inline-flex items-center gap-1 rounded-md bg-white/80 dark:bg-slate-900/40 px-1.5 py-0.5">
                                  <FolderPlus className="w-3 h-3 text-blue-500" />
                                  {folders.filter(sub => sub.parentId === f.id).length} thư mục
                                </span>
                                <span className="inline-flex items-center gap-1 rounded-md bg-white/80 dark:bg-slate-900/40 px-1.5 py-0.5">
                                  <FileText className="w-3 h-3 text-indigo-500" />
                                  {lessons.filter(l => l.folderId === f.id).length} bài đọc
                                </span>
                              </p>
                            </div>
                            <ChevronRight className="w-5 h-5 text-slate-300 dark:text-slate-600 group-hover:text-blue-500 group-hover:translate-x-0.5 transition-all shrink-0" />
                          </button>
                        ))}
                      </div>
                    </div>
                  )}

                  {currentFolderId !== null && (displayedLessons.length > 0 || displayedFolders.length === 0) && (
                    <div className="flex flex-col flex-1">
                      {displayedFolders.length > 0 && (
                        <h3 className="text-xs font-bold text-slate-500 dark:text-slate-400 uppercase tracking-wider mb-3 px-1 border-t border-slate-100 dark:border-slate-800 pt-4">Bài đọc</h3>
                      )}
                      
                      {displayedLessons.length === 0 ? (
                        <div className="text-center py-12 px-4 flex-1 flex flex-col items-center justify-center bg-slate-50/50 dark:bg-slate-800/30 rounded-3xl border border-slate-100 dark:border-slate-700/50 border-dashed gap-3">
                          <FileText className="w-12 h-12 text-slate-300 dark:text-slate-600 mx-auto" />
                          <p className="text-slate-500 dark:text-slate-400">Chưa có bài đọc nào ở đây.</p>
                        </div>
                      ) : (
                        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 gap-3">
                          {displayedLessons.map((lesson, idx) => (
                            <div 
                              key={lesson.id}
                              className="group flex flex-col p-4 bg-gradient-to-br from-white via-white to-rose-50/30 dark:from-slate-800 dark:via-slate-800 dark:to-rose-950/15 border border-slate-200/90 dark:border-slate-700 rounded-2xl hover:-translate-y-0.5 hover:border-rose-300 dark:hover:border-rose-600/70 hover:shadow-md hover:shadow-rose-100/50 dark:hover:shadow-none transition-all cursor-pointer relative overflow-hidden"
                              onClick={() => {
                                if (editingLessonId !== lesson.id) {
                                  onOpenLesson(lesson);
                                }
                              }}
                            >
                              <div className="absolute inset-y-0 left-0 w-1 bg-gradient-to-b from-rose-400 to-orange-400 opacity-70 group-hover:opacity-100 transition-opacity" />
                              <div className="absolute top-4 right-4 flex items-center gap-1 opacity-90 sm:opacity-0 group-hover:opacity-100 transition-all z-10">
                                {onOpenVirtualTutor && editingLessonId !== lesson.id && (
                                  <button 
                                    onClick={(e) => {
                                      e.stopPropagation();
                                      onOpenVirtualTutor();
                                    }}
                                    className="p-1.5 bg-purple-50 dark:bg-purple-900/40 text-purple-600 dark:text-purple-400 hover:bg-purple-100 dark:hover:bg-purple-900/60 rounded-lg transition shadow-xs cursor-pointer"
                                    title="Học phát âm cùng nhân vật AI"
                                  >
                                    <Sparkles className="w-4 h-4 text-purple-600 dark:text-purple-400" />
                                  </button>
                                )}
                                {editingLessonId !== lesson.id && (
                                  <button 
                                    onClick={(e) => {
                                      e.stopPropagation();
                                      setEditingLessonId(lesson.id);
                                      setEditTitle(lesson.title);
                                    }}
                                    className="p-1.5 bg-slate-50 dark:bg-slate-700 text-slate-400 hover:text-blue-500 hover:bg-blue-500/10 rounded-lg"
                                    title="Sửa tên bài đọc"
                                  >
                                    <Edit2 className="w-4 h-4" />
                                  </button>
                                )}
                                <button 
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    setConfirmAction({
                                      title: "Xóa bài đọc",
                                      message: "Bạn có chắc chắn muốn xóa bài đọc này?",
                                      onConfirm: () => onDeleteLesson(lesson.id)
                                    });
                                  }}
                                  className="p-1.5 bg-slate-50 dark:bg-slate-700 text-slate-400 hover:text-rose-500 hover:bg-rose-500/10 rounded-lg"
                                >
                                  <X className="w-4 h-4" />
                                </button>
                              </div>
                              <div className="flex items-center gap-2.5 mb-3 pr-16">
                                <span className="w-6 h-6 rounded-lg bg-slate-100 dark:bg-slate-700 text-slate-600 dark:text-slate-300 text-xs font-bold flex items-center justify-center shrink-0 mt-1.5">
                                  {idx + 1}
                                </span>
                                <div className="p-2.5 bg-rose-100/80 dark:bg-rose-500/15 text-rose-500 rounded-xl shrink-0 ring-1 ring-rose-200/70 dark:ring-rose-500/20">
                                  <FileText className="w-5 h-5" />
                                </div>
                                {editingLessonId === lesson.id ? (
                                  <div className="flex items-center gap-1 w-full mt-0.5" onClick={e => e.stopPropagation()}>
                                    <input
                                      autoFocus
                                      type="text"
                                      value={editTitle}
                                      onChange={(e) => setEditTitle(e.target.value)}
                                      onKeyDown={(e) => {
                                        if (e.key === 'Enter' && editTitle.trim()) {
                                          onEditLessonTitle(lesson.id, editTitle.trim());
                                          setEditingLessonId(null);
                                        } else if (e.key === 'Escape') {
                                          setEditingLessonId(null);
                                        }
                                      }}
                                      className="flex-1 w-full text-sm font-bold text-slate-800 dark:text-slate-100 bg-white dark:bg-slate-800 border border-blue-300 dark:border-blue-600 rounded-lg px-2 py-1 outline-none focus:border-blue-500"
                                    />
                                    <button
                                      onClick={() => {
                                        if (editTitle.trim()) {
                                          onEditLessonTitle(lesson.id, editTitle.trim());
                                          setEditingLessonId(null);
                                        }
                                      }}
                                      className="p-1.5 bg-blue-500 text-white hover:bg-blue-600 rounded-lg shrink-0"
                                    >
                                      <Check className="w-4 h-4" />
                                    </button>
                                  </div>
                                ) : (
                                  <h4 className="font-bold text-slate-800 dark:text-slate-100 leading-tight line-clamp-2">{lesson.title}</h4>
                                )}
                              </div>
                              <div className="flex items-center justify-between gap-2 text-xs text-slate-400 font-medium mt-auto pt-3 border-t border-slate-100 dark:border-slate-700/40">
                                <div className="flex items-center gap-1.5 rounded-lg bg-slate-50 dark:bg-slate-900/40 px-2 py-1">
                                  <Clock className="w-3.5 h-3.5" />
                                  {new Date(lesson.savedAt).toLocaleDateString('vi-VN')}
                                </div>
                                {onOpenListening && (
                                  <button
                                    onClick={(e) => {
                                      e.stopPropagation();
                                      onOpenListening(lesson);
                                    }}
                                    className="flex items-center gap-1 text-[11px] font-bold text-indigo-600 dark:text-indigo-400 hover:text-indigo-700 bg-indigo-50 dark:bg-indigo-900/30 hover:bg-indigo-100 dark:hover:bg-indigo-900/50 px-2 py-1 rounded-lg transition cursor-pointer ring-1 ring-indigo-100 dark:ring-indigo-800/50"
                                    title="Luyện nghe đoạn văn này"
                                  >
                                    <Headphones className="w-3 h-3" />
                                    <span>Luyện nghe đoạn văn</span>
                                  </button>
                                )}
                              </div>
                            </div>
                          ))}
                        </div>
                      )}
                    </div>
                  )}
                </div>
              );
            })()}
          </div>
        </div>
      </div>

            {/* Context Menu Thư mục */}
      {folderContextMenu && (
        <div 
          className="fixed z-50 min-w-[200px] bg-white dark:bg-slate-800 rounded-xl shadow-xl border border-slate-200 dark:border-slate-700 overflow-hidden py-1 animate-in fade-in zoom-in-95 duration-200"
          style={{ 
            left: Math.min(folderContextMenu.x, window.innerWidth - 200), 
            top: Math.min(folderContextMenu.y, window.innerHeight - 300) 
          }}
        >
          <div className="px-3 py-2 border-b border-slate-100 dark:border-slate-700 bg-slate-50 dark:bg-slate-800/50">
            <span className="text-xs font-bold text-slate-500 dark:text-slate-400 uppercase tracking-wider block truncate">
              {folderContextMenu.folderName}
            </span>
          </div>
          
          <div className="p-1">
            {folderContextMenu.folderId !== 'all' && folderContextMenu.folderId !== 'uncategorized' && (
              <>
                <button 
                  className="w-full text-left px-3 py-1.5 text-sm font-medium text-amber-700 dark:text-amber-300 hover:bg-amber-50 dark:hover:bg-amber-900/30 flex items-center gap-2 transition-colors cursor-pointer"
                  onClick={(e) => {
                    e.stopPropagation();
                    const targetId = folderContextMenu.folderId;
                    setFolderContextMenu(null);
                    openStoryModalForFolder(targetId);
                  }}
                >
                  <Sparkles className="w-4 h-4 text-amber-500" /> Tạo câu chuyện
                </button>
                <button 
                  className="w-full text-left px-3 py-1.5 text-sm font-medium text-slate-700 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-700 flex items-center gap-2 transition-colors"
                  onClick={(e) => {
                    e.stopPropagation();
                    setAddingSubfolderTo(folderContextMenu.folderId);
                    setNewFolderName("");
                    setShowFolderModal(true);
                    setFolderContextMenu(null);
                  }}
                >
                  <FolderPlus className="w-4 h-4 text-blue-500" /> Thêm thư mục con
                </button>
                <button 
                  className="w-full text-left px-3 py-1.5 text-sm font-medium text-slate-700 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-700 flex items-center gap-2 transition-colors"
                  onClick={(e) => {
                    e.stopPropagation();
                    setEditingFolderId(folderContextMenu.folderId);
                    setEditingFolderName(folderContextMenu.folderName);
                    setFolderContextMenu(null);
                  }}
                >
                  <Edit2 className="w-4 h-4 text-amber-500" /> Đổi tên thư mục
                </button>
                <div className="h-px bg-slate-100 dark:bg-slate-700 my-1 mx-2" />
                <button 
                  className="w-full text-left px-3 py-1.5 text-sm font-medium text-rose-600 dark:text-rose-400 hover:bg-rose-50 dark:hover:bg-rose-500/10 flex items-center gap-2 transition-colors"
                  onClick={(e) => {
                    e.stopPropagation();
                    setFolderToDelete(folderContextMenu.folderId);
                    setFolderContextMenu(null);
                  }}
                >
                  <Trash2 className="w-4 h-4" /> Xóa thư mục
                </button>
              </>
            )}
          </div>
        </div>
      )}

      {/* Đổi tên thư mục */}
      {editingFolderId && (
        <div className="fixed inset-0 bg-slate-900/40 backdrop-blur-sm z-50 flex items-center justify-center p-4">
          <div className="bg-white dark:bg-slate-900 rounded-2xl w-full max-w-sm shadow-xl overflow-hidden animate-in zoom-in-95 duration-200 border border-slate-100 dark:border-slate-800">
            <div className="px-5 py-4 border-b border-slate-100 dark:border-slate-800">
              <h3 className="font-bold text-lg text-slate-800 dark:text-slate-100">Đổi tên thư mục</h3>
            </div>
            <div className="p-5 space-y-4">
              <div>
                <label className="block text-sm font-medium text-slate-700 dark:text-slate-300 mb-1.5">Tên thư mục mới</label>
                <input
                  type="text"
                  value={editingFolderName}
                  onChange={(e) => setEditingFolderName(e.target.value)}
                  autoFocus
                  className="w-full px-3 py-2 rounded-xl bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 focus:outline-none focus:border-blue-500 focus:ring-2 focus:ring-blue-100 dark:focus:ring-blue-500/20 text-slate-800 dark:text-slate-200"
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && editingFolderName.trim()) {
                      onUpdateFolder(editingFolderId, editingFolderName.trim());
                      setEditingFolderId(null);
                    } else if (e.key === 'Escape') {
                      setEditingFolderId(null);
                    }
                  }}
                />
              </div>
            </div>
            <div className="px-5 py-4 bg-slate-50 dark:bg-slate-800/50 border-t border-slate-100 dark:border-slate-800 flex justify-end gap-2">
              <button
                onClick={() => setEditingFolderId(null)}
                className="px-4 py-2 text-sm font-semibold text-slate-600 dark:text-slate-400 hover:bg-slate-200 dark:hover:bg-slate-700 rounded-xl transition-colors"
              >
                Hủy
              </button>
              <button
                onClick={() => {
                  if (editingFolderName.trim()) {
                    onUpdateFolder(editingFolderId, editingFolderName.trim());
                    setEditingFolderId(null);
                  }
                }}
                disabled={!editingFolderName.trim()}
                className="px-4 py-2 text-sm font-semibold bg-blue-500 text-white rounded-xl hover:bg-blue-600 disabled:opacity-50 transition-colors"
              >
                Lưu tên
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Tạo thư mục chính / thư mục con */}
      {showFolderModal && (
        <div className="fixed inset-0 bg-slate-900/40 backdrop-blur-sm z-50 flex items-center justify-center p-4">
          <div className="bg-white dark:bg-slate-900 rounded-2xl w-full max-w-sm shadow-xl overflow-hidden animate-in zoom-in-95 duration-200 border border-slate-100 dark:border-slate-800">
            <div className="px-5 py-4 border-b border-slate-100 dark:border-slate-800">
              <h3 className="font-bold text-lg text-slate-800 dark:text-slate-100">
                {addingSubfolderTo ? "Thêm thư mục con" : "Thêm thư mục mới"}
              </h3>
            </div>
            <div className="p-5 space-y-4">
              <div>
                <label className="block text-sm font-medium text-slate-700 dark:text-slate-300 mb-1.5">Tên thư mục</label>
                <input 
                  type="text" 
                  value={newFolderName}
                  onChange={(e) => setNewFolderName(e.target.value)}
                  autoFocus
                  placeholder="VD: Giáo trình HSK, Bài đọc 1..."
                  className="w-full px-3 py-2 rounded-xl bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 focus:outline-none focus:border-blue-500 focus:ring-2 focus:ring-blue-100 dark:focus:ring-blue-500/20 text-slate-800 dark:text-slate-200"
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && newFolderName.trim()) {
                      onCreateFolder(newFolderName.trim(), addingSubfolderTo);
                      setShowFolderModal(false);
                      setAddingSubfolderTo(null);
                      setNewFolderName("");
                    } else if (e.key === 'Escape') {
                      setShowFolderModal(false);
                      setAddingSubfolderTo(null);
                    }
                  }}
                />
              </div>
            </div>
            <div className="px-5 py-4 bg-slate-50 dark:bg-slate-800/50 border-t border-slate-100 dark:border-slate-800 flex justify-end gap-2">
              <button 
                onClick={() => {
                  setShowFolderModal(false);
                  setAddingSubfolderTo(null);
                }}
                className="px-4 py-2 text-sm font-semibold text-slate-600 dark:text-slate-400 hover:bg-slate-200 dark:hover:bg-slate-700 rounded-xl transition-colors"
              >
                Hủy
              </button>
              <button 
                onClick={() => {
                  if (newFolderName.trim()) {
                    onCreateFolder(newFolderName.trim(), addingSubfolderTo);
                    setShowFolderModal(false);
                    setAddingSubfolderTo(null);
                    setNewFolderName("");
                  }
                }}
                disabled={!newFolderName.trim()}
                className="px-4 py-2 text-sm font-semibold bg-blue-500 text-white rounded-xl hover:bg-blue-600 disabled:opacity-50 transition-colors"
              >
                Tạo thư mục
              </button>
            </div>
          </div>
        </div>
      )}

      <StoryGeneratorModal
        isOpen={Boolean(storyModalTarget)}
        onClose={handleCloseStoryModal}
        savedWords={savedWords}
        folders={folders}
        initialFilterType={storyModalTarget?.initialFilterType || 'folder'}
        initialFolderId={storyModalTarget?.initialFolderId || ''}
        targetSaveFolderId={storyModalTarget?.folderId || ''}
        targetSaveFolderName={storyModalTarget?.folderName || null}
        allowTopicMode
        isGenerating={isGeneratingStory}
        streamProgressChars={storyProgressChars}
        errorMessage={storyError}
        submitLabel="Tạo & lưu"
        onSubmit={handleSubmitStoryGeneration}
      />

      <AnimatePresence>
        {completedStoryNotice && (
          <div
            key="story-completed-modal"
            className="fixed inset-0 z-[125] flex items-center justify-center bg-black/45 backdrop-blur-sm p-4"
            onClick={handleCloseCompletedNotice}
          >
            <motion.div
              initial={{ scale: 0.94, opacity: 0 }}
              animate={{ scale: 1, opacity: 1 }}
              exit={{ scale: 0.94, opacity: 0 }}
              onClick={(e) => e.stopPropagation()}
              className="bg-white dark:bg-slate-800 rounded-2xl shadow-2xl border border-slate-200 dark:border-slate-700 w-full max-w-md overflow-hidden"
            >
              <div className="p-5 flex flex-col gap-4">
                <div className="flex items-start gap-3">
                  <div className="w-10 h-10 rounded-full bg-emerald-100 dark:bg-emerald-900/40 text-emerald-600 dark:text-emerald-400 flex items-center justify-center shrink-0">
                    <CheckCircle2 className="w-6 h-6" />
                  </div>
                  <div className="min-w-0 flex-1">
                    <h3 className="text-lg font-bold text-slate-900 dark:text-slate-100">
                      Tạo câu chuyện hoàn thành!
                    </h3>
                    <p className="text-sm text-slate-600 dark:text-slate-300 mt-0.5">
                      Đã tự động lưu {completedStoryNotice.lessons.length} bài đọc vào thư mục{' '}
                      <strong className="font-semibold text-amber-700 dark:text-amber-300">
                        {completedStoryNotice.folderName}
                      </strong>.
                    </p>
                  </div>
                </div>

                <div className="max-h-52 overflow-y-auto space-y-2 bg-slate-50 dark:bg-slate-900/60 border border-slate-100 dark:border-slate-700 rounded-xl p-3">
                  {completedStoryNotice.lessons.map((lesson, idx) => (
                    <div key={lesson.id} className="flex items-center justify-between gap-2 text-sm text-slate-700 dark:text-slate-200 min-h-[28px]">
                      {editingNoticeLessonId === lesson.id ? (
                        <div className="flex items-center gap-1.5 w-full">
                          <span className="w-5 h-5 rounded-md bg-slate-200/80 dark:bg-slate-700 text-slate-600 dark:text-slate-300 text-xs font-bold flex items-center justify-center shrink-0">
                            {idx + 1}
                          </span>
                          <FileText className="w-4 h-4 text-rose-500 shrink-0" />
                          <input
                            autoFocus
                            type="text"
                            value={editingNoticeTitle}
                            onChange={(e) => setEditingNoticeTitle(e.target.value)}
                            onKeyDown={(e) => {
                              if (e.key === 'Enter' && editingNoticeTitle.trim()) {
                                handleSaveNoticeLessonTitle(lesson.id);
                              } else if (e.key === 'Escape') {
                                e.stopPropagation();
                                setEditingNoticeLessonId(null);
                                setEditingNoticeTitle('');
                              }
                            }}
                            className="flex-1 min-w-0 text-sm font-medium text-slate-800 dark:text-slate-100 bg-white dark:bg-slate-800 border border-blue-300 dark:border-blue-600 rounded-lg px-2 py-1 outline-none focus:border-blue-500"
                          />
                          <button
                            type="button"
                            onClick={() => handleSaveNoticeLessonTitle(lesson.id)}
                            disabled={!editingNoticeTitle.trim()}
                            className="p-1.5 bg-blue-500 hover:bg-blue-600 disabled:opacity-50 text-white rounded-lg shrink-0 cursor-pointer transition-colors"
                            title="Lưu tên mới"
                          >
                            <Check className="w-3.5 h-3.5" />
                          </button>
                          <button
                            type="button"
                            onClick={() => {
                              setEditingNoticeLessonId(null);
                              setEditingNoticeTitle('');
                            }}
                            className="p-1.5 bg-slate-200 hover:bg-slate-300 dark:bg-slate-700 dark:hover:bg-slate-600 text-slate-600 dark:text-slate-300 rounded-lg shrink-0 cursor-pointer transition-colors"
                            title="Hủy"
                          >
                            <X className="w-3.5 h-3.5" />
                          </button>
                        </div>
                      ) : (
                        <>
                          <div className="flex items-center gap-2 min-w-0 flex-1">
                            <span className="w-5 h-5 rounded-md bg-slate-200/80 dark:bg-slate-700 text-slate-600 dark:text-slate-300 text-xs font-bold flex items-center justify-center shrink-0">
                              {idx + 1}
                            </span>
                            <FileText className="w-4 h-4 text-rose-500 shrink-0" />
                            <span className="truncate font-medium">{lesson.title}</span>
                          </div>
                          <button
                            type="button"
                            onClick={() => {
                              setEditingNoticeLessonId(lesson.id);
                              setEditingNoticeTitle(lesson.title);
                            }}
                            className="p-1.5 text-slate-400 hover:text-blue-500 hover:bg-blue-50 dark:hover:bg-blue-500/10 rounded-lg shrink-0 cursor-pointer transition-colors"
                            title="Sửa tên bài học"
                          >
                            <Edit2 className="w-3.5 h-3.5" />
                          </button>
                        </>
                      )}
                    </div>
                  ))}
                </div>

                <div className="flex justify-end pt-1">
                  <button
                    type="button"
                    onClick={handleCloseCompletedNotice}
                    className="px-5 py-2 rounded-xl text-sm font-semibold bg-emerald-600 hover:bg-emerald-700 text-white transition-colors cursor-pointer shadow-xs"
                  >
                    Đóng
                  </button>
                </div>
              </div>
            </motion.div>
          </div>
        )}
      </AnimatePresence>

      <AnimatePresence>
        {toastMessage && (
          <motion.div
            initial={{ opacity: 0, y: 20 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: 20 }}
            className="fixed bottom-20 sm:bottom-8 right-4 sm:right-6 z-[120] bg-slate-900/90 text-white dark:bg-white dark:text-slate-900 px-4 py-2.5 rounded-xl shadow-xl flex items-center gap-2 text-sm font-medium backdrop-blur-sm max-w-[calc(100vw-2rem)]"
          >
            <Check className="w-4 h-4 text-emerald-400 dark:text-emerald-600 shrink-0" />
            <span className="truncate">{toastMessage}</span>
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
}
