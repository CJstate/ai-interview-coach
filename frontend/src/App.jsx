import { useEffect, useState } from 'react'
import { BrowserRouter as Router, Routes, Route, useLocation, Navigate } from 'react-router-dom'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { LanguageProvider } from './contexts/LanguageContext'
import { ThemeProvider } from './contexts/ThemeContext'
import { FontScaleProvider } from './contexts/FontScaleContext'

import Home from './pages/Home'
import InterviewGate from './components/Interview/InterviewGate.jsx'
import Dashboard from './pages/Dashboard'
import ReportView from './pages/ReportView'
import Pricing from './pages/Pricing.jsx'
import Settings from './pages/Settings.jsx'
import Drill from './pages/Drill.jsx'
import History from './pages/History.jsx'
import Results from './pages/Results.jsx'

import AppShell from './components/layout/AppShell'
import BackendMismatchBanner from './components/BackendMismatchBanner.jsx'
import ScrollToTop from './components/ScrollToTop.jsx'
import PageTransition from './components/PageTransition.jsx'
import ToastHost from './components/ui/toast.jsx'
import { llmAPI } from './services/api'

const queryClient = new QueryClient()
const MODEL_EVENT = 'llm-active-changed'

function useActiveModel() {
  const [model, setModel] = useState('')

  useEffect(() => {
    let cancelled = false
    const load = async () => {
      try {
        const response = await llmAPI.getActive()
        if (!cancelled && response?.data) {
          setModel(response.data.model || '')
        }
      } catch {
        // StatusBar's own health dot already reports a backend outage.
      }
    }
    load()
    window.addEventListener(MODEL_EVENT, load)
    return () => {
      cancelled = true
      window.removeEventListener(MODEL_EVENT, load)
    }
  }, [])

  return model
}

function AppContent() {
  const location = useLocation()
  const activeModel = useActiveModel()
  const isInterviewPage = location.pathname.startsWith('/interview/')

  return (
    <div className="min-h-screen bg-[rgb(var(--c-bg-primary))] text-[rgb(var(--c-text-primary))]">
      <ScrollToTop />
      <BackendMismatchBanner />
      <AppShell chrome={!isInterviewPage} model={activeModel}>
        {isInterviewPage ? (
          <Routes>
            <Route path="/interview/:sessionId" element={<InterviewGate />} />
          </Routes>
        ) : (
          <PageTransition>
            <Routes>
              <Route path="/" element={<Home />} />
              <Route path="/settings" element={<Settings />} />
              <Route path="/history" element={<History />} />
              <Route path="/drill" element={<Drill key="drill" />} />
              <Route path="/open-source" element={<Pricing />} />
              <Route path="/pricing" element={<Navigate to="/open-source" replace />} />
              <Route path="/results" element={<Results />} />
              <Route path="/dashboard" element={<Dashboard />} />
              <Route path="/report/:sessionId" element={<ReportView />} />
              <Route path="*" element={<Navigate to="/" replace />} />
            </Routes>
          </PageTransition>
        )}
      </AppShell>
    </div>
  )
}

function App() {
  return (
    <ThemeProvider>
      <FontScaleProvider>
      <LanguageProvider>
        <QueryClientProvider client={queryClient}>
          <Router future={{ v7_startTransition: true, v7_relativeSplatPath: true }}>
            <AppContent />
            <ToastHost />
          </Router>
        </QueryClientProvider>
      </LanguageProvider>
      </FontScaleProvider>
    </ThemeProvider>
  )
}

export default App
