import React, { useState } from 'react';
import { FileText, Lock, LogIn } from 'lucide-react';
import { useAuth } from '../context/AuthContext';

// Base URL of the dev-bill-tracker app, for the Google OAuth login option.
const BILL_TRACKER_URL = 'https://dev-bill-tracker.purplemaia.org';

const LoginScreen: React.FC = () => {
  const { login } = useAuth();
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setSubmitting(true);
    try {
      await login(email, password);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Login failed');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="min-h-screen bg-gray-50 flex flex-col items-center justify-center px-4">
      <div className="w-full max-w-md">
        <div className="flex items-center justify-center mb-6">
          <FileText className="w-9 h-9 mr-2 text-amber-500" />
          <h1 className="text-2xl font-bold text-blue-900">Hawaii Legislature Scraper</h1>
        </div>

        <div className="bg-white rounded-xl shadow-md p-8">
          <div className="flex items-center mb-6 text-blue-900">
            <Lock className="w-5 h-5 mr-2" />
            <h2 className="text-lg font-semibold">Sign in to continue</h2>
          </div>

          <form onSubmit={handleSubmit} className="space-y-4">
            <div>
              <label htmlFor="email" className="block text-sm font-medium text-gray-700 mb-1">
                Email
              </label>
              <input
                id="email"
                type="email"
                autoComplete="email"
                required
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                className="w-full px-3 py-2 border border-gray-300 rounded-md focus:outline-none focus:ring-2 focus:ring-blue-500"
                placeholder="you@purplemaia.org"
              />
            </div>

            <div>
              <label htmlFor="password" className="block text-sm font-medium text-gray-700 mb-1">
                Password
              </label>
              <input
                id="password"
                type="password"
                autoComplete="current-password"
                required
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                className="w-full px-3 py-2 border border-gray-300 rounded-md focus:outline-none focus:ring-2 focus:ring-blue-500"
                placeholder="••••••••"
              />
            </div>

            {error && (
              <p className="text-sm text-red-600 bg-red-50 border border-red-200 rounded-md px-3 py-2">
                {error}
              </p>
            )}

            <button
              type="submit"
              disabled={submitting}
              className="w-full flex items-center justify-center bg-blue-900 hover:bg-blue-800 disabled:opacity-60 text-white font-medium px-4 py-2 rounded-md transition-colors"
            >
              <LogIn className="w-4 h-4 mr-2" />
              {submitting ? 'Signing in…' : 'Sign in'}
            </button>
          </form>

          <div className="flex items-center my-5">
            <div className="flex-grow border-t border-gray-200" />
            <span className="px-3 text-xs text-gray-400 uppercase tracking-wide">or</span>
            <div className="flex-grow border-t border-gray-200" />
          </div>

          <a
            href={`${BILL_TRACKER_URL}/api/auth/google`}
            className="w-full flex items-center justify-center border border-gray-300 hover:bg-gray-50 text-gray-700 font-medium px-4 py-2 rounded-md transition-colors"
          >
            <svg className="w-4 h-4 mr-2" viewBox="0 0 24 24" aria-hidden="true">
              <path fill="#4285F4" d="M22.56 12.25c0-.78-.07-1.53-.2-2.25H12v4.26h5.92a5.06 5.06 0 0 1-2.2 3.32v2.77h3.57c2.08-1.92 3.27-4.74 3.27-8.1z" />
              <path fill="#34A853" d="M12 23c2.97 0 5.46-.98 7.28-2.66l-3.57-2.77c-.99.66-2.26 1.06-3.71 1.06-2.86 0-5.29-1.93-6.16-4.53H2.18v2.84A11 11 0 0 0 12 23z" />
              <path fill="#FBBC05" d="M5.84 14.1a6.6 6.6 0 0 1 0-4.2V7.06H2.18a11 11 0 0 0 0 9.88l3.66-2.84z" />
              <path fill="#EA4335" d="M12 5.38c1.62 0 3.06.56 4.21 1.64l3.15-3.15C17.45 2.09 14.97 1 12 1 7.7 1 3.99 3.47 2.18 7.06l3.66 2.84C6.71 7.3 9.14 5.38 12 5.38z" />
            </svg>
            Sign in with Google
          </a>

          <p className="mt-5 text-center text-xs text-gray-400">
            Access is limited to @purplemaia.org accounts.
          </p>
        </div>
      </div>
    </div>
  );
};

export default LoginScreen;
