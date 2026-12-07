import React from 'react';
import {
  AlertCircle,
  Check,
  CloudOff,
  LogIn,
  RefreshCw,
  WifiOff,
} from 'lucide-react';
import { SyncProgressUpdate } from '../types/sync';

interface SyncNavButtonProps {
  isSignedIn: boolean;
  isOnline: boolean;
  isSyncing: boolean;
  pendingCount: number;
  lastSyncedAt: number | null;
  progress: SyncProgressUpdate | null;
  error: string | null;
  onSyncClick: () => void;
  onSignInClick?: () => void;
}

export function formatRelativeSyncTime(timestamp: number | null): string {
  if (!timestamp) return 'Chưa đồng bộ';
  const diffSec = Math.floor((Date.now() - timestamp) / 1000);
  if (diffSec < 15) return 'Vừa đồng bộ';
  if (diffSec < 60) return `${diffSec} giây trước`;
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin} phút trước`;
  const date = new Date(timestamp);
  return date.toLocaleTimeString('vi-VN', { hour: '2-digit', minute: '2-digit' });
}

export const SyncNavButton: React.FC<SyncNavButtonProps> = ({
  isSignedIn,
  isOnline,
  isSyncing,
  pendingCount,
  lastSyncedAt,
  progress,
  error,
  onSyncClick,
  onSignInClick,
}) => {
  if (!isSignedIn) {
    return (
      <button
        type="button"
        onClick={onSignInClick || onSyncClick}
        className="relative inline-flex items-center gap-1.5 px-2.5 sm:px-3 py-1.5 rounded-xl text-xs sm:text-sm font-semibold bg-amber-50 hover:bg-amber-100 text-amber-800 border border-amber-200 transition-all cursor-pointer whitespace-nowrap shrink-0"
        title="Chưa đăng nhập Google — Bấm để đăng nhập và đồng bộ Cloud"
      >
        <LogIn className="w-3.5 h-3.5 text-amber-600 shrink-0" />
        <span className="hidden sm:inline">Chưa đăng nhập</span>
        <span className="sm:hidden">Đồng bộ</span>
        {pendingCount > 0 && (
          <span
            className="w-2 h-2 rounded-full bg-amber-500 ring-2 ring-white shrink-0"
            title={`${pendingCount} thay đổi cục bộ đang chờ đồng bộ`}
          />
        )}
      </button>
    );
  }

  const hasOfflineError = !isOnline;
  const hasSyncError = Boolean(error) || hasOfflineError;

  const buttonTitle = hasOfflineError
    ? 'Đang mất kết nối mạng — Thay đổi vẫn được lưu offline vào IndexedDB'
    : error
      ? `Lỗi đồng bộ: ${error}`
      : isSyncing
        ? progress?.message || 'Đang đồng bộ dữ liệu...'
        : `Đồng bộ ngay (${pendingCount > 0 ? `${pendingCount} chờ đẩy` : formatRelativeSyncTime(lastSyncedAt)})`;

  return (
    <button
      type="button"
      onClick={onSyncClick}
      disabled={isSyncing}
      title={buttonTitle}
      className={`relative inline-flex items-center gap-1.5 px-2.5 sm:px-3 py-1.5 rounded-xl text-xs sm:text-sm font-semibold border transition-all cursor-pointer whitespace-nowrap shrink-0 disabled:cursor-wait ${
        isSyncing
          ? 'bg-indigo-50 text-indigo-700 border-indigo-200'
          : hasSyncError
            ? 'bg-rose-50 hover:bg-rose-100 text-rose-700 border-rose-200'
            : pendingCount > 0
              ? 'bg-amber-50 hover:bg-amber-100 text-amber-800 border-amber-200'
              : 'bg-emerald-50 hover:bg-emerald-100 text-emerald-700 border-emerald-200'
      }`}
    >
      {isSyncing ? (
        <>
          <RefreshCw className="w-3.5 h-3.5 animate-spin text-indigo-600 shrink-0" />
          <span className="max-w-[105px] min-[420px]:max-w-[145px] sm:max-w-[210px] truncate font-bold">
            {progress?.message || 'Đang đồng bộ...'}
          </span>
        </>
      ) : hasOfflineError ? (
        <>
          <WifiOff className="w-3.5 h-3.5 text-rose-600 shrink-0" />
          <span className="hidden sm:inline">Mất mạng</span>
        </>
      ) : error ? (
        <>
          <CloudOff className="w-3.5 h-3.5 text-rose-600 shrink-0" />
          <span className="hidden sm:inline">Lỗi Sync</span>
          <AlertCircle className="w-3 h-3 text-rose-500 sm:hidden shrink-0" />
        </>
      ) : pendingCount > 0 ? (
        <>
          <RefreshCw className="w-3.5 h-3.5 text-amber-600 shrink-0" />
          <span className="hidden sm:inline">Đồng bộ ({pendingCount})</span>
          <span className="sm:hidden">{pendingCount}</span>
        </>
      ) : (
        <>
          <Check className="w-3.5 h-3.5 text-emerald-600 shrink-0" />
          <span className="hidden sm:inline">
            {lastSyncedAt ? formatRelativeSyncTime(lastSyncedAt) : 'Đồng bộ'}
          </span>
        </>
      )}

      {pendingCount > 0 && !isSyncing && (
        <span
          className="absolute -top-1 -right-1 w-2.5 h-2.5 rounded-full bg-amber-500 ring-2 ring-white animate-pulse"
          aria-label="Có bản ghi chưa đồng bộ"
        />
      )}
    </button>
  );
};
