import { useState, useEffect, useRef, useCallback, useMemo } from 'react'
import {
  Check, X, RefreshCw, Search, ExternalLink,
  Eye, EyeOff, Loader2, AlertTriangle, ChevronDown,
  Globe, AudioLines, Server, ShieldCheck, Trash2, CheckCircle2, Type,
} from 'lucide-react'
import { API_BASE_URL, llmAPI } from '../services/api'
import Skeleton from '../components/ui/Skeleton'
import VoiceSettings from '../components/VoiceSettings'
import ProviderIcon from '../components/ProviderIcon'
import { useLanguage, INTERFACE_LANGUAGES, SPEECH_LANGUAGES } from '../contexts/LanguageContext'
import { useFontScale, FONT_SCALES } from '../contexts/FontScaleContext'

const ERROR_HINTS = {
  auth: 'API key rejected. Check that your key is valid and active.',
  network: 'Cannot reach provider endpoint. Check Base URL and local/network access.',
  timeout: 'Provider timed out or rate-limited. Retry shortly.',
  model_not_found: 'Model ID not found on this provider. Try typing or picking another model.',
  unknown: 'Unexpected error. See provider response below.',
}



function Segmented({ options, value, onChange, ariaLabel }) {
  return (
    <div
      role="group"
      aria-label={ariaLabel}
      className="inline-flex items-center rounded-md border border-[rgb(var(--c-border))]/14 bg-[rgb(var(--c-bg-primary))] p-0.5"
    >
      {options.map((opt) => {
        const active = value === opt.code
        return (
          <button
            key={opt.code}
            type="button"
            onClick={() => onChange(opt.code)}
            aria-pressed={active}
            className={`inline-flex h-7 min-w-[76px] items-center justify-center whitespace-nowrap rounded px-3 py-1 text-center text-[12px] font-medium transition-colors ${
              active
                ? 'bg-[rgb(var(--c-primary))] text-white'
                : 'text-[rgb(var(--c-text-secondary))] hover:text-[rgb(var(--c-text-primary))]'
            }`}
          >
            {opt.label}
          </button>
        )
      })}
    </div>
  )
}

