import React from 'react';
import {
  AlertTriangle,
  CloudDownload,
  CloudUpload,
  RefreshCw,
  X,
} from 'lucide-react';
import { OneWaySyncMode, SyncProgressUpdate } from '../types/sync';

interface OneWaySyncModalProps {
  isOpen: boolean;
  mode: OneWaySyncMode | null;
  localVocabCount: number;
  localFolderCount: number;
  localLessonCount?: number;
  pendingCount: number;
  cloudVocabCount?: number | null;
  cloudFolderCount?: number | null;
  cloudLessonCount?: number | null;
  cloudCheckError?: string | null;
  isExecuting: boolean;
  progress: SyncProgressUpdate | null;
  onConfirm: (mode: OneWaySyncMode) => void;
  onClose: () => void;
}

export const OneWaySyncModal: React.FC<OneWaySyncModalProps> = ({
  isOpen,
  mode,
  localVocabCount,
  localFolderCount,
  localLessonCount = 0,
  pendingCount,
  cloudVocabCount,
  cloudFolderCount,
  cloudLessonCount,
  cloudCheckError,
  isExecuting,
  progress,
  onConfirm,
  onClose,
}) => {
  if (!isOpen || !mode) return null;

  const isUpload = mode === 'force_upload';
  const isCloudLoaded = typeof cloudVocabCount === 'number';
  const isCloudEmpty =
    isCloudLoaded &&
    cloudVocabCount === 0 &&
    (cloudFolderCount ?? 0) === 0 &&
    (cloudLessonCount ?? 0) === 0;

  return (
    <div
      className="fixed inset-0 z-[100] bg-slate-900/55 backdrop-blur-xs flex items-center justify-center p-4 animate-in fade-in duration-150"
      role="dialog"
      aria-modal="true"
      aria-labelledby="oneway-sync-modal-title"
    >
      <div className="bg-white rounded-2xl sm:rounded-3xl max-w-md w-full p-5 sm:p-6 shadow-2xl border border-slate-200 space-y-4">
        <div className="flex items-start justify-between gap-3">
          <div className="flex items-center gap-3">
            <div
              className={`w-10 h-10 rounded-2xl flex items-center justify-center shrink-0 ${
                isUpload
                  ? 'bg-blue-100 text-blue-600'
                  : 'bg-emerald-100 text-emerald-600'
              }`}
            >
              {isUpload ? (
                <CloudUpload className="w-5 h-5" />
              ) : (
                <CloudDownload className="w-5 h-5" />
              )}
            </div>
            <div>
              <h3
                id="oneway-sync-modal-title"
                className="text-base sm:text-lg font-extrabold text-slate-900"
              >
                {isUpload
                  ? 'Tải lên Cloud (Force Upload)'
                  : 'Tải xuống từ Cloud (Force Download)'}
              </h3>
              <p className="text-xs text-slate-500 font-medium">
                Đồng bộ một chiều kiểu Anki
              </p>
            </div>
          </div>

          {!isExecuting && (
            <button
              type="button"
              onClick={onClose}
              className="p-1.5 rounded-xl text-slate-400 hover:text-slate-600 hover:bg-slate-100 transition-colors cursor-pointer"
              aria-label="Đóng hộp thoại"
            >
              <X className="w-4 h-4" />
            </button>
          )}
        </div>

        <div className="p-3.5 rounded-2xl bg-amber-50 border border-amber-200 flex items-start gap-2.5 text-xs sm:text-sm text-amber-900">
          <AlertTriangle className="w-4 h-4 text-amber-600 shrink-0 mt-0.5" />
          <p className="leading-relaxed">
            {isUpload ? (
              <>
                Toàn bộ dữ liệu trên <strong>Cloud Firestore</strong> sẽ bị{' '}
                <strong>ghi đè</strong> bằng dữ liệu hiện có trên máy này. Dữ liệu chỉ có
                trên thiết bị khác (chưa kéo về) sẽ bị thay thế.
              </>
            ) : (
              <>
                Toàn bộ dữ liệu lưu cục bộ trong <strong>IndexedDB</strong> trên máy này
                sẽ bị <strong>xóa sạch</strong> và thay bằng bản sao mới nhất tải về từ{' '}
                <strong>Cloud Firestore</strong>.
              </>
            )}
          </p>
        </div>

        <div className="grid grid-cols-2 gap-2.5 text-xs">
          <div className="p-3 rounded-xl bg-slate-50 border border-slate-200">
            <div className="text-slate-500 font-semibold mb-1">Trên máy này</div>
            <div className="font-bold text-slate-800 text-sm">
              {localVocabCount} từ vựng
            </div>
            <div className="text-slate-500 mt-0.5">
              {localFolderCount} thư mục • {localLessonCount} bài học
              {pendingCount > 0 ? ` • ${pendingCount} chờ đẩy` : ''}
            </div>
          </div>

          <div className="p-3 rounded-xl bg-slate-50 border border-slate-200">
            <div className="text-slate-500 font-semibold mb-1">Trên Cloud</div>
            <div className="font-bold text-slate-800 text-sm">
              {isCloudLoaded
                ? `${cloudVocabCount} từ vựng`
                : cloudCheckError
                  ? 'Không đọc được'
                  : 'Đang kiểm tra Cloud...'}
            </div>
            <div className="text-slate-500 mt-0.5">
              {isCloudLoaded
                ? `${cloudFolderCount ?? 0} thư mục${typeof cloudLessonCount === 'number' ? ` • ${cloudLessonCount} bài học` : ''}`
                : cloudCheckError
                  ? 'Kiểm tra kết nối / đăng nhập'
                  : 'Đang tải thống kê từ Firestore'}
            </div>
          </div>
        </div>

        {cloudCheckError && (
          <div className="p-3 rounded-xl bg-rose-50 border border-rose-200 text-xs text-rose-800 font-medium">
            Lỗi kiểm tra Cloud: {cloudCheckError}
          </div>
        )}

        {!isUpload && isCloudEmpty && !cloudCheckError && (
          <div className="p-3 rounded-xl bg-rose-50 border border-rose-200 text-xs text-rose-800 leading-relaxed">
            <strong>Cloud của tài khoản này hiện đang có 0 từ và 0 bài học.</strong> Nếu dữ liệu của bạn đang nằm trên máy/web cũ, hãy sang máy/tab cũ bấm <strong>Tải lên Cloud (1 chiều)</strong> hoặc dùng nút <strong>Xuất / Khôi phục file (.json)</strong> ở bên dưới.
          </div>
        )}

        {isExecuting && progress && (
          <div className="p-3 rounded-xl bg-indigo-50 border border-indigo-200 text-xs text-indigo-800 font-semibold flex items-center gap-2">
            <RefreshCw className="w-4 h-4 animate-spin text-indigo-600 shrink-0" />
            <span className="truncate">{progress.message}</span>
          </div>
        )}

        <div className="flex items-center justify-end gap-2.5 pt-1">
          <button
            type="button"
            disabled={isExecuting}
            onClick={onClose}
            className="px-4 py-2.5 rounded-xl text-xs sm:text-sm font-semibold text-slate-600 bg-slate-100 hover:bg-slate-200 transition-colors cursor-pointer disabled:opacity-50"
          >
            Hủy bỏ
          </button>
          <button
            type="button"
            disabled={isExecuting}
            onClick={() => onConfirm(mode)}
            className={`px-4 py-2.5 rounded-xl text-xs sm:text-sm font-bold text-white shadow-sm transition-colors cursor-pointer disabled:opacity-60 flex items-center gap-2 ${
              isUpload
                ? 'bg-blue-600 hover:bg-blue-700'
                : 'bg-emerald-600 hover:bg-emerald-700'
            }`}
          >
            {isExecuting ? (
              <RefreshCw className="w-4 h-4 animate-spin" />
            ) : isUpload ? (
              <CloudUpload className="w-4 h-4" />
            ) : (
              <CloudDownload className="w-4 h-4" />
            )}
            <span>
              {isUpload ? 'Xác nhận Tải lên Cloud' : 'Xác nhận Tải xuống từ Cloud'}
            </span>
          </button>
        </div>
      </div>
    </div>
  );
};
