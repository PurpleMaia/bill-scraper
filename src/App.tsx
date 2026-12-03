import React, { useState } from 'react';
import { Toaster } from 'react-hot-toast';
import { Loader2, LogOut } from 'lucide-react';
import Header from './components/Header';
import Dashboard from './components/Dashboard';
import ScraperControls from './components/ScraperControls';
import ClassifierTestPanel from './components/ClassifierTestPanel';
import Footer from './components/Footer';
import LoginScreen from './components/LoginScreen';
import { ScrapingProvider } from './context/ScrapingContext';
import { AuthProvider, useAuth } from './context/AuthContext';

function AuthenticatedApp() {
  const { user, logout } = useAuth();
  const [activeTab, setActiveTab] = useState<'dashboard' | 'bills' | 'spreadsheet' | 'controls' | 'test'>('dashboard');

  return (
    <ScrapingProvider>
      <div className="min-h-screen bg-gray-50 flex flex-col">
        <Toaster position="top-right" />
        <Header activeTab={activeTab} setActiveTab={setActiveTab} />

        <div className="bg-blue-800 text-white/80 text-sm">
          <div className="container mx-auto px-4 py-1.5 flex justify-end items-center gap-3">
            {user?.email && <span className="truncate">{user.email}</span>}
            <button
              onClick={logout}
              className="flex items-center hover:text-white transition-colors"
            >
              <LogOut className="w-4 h-4 mr-1" />
              Sign out
            </button>
          </div>
        </div>

        <main className="flex-grow container mx-auto px-4 py-6">
          {activeTab === 'dashboard' && <Dashboard />}
          {activeTab === 'controls' && <ScraperControls />}
          {activeTab === 'test' && <ClassifierTestPanel />}
        </main>

        <Footer />
      </div>
    </ScrapingProvider>
  );
}

function Gate() {
  const { user, loading } = useAuth();

  if (loading) {
    return (
      <div className="min-h-screen bg-gray-50 flex items-center justify-center">
        <Loader2 className="w-8 h-8 text-blue-900 animate-spin" />
      </div>
    );
  }

  return user ? <AuthenticatedApp /> : <LoginScreen />;
}

function App() {
  return (
    <AuthProvider>
      <Gate />
    </AuthProvider>
  );
}

export default App;