/**
 * API Service - Handles all backend communication
 */

import axios from 'axios'
import { toast } from '../components/ui/toast.jsx'
// Only the pure `translate` helper, which imports nothing but React - no cycle, and no hook
// needed for a message that is composed outside a component.
import { translate } from '../contexts/LanguageContext.jsx'

/** The page language, read from the same storage key LanguageContext writes. */
function uiLanguage() {
  try {
    return window.localStorage.getItem('aip_lang') || 'en'
  } catch {
    // Private mode / disabled storage: English, same fallback the context itself uses.
    return 'en'
  }
}

export const API_BASE_URL = import.meta.env.VITE_API_URL || 'http://localhost:8000'

const api = axios.create({
  baseURL: API_BASE_URL,
  headers: {
    'Content-Type': 'application/json',
  },
})

/*
  TRANSIENT-FAILURE RETRY.

  WHY THIS EXISTS
  ---------------
  Every screen here talks to a dev backend over the loopback interface, and a single blip -
  uvicorn's reloader restarting as a file is saved, the first request racing the server's
  startup, the laptop waking up - used to surface as `AxiosError` in red and an empty page,
  because a failed request had no second chance. Two retries with a short backoff turn
  nearly all of those into a slightly slower success.

  WHAT IS NOT RETRIED
  -------------------
  4xx. A 400/401/404/422 means the server answered and repeating the request just triples
  the noise (and for a 400 the second and third attempts are identical failures). `429` is
  the one 4xx that IS worth waiting out. Everything else retries twice at most.

  The user is told once per burst, not once per request: a page that fires three calls at
  load would otherwise stack three identical toasts on top of each other.
*/

const RETRY_LIMIT = 2
const RETRY_BACKOFF_MS = [500, 1500]

/** Fired on `window` so the status bar can show "reconnecting" without importing this. */
export const API_STATUS_EVENT = 'api-transport-status'

/** Broadcast that interview history/analytics may have changed (create, delete, complete, score). */
export const INTERVIEW_HISTORY_EVENT = 'interview-history-changed'
const INTERVIEW_HISTORY_STORAGE_KEY = 'interview_history_version'

export function notifyInterviewHistoryChanged() {
  if (typeof window === 'undefined') return
  try {
    window.dispatchEvent(new CustomEvent(INTERVIEW_HISTORY_EVENT))
  } catch { /* ignore */ }
  try {
    // Fires a `storage` event in OTHER open tabs so an open Dashboard updates immediately
    // when the user deletes history in another tab.
    window.localStorage.setItem(INTERVIEW_HISTORY_STORAGE_KEY, `${Date.now()}-${Math.random()}`)
  } catch { /* ignore */ }
}

/*
  One notice per burst, not one per request, and no counter to keep balanced.

  Retries nest (each one calls `api.request` again, which may retry again), so any scheme
  that increments on retry and decrements on exit has to balance across three or four stack
  frames - get it wrong and the flag sticks, the toast never comes back and the status bar
  says "reconnecting" for the rest of the session. A cooldown that re-arms on every retry is
  self-clearing instead: whichever way the burst ends, it is over 4s later.
*/
const RETRY_NOTICE_COOLDOWN_MS = 4000

let retrying = false
let retryNoticeTimer = null

function announce(status) {
  window.dispatchEvent(new CustomEvent(API_STATUS_EVENT, { detail: { status } }))
}

function noteRetry() {
  if (!retrying) {
    retrying = true
    announce('retrying')
    toast.info(translate('Connection unstable — reconnecting…', uiLanguage()), 2600)
  }
  clearTimeout(retryNoticeTimer)
  retryNoticeTimer = setTimeout(() => {
    retrying = false
    announce('ok')
  }, RETRY_NOTICE_COOLDOWN_MS)
}

function noteSuccess() {
  if (!retrying) return
  clearTimeout(retryNoticeTimer)
  retrying = false
  announce('ok')
}

