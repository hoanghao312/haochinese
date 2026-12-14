import {
  browserLocalPersistence,
  browserSessionPersistence,
  getRedirectResult,
  setPersistence,
  signInWithPopup,
  signInWithRedirect,
  GoogleAuthProvider,
  onAuthStateChanged,
  User,
} from 'firebase/auth';
import { app, auth } from '../firebase';

export { app, auth };
const provider = new GoogleAuthProvider();

// Add required Google Workspace scopes
// provider.addScope('https://www.googleapis.com/auth/drive.file');

const TOKEN_KEY = 'google_drive_access_token';
const EXPIRY_KEY = 'google_drive_token_expiry';
const SCOPES_KEY = 'google_drive_granted_scopes';
const REMEMBER_KEY = 'thao_mochi_remember_login';

let activeSignInPromise: Promise<{ user: User; accessToken: string } | null> | null = null;

const safeStorageGet = (key: string): string | null => {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
};

const safeStorageSet = (key: string, value: string): void => {
  try {
    localStorage.setItem(key, value);
  } catch {}
};

const safeStorageRemove = (key: string): void => {
  try {
    localStorage.removeItem(key);
  } catch {}
};

export const getRememberLogin = (): boolean => safeStorageGet(REMEMBER_KEY) !== '0';

export const setRememberLogin = (remember: boolean): void => {
  safeStorageSet(REMEMBER_KEY, remember ? '1' : '0');
};

const applyPersistencePreference = async (): Promise<void> => {
  try {
    await setPersistence(auth, getRememberLogin() ? browserLocalPersistence : browserSessionPersistence);
  } catch (error) {
    console.warn('Could not set auth persistence:', error);
  }
};

const getGrantedScopes = (): Set<string> => {
  try {
    const raw = safeStorageGet(SCOPES_KEY);
    if (!raw) return new Set();
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? new Set(parsed) : new Set();
  } catch {
    return new Set();
  }
};

// Khôi phục token từ localStorage nếu chưa hết hạn
const getCachedToken = (): string | null => {
  const token = safeStorageGet(TOKEN_KEY);
  const expiry = safeStorageGet(EXPIRY_KEY);
  
  if (token && expiry) {
    const expiryTime = parseInt(expiry, 10);
    // Để dư 5 phút (300000ms) trước khi hết hạn
    if (!Number.isNaN(expiryTime) && new Date().getTime() < expiryTime - 300000) {
      return token;
    } else {
      // Đã hết hạn, xóa token
      safeStorageRemove(TOKEN_KEY);
      safeStorageRemove(EXPIRY_KEY);
      safeStorageRemove(SCOPES_KEY);
    }
  }
  return null;
};

let cachedAccessToken: string | null = getCachedToken();

export const initAuth = (
  onAuthSuccess?: (user: User, token: string | null) => void,
  onAuthFailure?: () => void
) => {
  return onAuthStateChanged(auth, async (user: User | null) => {
    if (user) {
      const token = getCachedToken();
      cachedAccessToken = token;
      if (onAuthSuccess) onAuthSuccess(user, token);
    } else {
      cachedAccessToken = null;
      safeStorageRemove(TOKEN_KEY);
      safeStorageRemove(EXPIRY_KEY);
      safeStorageRemove(SCOPES_KEY);
      if (onAuthFailure) onAuthFailure();
    }
  });
};

export const processRedirectSignIn = async (): Promise<{ user: User; accessToken: string } | null> => {
  try {
    const result = await getRedirectResult(auth);
    if (!result) return null;

    const credential = GoogleAuthProvider.credentialFromResult(result);
    if (!credential?.accessToken) {
      throw new Error('Failed to get access token from Firebase redirect sign-in');
    }

    cachedAccessToken = credential.accessToken;
    safeStorageSet(TOKEN_KEY, cachedAccessToken);
    safeStorageSet(EXPIRY_KEY, (new Date().getTime() + 3600 * 1000).toString());
    return { user: result.user, accessToken: cachedAccessToken };
  } catch (error: any) {
    console.error('Redirect sign-in error:', error);
    throw error;
  }
};

const isEmbeddedBrowser = (): boolean => {
  try {
    return window.self !== window.top;
  } catch {
    return true;
  }
};

export const googleSignIn = async (scopes?: string[]): Promise<{ user: User; accessToken: string } | null> => {
  if (activeSignInPromise) {
    return activeSignInPromise;
  }

  const requestedScopes = Array.isArray(scopes) ? scopes.filter(Boolean) : [];
  const granted = getGrantedScopes();
  const hasAllRequestedScopes = requestedScopes.every((scope) => granted.has(scope));

  // Chỉ tái sử dụng token cũ nếu đã có đủ tất cả scopes được yêu cầu
  const existingToken = getCachedToken();
  if (existingToken && auth.currentUser && hasAllRequestedScopes) {
    cachedAccessToken = existingToken;
    return { user: auth.currentUser, accessToken: existingToken };
  }

  activeSignInPromise = (async () => {
    const signInProvider = new GoogleAuthProvider();
    signInProvider.setCustomParameters({ prompt: 'select_account' });
    try {
      const combinedScopes = new Set([...granted, ...requestedScopes]);
      combinedScopes.forEach((scope) => {
        signInProvider.addScope(scope);
        provider.addScope(scope);
      });

      await applyPersistencePreference();

      if (isEmbeddedBrowser()) {
        await signInWithRedirect(auth, signInProvider);
        return null;
      }

      const result = await signInWithPopup(auth, signInProvider);
      const credential = GoogleAuthProvider.credentialFromResult(result);
      if (!credential?.accessToken) {
        throw new Error('Failed to get access token from Firebase Auth');
      }

      cachedAccessToken = credential.accessToken;

      // Lưu vào localStorage, token thường có thời hạn 1 giờ (3600 giây)
      safeStorageSet(TOKEN_KEY, cachedAccessToken);
      safeStorageSet(EXPIRY_KEY, (new Date().getTime() + 3600 * 1000).toString());
      safeStorageSet(SCOPES_KEY, JSON.stringify(Array.from(combinedScopes)));

      return { user: result.user, accessToken: cachedAccessToken };
    } catch (error: any) {
      if (error.code === 'auth/popup-blocked') {
        await signInWithRedirect(auth, signInProvider);
        return null;
      }
      if (
        error.code === 'auth/popup-closed-by-user' ||
        error.code === 'auth/cancelled-popup-request' ||
        error.code === 'auth/user-cancelled' ||
        (error.message && error.message.includes('user-cancelled')) ||
        (error.message && error.message.includes('IdP denied access'))
      ) {
        console.log('Sign in cancelled by user.');
        return null;
      }
      console.error('Sign in error:', error);
      throw error;
    } finally {
      activeSignInPromise = null;
    }
  })();

  return activeSignInPromise;
};

export const getAccessToken = async (): Promise<string | null> => {
  cachedAccessToken = getCachedToken();
  return cachedAccessToken;
};

export const logout = async () => {
  await auth.signOut();
  cachedAccessToken = null;
  safeStorageRemove(TOKEN_KEY);
  safeStorageRemove(EXPIRY_KEY);
  safeStorageRemove(SCOPES_KEY);
};
