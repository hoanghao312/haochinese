import React, { useState, useEffect } from 'react';
import { Folder as FolderType } from '../types';
import { X, Folder, Plus, FileText } from 'lucide-react';

interface SaveLessonModalProps {
  isOpen: boolean;
  onClose: () => void;
  onSave: (folderId: string | null, newFolderName?: string, lessonTitle?: string) => void;
  folders: FolderType[];
  defaultLessonTitle?: string;
}

export default function SaveLessonModal({ isOpen, onClose, onSave, folders, defaultLessonTitle }: SaveLessonModalProps) {
  const [selectedFolderId, setSelectedFolderId] = useState<string | null>(null);
  const [isCreatingNew, setIsCreatingNew] = useState(false);
  const [newFolderName, setNewFolderName] = useState('');
  const [lessonTitle, setLessonTitle] = useState('');

  const getFolderPath = (folder: FolderType, visited = new Set<string>()): string => {
    if (!folder.parentId || visited.has(folder.id)) return folder.name;
    visited.add(folder.id);
    const parent = folders.find(f => f.id === folder.parentId);
    return parent ? `${getFolderPath(parent, visited)} / ${folder.name}` : folder.name;
  };

  useEffect(() => {
    if (isOpen) {
      setLessonTitle(defaultLessonTitle || `Bài đọc ${new Date().toLocaleDateString('vi-VN')}`);
      setSelectedFolderId(null);
      setIsCreatingNew(false);
      setNewFolderName('');
    }
  }, [isOpen, defaultLessonTitle]);

  if (!isOpen) return null;

  const handleSave = () => {
    const finalTitle = lessonTitle.trim() || defaultLessonTitle || `Bài đọc ${new Date().toLocaleDateString('vi-VN')}`;
    if (isCreatingNew) {
      if (!newFolderName.trim()) return;
      onSave(null, newFolderName.trim(), finalTitle);
    } else {
      onSave(selectedFolderId, undefined, finalTitle);
    }
    setNewFolderName('');
    setIsCreatingNew(false);
  };

  return (
    <div className="fixed inset-0 z-[100] flex items-center justify-center bg-slate-900/50 backdrop-blur-sm p-4">
      <div className="bg-white dark:bg-slate-800 rounded-3xl w-full max-w-md shadow-2xl border border-slate-200 dark:border-slate-700 overflow-hidden animate-in zoom-in-95 duration-200">
        <div className="flex justify-between items-center p-5 border-b border-slate-100 dark:border-slate-700/60">
          <h3 className="font-bold text-lg text-slate-800 dark:text-slate-100 flex items-center gap-2">
            <Folder className="w-5 h-5 text-amber-500" />
            Lưu bài đọc vào thư mục
          </h3>
          <button onClick={onClose} className="p-2 text-slate-400 hover:text-slate-600 dark:hover:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-700 rounded-xl transition-colors">
            <X className="w-5 h-5" />
          </button>
        </div>
        
        <div className="p-5 space-y-5">
          <div className="space-y-2">
            <label className="text-sm font-semibold text-slate-700 dark:text-slate-300">Tên bài đọc</label>
            <div className="relative">
              <FileText className="absolute left-3 top-1/2 -translate-y-1/2 w-5 h-5 text-slate-400" />
              <input
                type="text"
                autoFocus
                placeholder="Nhập tên bài đọc..."
                value={lessonTitle}
                onChange={(e) => setLessonTitle(e.target.value)}
                className="w-full pl-10 pr-4 py-2.5 rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-slate-800 dark:text-slate-100 focus:border-amber-500 dark:focus:border-amber-500 focus:ring-2 focus:ring-amber-500/20 outline-none transition-all font-medium text-sm"
              />
            </div>
          </div>

          <div className="space-y-2">
            <label className="text-sm font-semibold text-slate-700 dark:text-slate-300">Chọn thư mục lưu</label>
            
            <div className="space-y-2 max-h-52 overflow-y-auto pr-1 scrollbar-thin">
              <label className={`flex items-center gap-3 p-3 rounded-xl border cursor-pointer transition-all ${!isCreatingNew && selectedFolderId === null ? 'border-amber-500 bg-amber-50/50 dark:bg-amber-900/20 dark:border-amber-500' : 'border-slate-200 dark:border-slate-700 hover:border-slate-300 dark:hover:border-slate-600'}`}>
                <input 
                  type="radio" 
                  name="folder" 
                  checked={!isCreatingNew && selectedFolderId === null} 
                  onChange={() => { setSelectedFolderId(null); setIsCreatingNew(false); }}
                  className="w-4 h-4 text-amber-600 focus:ring-amber-500"
                />
                <span className="flex-1 font-medium text-sm text-slate-700 dark:text-slate-200">Không có thư mục (Mặc định)</span>
              </label>
              {folders.map(folder => (
                <label key={folder.id} className={`flex items-center gap-3 p-3 rounded-xl border cursor-pointer transition-all ${!isCreatingNew && selectedFolderId === folder.id ? 'border-amber-500 bg-amber-50/50 dark:bg-amber-900/20 dark:border-amber-500' : 'border-slate-200 dark:border-slate-700 hover:border-slate-300 dark:hover:border-slate-600'}`}>
                  <input 
                    type="radio" 
                    name="folder" 
                    checked={!isCreatingNew && selectedFolderId === folder.id} 
                    onChange={() => { setSelectedFolderId(folder.id); setIsCreatingNew(false); }}
                    className="w-4 h-4 text-amber-600 focus:ring-amber-500"
                  />
                  <Folder className="w-4 h-4 text-amber-500 shrink-0" />
                  <span className="flex-1 font-medium text-sm text-slate-700 dark:text-slate-200 truncate">{getFolderPath(folder)}</span>
                </label>
              ))}
              <label className={`flex items-center gap-3 p-3 rounded-xl border cursor-pointer transition-all ${isCreatingNew ? 'border-amber-500 bg-amber-50/50 dark:bg-amber-900/20 dark:border-amber-500' : 'border-slate-200 dark:border-slate-700 hover:border-slate-300 dark:hover:border-slate-600'}`}>
                <input 
                  type="radio" 
                  name="folder" 
                  checked={isCreatingNew} 
                  onChange={() => setIsCreatingNew(true)}
                  className="w-4 h-4 text-amber-600 focus:ring-amber-500"
                />
                <Plus className="w-4 h-4 text-amber-500 shrink-0" />
                <span className="flex-1 font-medium text-sm text-slate-700 dark:text-slate-200">+ Tạo thư mục mới...</span>
              </label>
            </div>

            {isCreatingNew && (
              <div className="mt-3 animate-in slide-in-from-top-2 duration-200">
                <input
                  type="text"
                  placeholder="Nhập tên thư mục mới..."
                  value={newFolderName}
                  onChange={(e) => setNewFolderName(e.target.value)}
                  className="w-full px-4 py-2.5 rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-slate-800 dark:text-slate-100 focus:border-amber-500 dark:focus:border-amber-500 focus:ring-2 focus:ring-amber-500/20 outline-none transition-all text-sm"
                  autoFocus
                />
              </div>
            )}
          </div>
        </div>

        <div className="p-4 bg-slate-50 dark:bg-slate-900/60 border-t border-slate-100 dark:border-slate-700/60 flex justify-end gap-3">
          <button 
            onClick={onClose}
            className="px-4 py-2 font-medium text-sm text-slate-600 dark:text-slate-300 hover:bg-slate-200 dark:hover:bg-slate-700 bg-slate-100 dark:bg-slate-800 rounded-xl transition-colors"
          >
            Hủy
          </button>
          <button 
            onClick={handleSave}
            disabled={(isCreatingNew && !newFolderName.trim()) || !lessonTitle.trim()}
            className="px-5 py-2 font-medium text-sm text-white bg-amber-500 hover:bg-amber-600 disabled:opacity-50 disabled:hover:bg-amber-500 rounded-xl transition-colors shadow-sm"
          >
            Lưu vào thư mục
          </button>
        </div>
      </div>
    </div>
  );
}