export default function Settings() {  const { t, lang, setLang, speechLang, changeSpeechLang } = useLanguage()
  const { scale: fontScale, setScale: setFontScale } = useFontScale()
  const [providers, setProviders] = useState([])
  const [active, setActive] = useState({ provider: '', model: '', vision_model: '', base_url: '', key_configured: false })
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState(null)
  const [selectedId, setSelectedId] = useState(null)
  const [banner, setBanner] = useState(null)
  const [providerSearch, setProviderSearch] = useState('')
  const [showVoice, setShowVoice] = useState(true)
  const orderRef = useRef([])

  const refresh = useCallback(async (keepSelection = true) => {
    try {
      setLoadError(null)
      const [list, current] = await Promise.all([llmAPI.listProviders(), llmAPI.getActive()])
      const raw = list.data.providers || []
      // Keep a fixed ordering for the lifetime of the page so clicking/refreshing a provider
      // never reshuffles the left list under the cursor. Custom endpoints sit at the bottom.
      const known = new Set(orderRef.current)
      const ordered = [
        ...orderRef.current
          .map((id) => raw.find((r) => r.id === id))
          .filter(Boolean),
        ...raw
          .filter((r) => !known.has(r.id))
          .sort((a, b) => Number(Boolean(a.is_custom)) - Number(Boolean(b.is_custom))),
      ]
      orderRef.current = ordered.map((p) => p.id)
      const rows = ordered
      const act = current.data || {}
      setProviders(rows)
      setActive(act)
      setSelectedId((prev) => {
        if (keepSelection && prev && rows.some((p) => p.id === prev)) return prev
        return act.provider || rows[0]?.id || null
      })
    } catch (error) {
      console.error('[llm] failed to load providers:', error)
      const status = error?.response?.status
      const detail = error?.response?.data?.detail
      setLoadError(
        status
          ? `Backend answered ${status}${detail ? `: ${detail}` : ''}.`
          : `No response from ${API_BASE_URL}. Check that the backend is running.`,
      )
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    refresh(false)
  }, [refresh])

  // Auto-dismiss success banners after 4s.
  useEffect(() => {
    if (!banner) return undefined
    const id = setTimeout(() => setBanner(null), 4000)
    return () => clearTimeout(id)
  }, [banner])

  const filteredProviders = useMemo(() => {
    const q = providerSearch.trim().toLowerCase()
    return providers.filter((p) => {
      if (!q) return true
      return (
        p.label.toLowerCase().includes(q) ||
        p.id.toLowerCase().includes(q) ||
        (p.base_url || '').toLowerCase().includes(q)
      )
    })
  }, [providers, providerSearch])

  const selectedProvider = providers.find((p) => p.id === selectedId) || null
  const activeProviderLabel = active.provider_label || providers.find((p) => p.id === active.provider)?.label || active.provider

  const handleSelectProvider = (id, clearSearch = false) => {
    if (clearSearch) setProviderSearch('')
    setSelectedId(id)
  }

  if (loading) {
    return (
      <div className="mx-auto max-w-[1440px] px-4 py-4 sm:px-5">
        <Skeleton className="mb-3 h-7 w-56" />
        <Skeleton className="mb-3 h-14 w-full" />
        <div className="grid gap-3 lg:grid-cols-12">
          <Skeleton className="h-[520px] lg:col-span-4" />
          <Skeleton className="h-[520px] lg:col-span-8" />
        </div>
      </div>
    )
  }

  return (
    <div className="mx-auto max-w-[1440px] px-4 py-4 sm:px-5">
      {/* Header */}
      <div className="mb-3">
        <h1 className="text-[19px] font-semibold tracking-tight text-[rgb(var(--c-text-primary))]">
          {t('Model & Provider Settings')}
        </h1>
        <p className="mt-0.5 text-[12px] text-[rgb(var(--c-text-muted))]">
          {t('Pick a provider on the left, configure credentials and models on the right.')}
        </p>
      </div>

      {/* Active model strip */}
      <section className="cyber-panel mb-3 flex flex-wrap items-center justify-between gap-3 px-3.5 py-2.5">
        <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1">
          <span className="flex items-center gap-1.5 rounded bg-[rgb(var(--c-primary))]/12 px-2 py-0.5 text-[11px] font-semibold text-[rgb(var(--c-primary))]">
            <span className="h-1.5 w-1.5 rounded-full bg-[rgb(var(--c-primary))]" />
            Active
          </span>
          <span className="text-[13px] font-semibold text-[rgb(var(--c-text-primary))]">
            {activeProviderLabel || 'Not configured'}
          </span>
          <span className="font-mono text-[12px] text-[rgb(var(--c-primary))]">{active.model || '—'}</span>
          {active.vision_model && (
            <span className="font-mono text-[11px] text-[rgb(var(--c-text-muted))]">vision: {active.vision_model}</span>
          )}
          <span className={`text-[11px] ${active.key_configured ? 'text-[rgb(var(--c-success))]' : 'text-[rgb(var(--c-warning))]'}`}>
            {active.key_configured
              ? active.requires_key === false
                ? `· ${t('local / key-optional')}`
                : `· ${t('key configured')}`
              : `· ${t('no API key')}`}
          </span>
        </div>
        {active.provider && (
          <button
            type="button"
            onClick={() => handleSelectProvider(active.provider, true)}
            className="w-[140px] shrink-0 text-right text-[11.5px] font-medium text-[rgb(var(--c-primary))] hover:underline"
          >
            {t('Edit active provider →')}
          </button>
        )}
      </section>

      {loadError && (
        <div className="mb-3 flex items-center gap-3 rounded-md border border-red-500/30 bg-red-500/10 px-3 py-2 text-xs text-[rgb(var(--c-danger))]">
          <AlertTriangle size={14} className="shrink-0" />
          <span className="min-w-0 break-words">{loadError}</span>
          <button type="button" onClick={() => refresh()} className="ml-auto shrink-0 underline">
            {t('Retry')}
          </button>
        </div>
      )}

      {banner && (
        <div className="mb-3 flex items-center gap-2 rounded-md border border-[rgb(var(--c-success))]/30 bg-[rgb(var(--c-success))]/10 px-3 py-2 text-xs text-[rgb(var(--c-text-primary))]">
          <CheckCircle2 size={14} className="shrink-0 text-[rgb(var(--c-success))]" />
          <span className="min-w-0 break-words">{banner}</span>
          <button type="button" onClick={() => setBanner(null)} className="ml-auto text-[rgb(var(--c-text-muted))] hover:text-[rgb(var(--c-text-primary))]">
            <X size={14} />
          </button>
        </div>
      )}

      {/* Master-detail */}
      <div className="grid grid-cols-1 gap-3 lg:grid-cols-12">
        {/* Provider list */}
        <aside className="cyber-panel flex flex-col overflow-hidden lg:col-span-4 xl:col-span-3">
          <div className="space-y-2 border-b border-[rgb(var(--c-border))]/10 p-2.5">
            <div className="relative">
              <Search size={13} className="absolute left-2.5 top-1/2 -translate-y-1/2 text-[rgb(var(--c-text-muted))]" />
              <input
                value={providerSearch}
                onChange={(e) => setProviderSearch(e.target.value)}
                placeholder={t('Filter providers…')}
                className="h-8 w-full rounded-md border border-[rgb(var(--c-border))]/14 bg-[rgb(var(--c-bg-primary))] pl-8 pr-2.5 text-xs outline-none focus:border-[rgb(var(--c-primary))]/60"
              />
            </div>

          </div>

          <ul className="h-[300px] divide-y divide-[rgb(var(--c-border))]/[0.06] overflow-y-auto lg:h-[528px]">
            {filteredProviders.map((p) => {
              const isSelected = p.id === selectedId
              const isActive = p.id === active.provider
              return (
                <li key={p.id}>
                  <button
                    type="button"
                    onClick={() => handleSelectProvider(p.id)}
                    className={`flex w-full items-center gap-2.5 px-3 py-2.5 text-left transition-colors ${
                      isSelected
                        ? 'bg-[rgb(var(--c-primary))]/12'
                        : 'hover:bg-[rgb(var(--c-text-primary))]/[0.03]'
                    }`}
                  >
                    <span className="flex h-[24px] w-[24px] shrink-0 items-center justify-center">
                      <ProviderIcon provider={p} size={22} />
                    </span>
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-1.5">
                        <span className={`truncate text-[13px] font-medium ${isSelected ? 'text-[rgb(var(--c-primary))]' : 'text-[rgb(var(--c-text-primary))]'}`}>
                          {p.label}
                        </span>
                        {p.is_custom && (
                          <span className="shrink-0 rounded border border-[rgb(var(--c-primary))]/35 bg-[rgb(var(--c-primary))]/10 px-1.5 py-px text-[10px] font-medium text-[rgb(var(--c-primary))]">
                            {t('Custom')}
                          </span>
                        )}
                        {isActive && (
                          <span className="shrink-0 rounded bg-[rgb(var(--c-primary))] px-1.5 py-px text-[9px] font-bold text-white">
                            ON
                          </span>
                        )}
                      </div>
                      <div className="mt-0.5 truncate font-mono text-[10.5px] text-[rgb(var(--c-text-muted))]">
                        {p.base_url || p.id}
                      </div>
                    </div>
                    <span
                      title={p.configured ? 'Configured' : 'Needs key / setup'}
                      className={`h-2 w-2 shrink-0 rounded-full ${
                        p.configured ? 'bg-[rgb(var(--c-success))]' : 'bg-[rgb(var(--c-border))]/30'
                      }`}
                    />
                  </button>
                </li>
              )
            })}
            {!filteredProviders.length && (
              <li className="px-3 py-6 text-center text-xs text-[rgb(var(--c-text-muted))]">{t('No providers match.')}</li>
            )}
          </ul>
        </aside>

        {/* Detail panel */}
        <div className="min-w-0 lg:col-span-8 xl:col-span-9">
          {selectedProvider ? (
            <ProviderDetail
              key={selectedProvider.id}
              provider={selectedProvider}
              active={active}
              onChanged={() => refresh(true)}
              onBanner={setBanner}
            />
          ) : (
            <div className="cyber-panel p-8 text-center text-sm text-[rgb(var(--c-text-muted))]">
              {t('Select a provider from the list to configure it.')}
            </div>
          )}
        </div>
      </div>

      {/* Language & appearance — single horizontal row */}
      <section className="cyber-panel mt-3 grid grid-cols-1 gap-4 p-4 md:grid-cols-3 md:gap-6">
        <div className="flex flex-wrap items-center justify-between gap-3 md:h-[115px] md:flex-col md:items-start md:justify-between md:flex-nowrap">
          <div>
            <div className="flex items-center gap-2 text-[14px] font-semibold text-[rgb(var(--c-text-primary))]">
              <Globe size={16} className="text-[rgb(var(--c-primary))]" />
              {t('Interface language')}
            </div>
            <p className="mt-1 min-h-[36px] text-[12px] text-[rgb(var(--c-text-muted))]">{t('Menus, buttons and report labels')}</p>
          </div>
          <Segmented ariaLabel="Interface language" options={INTERFACE_LANGUAGES} value={lang} onChange={setLang} />
        </div>

        <div className="flex flex-wrap items-center justify-between gap-3 border-t border-[rgb(var(--c-border))]/10 pt-4 md:h-[115px] md:flex-col md:flex-nowrap md:items-start md:justify-between md:border-l md:border-t-0 md:pl-6 md:pt-0">
          <div>
            <div className="flex min-h-[24px] items-center gap-2 text-[14px] font-semibold text-[rgb(var(--c-text-primary))]">{t('Spoken interview')}</div>
            <p className="mt-1 min-h-[36px] text-[12px] text-[rgb(var(--c-text-muted))]">{t('Questions, TTS voice and transcript language')}</p>
          </div>
          <Segmented ariaLabel="Speech language" options={SPEECH_LANGUAGES} value={speechLang} onChange={changeSpeechLang} />
        </div>

        <div className="flex flex-wrap items-center justify-between gap-3 border-t border-[rgb(var(--c-border))]/10 pt-4 md:h-[115px] md:flex-col md:flex-nowrap md:items-start md:justify-between md:border-l md:border-t-0 md:pl-6 md:pt-0">
          <div>
            <div className="flex items-center gap-2 text-[14px] font-semibold text-[rgb(var(--c-text-primary))]">
              <Type size={16} className="text-[rgb(var(--c-primary))]" />
              {t('Font size')}
            </div>
            <p className="mt-1 min-h-[36px] text-[12px] text-[rgb(var(--c-text-muted))]">{t('Adjust overall interface scale')}</p>
          </div>
          <div role="group" aria-label="Font size" className="inline-flex items-center rounded-lg border border-[rgb(var(--c-border))]/14 bg-[rgb(var(--c-bg-primary))] p-0.5">
            {FONT_SCALES.map((opt, idx) => {
              const activeScale = fontScale === opt.value
              const labels = ['A', 'A', 'A', 'A']
              const sizes = ['text-[12px]', 'text-[14px]', 'text-[16px]', 'text-[18px]']
              return (
                <button
                  key={opt.value}
                  type="button"
                  onClick={() => setFontScale(opt.value)}
                  aria-pressed={activeScale}
                  title={t(opt.label)}
                  className={`flex h-8 min-w-[34px] items-center justify-center rounded-md px-2 font-semibold transition-colors ${
                    activeScale
                      ? 'bg-[rgb(var(--c-primary))] text-white'
                      : 'text-[rgb(var(--c-text-secondary))] hover:text-[rgb(var(--c-text-primary))]'
                  } ${sizes[idx]} ${labels[idx] ? '' : ''}`}
                >
                  A
                </button>
              )
            })}
          </div>
        </div>
      </section>

      {/* Interviewer voice & TTS engine — full width, expanded by default so nothing beside it shifts */}
      <section className="cyber-panel mt-3 overflow-hidden">
        <button
          type="button"
          onClick={() => setShowVoice((v) => !v)}
          aria-expanded={showVoice}
          className="flex w-full items-center justify-between px-4 py-3.5 text-left transition-colors hover:bg-[rgb(var(--c-text-primary))]/[0.02]"
        >
          <span className="flex items-center gap-2.5 text-[15px] font-semibold text-[rgb(var(--c-text-primary))]">
            <AudioLines size={18} className="text-[rgb(var(--c-primary))]" />
            {t('Interviewer voice & TTS engine')}
          </span>
          <span className="flex items-center gap-2 text-[12px] text-[rgb(var(--c-text-muted))]">
            {showVoice ? t('Collapse') : t('Expand voice options')}
            <ChevronDown size={15} className={`transition-transform ${showVoice ? 'rotate-180' : ''}`} />
          </span>
        </button>
        {showVoice && (
          <div className="border-t border-[rgb(var(--c-border))]/10 px-4 pb-4 pt-3.5">
            <VoiceSettings />
          </div>
        )}
      </section>

      {/* Privacy note — single compact line */}
      <p className="mt-3 flex items-center gap-2 px-1 text-[11px] text-[rgb(var(--c-text-muted))]">
        <ShieldCheck size={13} className="shrink-0 text-[rgb(var(--c-success))]" />
        API keys are stored locally in <code className="font-mono">backend/data/llm_config.json</code> and never echoed back to the browser.
      </p>
    </div>
  )
}

/* ------------------------------------------------------------------ */

// In-memory cache for the lifetime of the session so switching back to a provider is instant.
const modelListCache = new Map()

/**
 * Shared searchable model selector used by both Text model and Vision model.
 * Supports direct typing, filter search, click-to-pick and (optionally) a "follow default" row.
 */
function ModelPicker({ id, value, onChange, models, loading, placeholder, allowFollow = false, followLabel = '' }) {
  const { t, lang } = useLanguage()
  const [filter, setFilter] = useState('')

  const filteredModels = useMemo(() => {
    const q = filter.trim().toLowerCase()
    return models.filter((m) => !q || m.toLowerCase().includes(q))
  }, [models, filter])

  const orderedModels = value && filteredModels.includes(value)
    ? [value, ...filteredModels.filter((m) => m !== value)]
    : filteredModels
  const shownModels = orderedModels.slice(0, 60)
  const showFollow = allowFollow && (!filter.trim() || followLabel.toLowerCase().includes(filter.trim().toLowerCase()))

  return (
    <div>
      <div className="flex gap-1.5">
        <input
          id={id}
          list={`${id}-datalist`}
          value={value}
          onChange={(e) => onChange(e.target.value)}
          placeholder={placeholder}
          spellCheck={false}
          autoComplete="off"
          className="h-9 min-w-0 flex-1 rounded-md border border-[rgb(var(--c-border))]/18 bg-[rgb(var(--c-bg-primary))] px-2.5 font-mono text-xs text-[rgb(var(--c-text-primary))] outline-none focus:border-[rgb(var(--c-primary))]/70"
        />
        {value && (
          <button
            type="button"
            onClick={() => onChange('')}
            title={allowFollow ? followLabel : t('Clear')}
            aria-label={allowFollow ? followLabel : t('Clear')}
            className="grid h-9 w-9 shrink-0 place-items-center rounded-md border border-[rgb(var(--c-border))]/15 text-[rgb(var(--c-text-muted))] hover:text-[rgb(var(--c-text-primary))]"
          >
            <X size={13} />
          </button>
        )}
      </div>
      <datalist id={`${id}-datalist`}>
        {models.map((m) => (
          <option key={m} value={m} />
        ))}
      </datalist>

      <div className="mt-2 rounded-md border border-[rgb(var(--c-border))]/12 bg-[rgb(var(--c-bg-primary))]/70">
        <div className="relative border-b border-[rgb(var(--c-border))]/10 p-1.5">
          <Search size={11} className="pointer-events-none absolute left-3.5 top-1/2 -translate-y-1/2 text-[rgb(var(--c-text-muted))]" />
          <input
            value={filter}
            onChange={(e) => setFilter(e.target.value)}
            placeholder={t('Search models…')}
            aria-label={t('Search models…')}
            className="h-7 w-full rounded bg-[rgb(var(--c-bg-secondary))] pl-7 pr-2 text-[11px] text-[rgb(var(--c-text-primary))] outline-none focus:ring-1 focus:ring-[rgb(var(--c-primary))]/50"
          />
        </div>
        <div className="max-h-[164px] overflow-y-auto p-1">
          {showFollow && (
            <button
              type="button"
              onClick={() => onChange('')}
              className={`flex w-full items-center justify-between gap-2 rounded px-2 py-1 text-left text-[11px] transition-colors ${
                !value
                  ? 'bg-[rgb(var(--c-primary))]/15 font-semibold text-[rgb(var(--c-primary))]'
                  : 'text-[rgb(var(--c-text-secondary))] hover:bg-[rgb(var(--c-text-primary))]/[0.04] hover:text-[rgb(var(--c-text-primary))]'
              }`}
            >
              <span className="truncate">{followLabel}</span>
              {!value && <Check size={11} className="shrink-0" />}
            </button>
          )}
          {shownModels.length ? (
            shownModels.map((m) => {
              const picked = value === m
              return (
                <button
                  key={m}
                  type="button"
                  onClick={() => onChange(m)}
                  className={`flex w-full items-center justify-between gap-2 rounded px-2 py-1 text-left font-mono text-[11px] transition-colors ${
                    picked
                      ? 'bg-[rgb(var(--c-primary))]/15 font-semibold text-[rgb(var(--c-primary))]'
                      : 'text-[rgb(var(--c-text-secondary))] hover:bg-[rgb(var(--c-text-primary))]/[0.04] hover:text-[rgb(var(--c-text-primary))]'
                  }`}
                >
                  <span className="truncate">{m}</span>
                  {picked && <Check size={11} className="shrink-0" />}
                </button>
              )
            })
          ) : (
            !showFollow && (
              <p className="px-2 py-2 text-[11px] text-[rgb(var(--c-text-muted))]">
                {loading ? t('Fetching models…') : models.length ? t('No matching model — type a model ID above.') : t('No list available — type the model ID above.')}
              </p>
            )
          )}
        </div>
        {models.length > 0 && (
          <div className="border-t border-[rgb(var(--c-border))]/10 px-2 py-1 font-mono text-[10px] text-[rgb(var(--c-text-muted))]">
            {filter.trim() ? `${filteredModels.length} / ${models.length}` : `${models.length}`} {lang === 'zh' ? '个模型' : 'models'}
            {filteredModels.length > 60 ? ' (showing first 60)' : ''}
          </div>
        )}
      </div>
    </div>
  )
}

function ProviderDetail({ provider, active, onChanged, onBanner }) {
  const { t } = useLanguage()
  const isActive = provider.id === active.provider
  const [apiKey, setApiKey] = useState('')
  const [showKey, setShowKey] = useState(false)
  const [baseUrl, setBaseUrl] = useState(provider.base_url || '')
  const [models, setModels] = useState(() => {
    const cached = modelListCache.get(provider.id)
    if (cached) return cached
    return provider.models?.length ? provider.models : provider.default_models || []
  })
  const [modelSource, setModelSource] = useState(() => (models.length ? 'defaults / cache' : ''))
  const [textModel, setTextModel] = useState(
    isActive && active.model ? active.model : provider.default_models?.[0] || '',
  )
  const [visionModel, setVisionModel] = useState(isActive ? active.vision_model || '' : '')
  const [modelsLoading, setModelsLoading] = useState(false)
  const [busy, setBusy] = useState('')
  const [result, setResult] = useState(null)
  const keyInputRef = useRef(null)

  // Model discovery runs quietly in the background and NEVER blocks the detail form or action buttons.
  const fetchModels = useCallback(async (force) => {
    if (!force && modelListCache.has(provider.id)) return
    setModelsLoading(true)
    try {
      const { data } = force
        ? await llmAPI.refreshModels(provider.id)
        : await llmAPI.listModels(provider.id)
      const fetched = data.models || []
      modelListCache.set(provider.id, fetched)
      setModels(fetched)
      setModelSource(data.source || '')
      setTextModel((prev) => prev || fetched[0] || '')
    } catch (error) {
      if (force) {
        setResult({ success: false, error_type: 'network', error: String(error.message || error) })
      }
    } finally {
      setModelsLoading(false)
    }
  }, [provider.id])

  useEffect(() => {
    fetchModels(false)
  }, [fetchModels])

  const persistCredentials = async () => {
    const payload = { base_url: baseUrl }
    if (apiKey.trim()) payload.api_key = apiKey.trim()
    const customText = textModel.trim()
    if (customText && models.length && !models.includes(customText)) {
      payload.models = [customText, ...models]
    }
    await llmAPI.configureProvider(provider.id, payload)
    setApiKey('')
  }

  const saveConfig = async () => {
    setBusy('save')
    setResult(null)
    try {
      await persistCredentials()
      await llmAPI.setActiveWithVision({
        provider: provider.id,
        model: textModel.trim() || undefined,
        vision_model: visionModel.trim(),
      })
      window.dispatchEvent(new Event('llm-active-changed'))
      onBanner(`${provider.label} saved and activated: ${textModel.trim() || 'default model'}.`)
      onChanged()
    } catch (error) {
      console.error('[llm] save failed:', error)
      setResult({
        success: false,
        error_type: 'network',
        error: error?.response?.data?.detail || String(error.message || error),
      })
    } finally {
      setBusy('')
    }
  }

  const saveOnly = async () => {
    setBusy('saveOnly')
    setResult(null)
    try {
      await persistCredentials()
      onBanner(`${provider.label} credentials saved.`)
      onChanged()
    } catch (error) {
      setResult({
        success: false,
        error_type: 'network',
        error: error?.response?.data?.detail || String(error.message || error),
      })
    } finally {
      setBusy('')
    }
  }

  const test = async () => {
    setBusy('test')
    setResult(null)
    try {
      const { data } = await llmAPI.testModel({
        provider: provider.id,
        model: textModel.trim() || undefined,
        base_url: baseUrl || undefined,
        api_key: apiKey || undefined,
      })
      setResult(data)
    } catch (error) {
      console.error('[llm] test failed:', error)
      setResult({ success: false, error_type: 'network', error: String(error.message || error) })
    } finally {
      setBusy('')
    }
  }

  const clearKey = async () => {
    setBusy('clear')
    try {
      await llmAPI.clearProviderKey(provider.id)
      onBanner(`${provider.label} key cleared.`)
      onChanged()
    } catch (error) {
      setResult({ success: false, error_type: 'network', error: String(error.message || error) })
    } finally {
      setBusy('')
    }
  }

  const removeCustom = async () => {
    setBusy('delete')
    try {
      await llmAPI.deleteCustomProvider(provider.id)
      onBanner(`${provider.label} deleted.`)
      onChanged()
    } catch (error) {
      setResult({ success: false, error_type: 'network', error: String(error.message || error) })
    } finally {
      setBusy('')
    }
  }

  const keyMissing = provider.requires_key !== false && !provider.has_stored_key && !apiKey.trim()

  return (
    <section className="cyber-panel flex min-h-[520px] flex-col p-4 sm:p-5">
      {/* Panel header */}
      <div className="mb-4 flex flex-wrap items-start justify-between gap-3 border-b border-[rgb(var(--c-border))]/10 pb-3.5">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <Server size={16} className="text-[rgb(var(--c-primary))]" />
            <h2 className="text-[16px] font-semibold text-[rgb(var(--c-text-primary))]">{provider.label}</h2>
            {isActive && (
              <span className="rounded bg-[rgb(var(--c-primary))] px-2 py-0.5 text-[10px] font-semibold text-white">{t('Current')}</span>
            )}
            {provider.requires_key === false && (
              <span className="rounded border border-[rgb(var(--c-border))]/15 px-2 py-0.5 text-[10.5px] text-[rgb(var(--c-text-muted))]">
                {t('Key optional')}
              </span>
            )}
            {provider.configured && (
              <span className="flex items-center gap-1 text-[11px] text-[rgb(var(--c-success))]">
                <Check size={11} /> Ready
              </span>
            )}
          </div>
          {provider.key_env && (
            <p className="mt-1 text-[11px] text-[rgb(var(--c-text-muted))]">
              Environment fallback: <code className="font-mono">{provider.key_env}</code>
            </p>
          )}
        </div>

        {provider.docs_url && (
          <a
            href={provider.docs_url}
            target="_blank"
            rel="noreferrer"
            className="inline-flex items-center gap-1 text-[11.5px] text-[rgb(var(--c-primary))] hover:underline"
          >
            {t('Get API key / Docs')} <ExternalLink size={11} />
          </a>
        )}
      </div>

      {/* Credentials */}
      <div className="grid grid-cols-1 gap-3.5 md:grid-cols-2">
        <div>
          <label htmlFor="detail-api-key" className="mb-1.5 block text-[12px] font-medium text-[rgb(var(--c-text-primary))]">
            API Key
            {provider.key_prefix && (
              <span className="ml-1.5 font-mono text-[11px] font-normal text-[rgb(var(--c-text-muted))]">({provider.key_prefix}…)</span>
            )}
          </label>
          <div className="flex gap-1.5">
            <input
              id="detail-api-key"
              ref={keyInputRef}
              type={showKey ? 'text' : 'password'}
              value={apiKey}
              onChange={(e) => setApiKey(e.target.value)}
              placeholder={
                provider.has_stored_key
                  ? t('•••••••• stored — paste new key to replace')
                  : provider.requires_key === false
                    ? t('Optional for local endpoints')
                    : t('Paste your API key')
              }
              autoComplete="off"
              spellCheck={false}
              className="h-9 min-w-0 flex-1 rounded-md border border-[rgb(var(--c-border))]/18 bg-[rgb(var(--c-bg-primary))] px-2.5 font-mono text-xs text-[rgb(var(--c-text-primary))] outline-none focus:border-[rgb(var(--c-primary))]/70"
            />
            <button
              type="button"
              onClick={() => setShowKey((v) => !v)}
              aria-label={showKey ? 'Hide key' : 'Show key'}
              className="grid h-9 w-9 shrink-0 place-items-center rounded-md border border-[rgb(var(--c-border))]/15 text-[rgb(var(--c-text-secondary))] hover:text-[rgb(var(--c-text-primary))]"
            >
              {showKey ? <EyeOff size={14} /> : <Eye size={14} />}
            </button>
          </div>
          {keyMissing && (
            <p className="mt-1.5 text-[11px] text-[rgb(var(--c-warning))]">
              {t('This provider needs an API key before its models will respond.')}
            </p>
          )}
        </div>

        <div>
          <label htmlFor="detail-base-url" className="mb-1.5 block text-[12px] font-medium text-[rgb(var(--c-text-primary))]">
            Base URL
          </label>
          <input
            id="detail-base-url"
            type="text"
            value={baseUrl}
            onChange={(e) => setBaseUrl(e.target.value)}
            placeholder="https://api.example.com/v1"
            spellCheck={false}
            className="h-9 w-full rounded-md border border-[rgb(var(--c-border))]/18 bg-[rgb(var(--c-bg-primary))] px-2.5 font-mono text-xs text-[rgb(var(--c-text-primary))] outline-none focus:border-[rgb(var(--c-primary))]/70"
          />
        </div>
      </div>

      {/* Models */}
      <div className="mt-4 flex flex-wrap items-center justify-between gap-2 border-t border-[rgb(var(--c-border))]/10 pt-4">
        <div className="text-[11.5px] text-[rgb(var(--c-text-muted))]">
          {t('Available models')}: <span className="font-mono text-[rgb(var(--c-text-secondary))]">{models.length}</span>
          {modelSource && <span className="ml-1.5 font-mono text-[10.5px]">· {modelSource}</span>}
          {modelsLoading && <span className="ml-2 text-[11px] text-[rgb(var(--c-primary))]">{t('Fetching models…')}</span>}
        </div>
        <button
          type="button"
          onClick={() => fetchModels(true)}
          disabled={modelsLoading}
          className="flex items-center gap-1 text-[11px] text-[rgb(var(--c-text-muted))] hover:text-[rgb(var(--c-primary))] disabled:opacity-60"
        >
          <RefreshCw size={11} className={modelsLoading ? 'animate-spin' : ''} />
          {modelsLoading ? t('Loading…') : t('Refresh list')}
        </button>
      </div>

      <div className="mt-2.5 grid grid-cols-1 items-start gap-4 md:grid-cols-2">
        <div className="min-w-0">
          <label htmlFor="detail-text-model" className="mb-1.5 block text-[12px] font-medium text-[rgb(var(--c-text-primary))]">
            Text model <span className="font-normal text-[rgb(var(--c-text-muted))]">{t('(questions & grading)')}</span>
          </label>
          <ModelPicker
            id="detail-text-model"
            value={textModel}
            onChange={setTextModel}
            models={models}
            loading={modelsLoading}
            placeholder={t('Type or pick a model ID')}
          />
        </div>

        <div className="min-w-0">
          <label htmlFor="detail-vision-model" className="mb-1.5 block text-[12px] font-medium text-[rgb(var(--c-text-primary))]">
            Vision model <span className="font-normal text-[rgb(var(--c-text-muted))]">{t('(optional — local MediaPipe always runs)')}</span>
          </label>
          <ModelPicker
            id="detail-vision-model"
            value={visionModel}
            onChange={setVisionModel}
            models={models}
            loading={modelsLoading}
            placeholder={t('Type or pick a vision model ID')}
            allowFollow
            followLabel={t('Follow text model (default)')}
          />
          <p className="mt-2 min-h-[60px] text-[11px] leading-relaxed text-[rgb(var(--c-text-muted))]">
            {t('Eye contact, head pose and facial metrics are computed on-device with MediaPipe. A multimodal model is only used if your provider flow calls one for visual question context.')}
          </p>
        </div>
      </div>

      <div className="mt-2.5 text-[11px] text-[rgb(var(--c-text-muted))]">
        <div>{t('Base URL in use:')} <span className="font-mono">{baseUrl || '—'}</span></div>
      </div>

      {/* Action bar */}
      <div className="mt-auto flex flex-wrap items-center justify-between gap-2 border-t border-[rgb(var(--c-border))]/10 pt-4">
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={saveConfig}
            disabled={Boolean(busy)}
            className="btn-cyber inline-flex h-9 w-[136px] items-center justify-center px-4 text-[12.5px]"
          >
            {busy === 'save' && <Loader2 size={13} className="animate-spin" />}
            {isActive ? t('Save & apply') : t('Save & set active')}
          </button>
          <button
            type="button"
            onClick={test}
            disabled={Boolean(busy)}
            className="btn btn-ghost inline-flex h-9 w-[160px] items-center justify-center px-3.5 text-[12px]"
          >
            {busy === 'test' && <Loader2 size={13} className="animate-spin" />}
            {t('Test connection')}
          </button>
          <button
            type="button"
            onClick={saveOnly}
            disabled={Boolean(busy)}
            className="btn btn-ghost inline-flex h-9 w-[146px] items-center justify-center px-3 text-[12px] text-[rgb(var(--c-text-secondary))]"
          >
            {busy === 'saveOnly' && <Loader2 size={13} className="animate-spin" />}
            {t('Save key only')}
          </button>
        </div>

        <div className="flex items-center gap-2">
          {provider.has_stored_key && (
            <button
              type="button"
              onClick={clearKey}
              disabled={Boolean(busy)}
              className="inline-flex items-center gap-1 rounded-md px-2.5 py-1.5 text-[11.5px] text-[rgb(var(--c-danger))] hover:bg-[rgb(var(--c-danger))]/10"
            >
              <Trash2 size={12} /> {t('Clear key')}
            </button>
          )}
          {provider.is_custom && (
            <button
              type="button"
              onClick={removeCustom}
              disabled={Boolean(busy)}
              className="inline-flex items-center gap-1 rounded-md px-2.5 py-1.5 text-[11.5px] text-[rgb(var(--c-danger))] hover:bg-[rgb(var(--c-danger))]/10"
            >
              <Trash2 size={12} /> {t('Delete endpoint')}
            </button>
          )}
        </div>
      </div>

      {result && (
        <div
          className={`mt-3 rounded-md border px-3 py-2.5 ${
            result.success
              ? 'border-[rgb(var(--c-success))]/30 bg-[rgb(var(--c-success))]/10'
              : 'border-[rgb(var(--c-danger))]/30 bg-[rgb(var(--c-danger))]/10'
          }`}
        >
          <div className={`text-xs font-medium ${result.success ? 'text-[rgb(var(--c-success))]' : 'text-[rgb(var(--c-danger))]'}`}>
            {result.success
              ? `Connected in ${result.latency_ms}ms${result.response ? ` · "${String(result.response).slice(0, 120)}"` : ''}`
              : `${(result.error_type || 'error').toUpperCase()}: ${ERROR_HINTS[result.error_type] || 'Request failed.'}`}
          </div>
          {!result.success && result.error && (
            <div className="mt-1 break-all font-mono text-[10.5px] text-[rgb(var(--c-text-muted))]">{result.error}</div>
          )}
        </div>
      )}
    </section>
  )
}
