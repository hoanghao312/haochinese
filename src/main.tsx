

import React, { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import App from './App.tsx';
import './index.css';
import { googleSignIn, logout, initAuth, getAccessToken } from './utils/auth.ts';

class RootErrorBoundary extends React.Component<
  { children: React.ReactNode },
  { error: Error | null }
> {
  constructor(props: { children: React.ReactNode }) {
    super(props);
    this.state = { error: null };
  }

  static getDerivedStateFromError(error: Error) {
    return { error };
  }

  componentDidCatch(error: Error, info: React.ErrorInfo) {
    console.error('App render error:', error, info);
  }

  render() {
    if (this.state.error) {
      return (
        <div className="min-h-[100dvh] bg-slate-50 text-slate-800 flex items-center justify-center p-4">
          <div className="max-w-md w-full bg-white border border-rose-200 rounded-2xl shadow-sm p-5 space-y-3 text-center">
            <h2 className="text-base font-bold text-rose-700">Đã xảy ra lỗi hiển thị</h2>
            <p className="text-xs text-slate-600 break-words bg-slate-50 border border-slate-200 rounded-xl p-2.5 text-left font-mono">
              {this.state.error.message || String(this.state.error)}
            </p>
            <button
              type="button"
              onClick={() => window.location.reload()}
              className="px-4 py-2 rounded-xl bg-indigo-600 hover:bg-indigo-700 text-white text-sm font-semibold cursor-pointer"
            >
              Tải lại trang
            </button>
          </div>
        </div>
      );
    }
    return this.props.children;
  }
}

// We store the token in this property directly.
window.googleAuth = {
  token: null,
  signIn: async (scopes: string[]) => {
    const result = await googleSignIn(scopes);
    if (result) {
      window.googleAuth!.token = result.accessToken;
    }
  },
  signOut: async () => {
    await logout();
    window.googleAuth!.token = null;
  }
};



// Ensure token is populated immediately if cached
getAccessToken().then(token => {
  if (token) {
    window.googleAuth!.token = token;
  }
});

// Initialize auth state
initAuth(
  (user, token) => {
    window.googleAuth!.token = token;
  },
  () => {
    window.googleAuth!.token = null;
  }
);

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <RootErrorBoundary>
      <App />
    </RootErrorBoundary>
  </StrictMode>,
);