function isRetryable(error) {
  // No response at all: connection refused, DNS failure, a CORS block, an abort/timeout.
  if (!error?.response) return true
  const status = error.response.status
  return status >= 500 || status === 429
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

api.interceptors.response.use(
  (response) => {
    noteSuccess()
    const method = (response.config?.method || '').toLowerCase()
    const url = response.config?.url || ''
    if (method && method !== 'get' && (url.includes('/api/interviews') || url.includes('/api/analysis'))) {
      notifyInterviewHistoryChanged()
    }
    return response
  },
  async (error) => {
    const config = error?.config
    if (config?.noRetry) return Promise.reject(error)
    const attempt = config?.__retryCount || 0

    if (!config || !isRetryable(error) || attempt >= RETRY_LIMIT) {
      // Out of retries (or not worth retrying): the caller gets the real error and decides
      // what to show. Rejecting unchanged is what keeps 4xx semantics intact.
      return Promise.reject(error)
    }

    config.__retryCount = attempt + 1
    noteRetry()
    await sleep(RETRY_BACKOFF_MS[attempt] ?? RETRY_BACKOFF_MS[RETRY_BACKOFF_MS.length - 1])
    // Recursive on purpose: the nested call's interceptor counts the next attempt against
    // the same config, so the limit is global to the request rather than per frame.
    return api.request(config)
  },
)

// Interview endpoints
export const interviewAPI = {
  /**
   * Start a new interview session
   */
  async startSession(data) {
    const response = await api.post('/api/interviews/start', data)
    return response.data
  },

  /**
   * Get interview session details
   */
  async getSession(sessionId) {
    const response = await api.get(`/api/interviews/${sessionId}`)
    return response.data
  },

  /**
   * List all interview sessions
   */
  async listSessions(skip = 0, limit = 10) {
    const response = await api.get('/api/interviews/', {
      params: { skip, limit }
    })
    return response.data
  },

  /**
   * Mark interview as completed
   */
  async completeSession(sessionId) {
    const response = await api.post(`/api/interviews/${sessionId}/complete`)
    return response.data
  },

  /**
   * Upload video for a session
   */
  async uploadVideo(sessionId, videoFile) {
    const formData = new FormData()
    formData.append('video', videoFile)
    
    const response = await api.post(
      `/api/interviews/${sessionId}/upload-video`,
      formData,
      {
        headers: {
          'Content-Type': 'multipart/form-data',
        },
      }
    )
    return response.data
  },

  /**
   * Delete interview session
   */
  async deleteSession(sessionId) {
    const response = await api.delete(`/api/interviews/${sessionId}`)
    return response.data
  },

  /**
   * Clear the entire history in one call.
   *
   * The trailing slash matters: the collection route is registered as `DELETE
   * /api/interviews/`, and hitting `/api/interviews` instead relies on the framework's
   * slash redirect.
   */
  async deleteAllSessions() {
    const response = await api.delete('/api/interviews/')
    return response.data
  },
}

// Analysis endpoints
export const analysisAPI = {
  /**
   * Analyze an interview session
   */
  async analyzeSession(sessionId) {
    const response = await api.post('/api/analysis/analyze', { session_id: sessionId })
    return response.data
  },

  /**
   * Get real-time metrics
   */
  async getRealTimeMetrics(sessionId) {
    const response = await api.get(`/api/analysis/real-time/${sessionId}`)
    return response.data
  },
}

// Report endpoints
export const reportAPI = {
  /**
   * Get detailed report
   */
  async getReport(sessionId) {
    const response = await api.get(`/api/reports/${sessionId}`)
    return response.data
  },

  /**
   * Download PDF report
   */
  async downloadPDF(sessionId) {
    const response = await api.get(`/api/reports/${sessionId}/pdf`, {
      responseType: 'blob',
    })
    return response.data
  },

  /**
   * Get progress summary
   */
  async getProgressSummary() {
    const response = await api.get('/api/reports/progress/summary')
    return response.data
  },
}

// Health check
export const healthCheck = async () => {
  const response = await api.get('/api/health')
  return response.data
}

// LLM provider management
export const llmAPI = {
  listProviders: () => api.get('/api/llm/providers'),
  configureProvider: (id, data) => api.post(`/api/llm/providers/${id}/configure`, data),
  createCustomProvider: (data) => api.post('/api/llm/custom-providers', data),
  deleteCustomProvider: (id) => api.delete(`/api/llm/custom-providers/${id}`),
  clearProviderKey: (id) => api.delete(`/api/llm/providers/${id}/key`),
  listModels: (id) => api.get(`/api/llm/providers/${id}/models`, { timeout: 8000, noRetry: true }),
  refreshModels: (id) => api.post(`/api/llm/providers/${id}/models/refresh`, undefined, { timeout: 8000, noRetry: true }),
  testModel: (data) => api.post('/api/llm/test', data),
  setActive: (data) => api.post('/api/llm/active', data),
  getActive: () => api.get('/api/llm/active'),
  health: () => api.get('/api/llm/health'),
  setActiveWithVision: (data) => api.post('/api/llm/active', data),
}

export default api
