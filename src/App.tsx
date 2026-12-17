import { useEffect, useMemo, useRef, useState } from 'react'
import { ApiClientError, authApi, brandApi, briefsApi, notesApi, profileApi, summariesApi } from './api/client'
import { AttachmentChips, type Attachment } from './Attachments'
import { CategoryIcon, categoryInfo } from './components/CategoryIcon'
import { DEFAULT_PERSONALISE, formatPersonaliseTag, normalizePersonalise, PersonaliseFields, PersonalisePicker } from './components/PersonalisePicker'
import { NoteChips, NotePicker, NotesPage, type Category, type Note } from './Notes'
import type {
  AuthUser,
  BrandConfigResponse,
  GeneratedSummaryPayload,
  GroundedSource,
  LinkBriefItem,
  PersonaliseSettings,
  SummaryMode,
  SummaryRecord,
} from './types'
import { AnimatePresence, motion, useReducedMotion } from 'motion/react'
import { ArrowLeft, ArrowRight, ArrowUp, Bookmark, BookOpen, Check, ChevronDown, ChevronRight, CircleHelp, Copy, ExternalLink, FileText, Home, Image as ImageIcon, Link2, LoaderCircle, LockKeyhole, LogOut, Menu, Moon, MoreHorizontal, Newspaper, Plus, RefreshCw, RotateCcw, Search, SlidersHorizontal, Sparkles, Sun, Trash2, X, Eye, EyeOff } from 'lucide-react'

type Screen = 'home' | 'categories' | 'composer' | 'result' | 'profile' | 'notes'
type Modal = 'login' | 'preferences' | 'logout' | 'password' | null

const defaultSectors = ['Tech', 'Mobile', 'Lifestyle', 'Other']
const transition = { duration: .22, ease: [0.22, 1, 0.36, 1] as [number, number, number, number] }

interface UnsentComposerDraft {
  category: Category
  prompt: string
  brandName: string
  sector: string
  competitors: string[]
  range: '7 days' | '30 days'
  links: string[]
  noteIds: string[]
  personalise?: PersonaliseSettings
  inComposer: boolean
}

const draftKey = (userId: string) => `briefly-draft:${userId}`

function readComposerDraft(userId: string): UnsentComposerDraft | null {
  try {
    const raw = sessionStorage.getItem(draftKey(userId))
    if (!raw) return null
    const parsed = JSON.parse(raw) as Partial<UnsentComposerDraft>
    if (!parsed || typeof parsed !== 'object') return null
    const category: Category = ['Brand', 'Industry', 'Competition', 'General'].includes(parsed.category as string)
      ? (parsed.category as Category)
      : 'Industry'
    return {
      category,
      prompt: typeof parsed.prompt === 'string' ? parsed.prompt : '',
      brandName: typeof parsed.brandName === 'string' ? parsed.brandName : '',
      sector: typeof parsed.sector === 'string' && parsed.sector ? parsed.sector : 'Tech',
      competitors: Array.isArray(parsed.competitors) ? parsed.competitors.filter((x): x is string => typeof x === 'string') : [],
      range: parsed.range === '30 days' ? '30 days' : '7 days',
      links: Array.isArray(parsed.links) ? parsed.links.filter((x): x is string => typeof x === 'string') : [],
      noteIds: Array.isArray(parsed.noteIds) ? parsed.noteIds.filter((x): x is string => typeof x === 'string') : [],
      personalise: parsed.personalise ? normalizePersonalise(parsed.personalise) : undefined,
      inComposer: Boolean(parsed.inComposer),
    }
  } catch {
    return null
  }
}

function formatSummaryDate(iso: string): string {
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return ''
  const now = new Date()
  const todayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime()
  const targetStart = new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime()
  const dayDiff = Math.round((todayStart - targetStart) / 86_400_000)
  if (dayDiff === 0) return 'Today'
  if (dayDiff === 1) return 'Yesterday'
  return new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'short', year: 'numeric' }).format(date)
}

function formatFullSummaryText(result: GeneratedSummaryPayload, brandName: string): string {
  const lines = [
    result.title,
    '',
    result.lede,
    '',
    'The short version',
    result.shortVersion,
  ]
  if (result.keyPoints.length > 0) {
    lines.push('', 'Key points')
    for (const kp of result.keyPoints) {
      lines.push(`• ${kp.lead} ${kp.body}`)
    }
  }
  lines.push(
    '',
    brandName ? `Why it matters for ${brandName}` : 'Why it matters for your brand',
    result.whyItMatters,
    '',
    `Window: ${result.dateRangeUsed}`,
  )
  return lines.join('\n')
}

function extractComposerUrls(promptText: string, items: Attachment[]): string[] {
  const seen = new Set<string>()
  const urls: string[] = []
  const add = (raw: string) => {
    let cleaned = raw.trim().replace(/[.,;:!?]+$/, '')
    while (cleaned.endsWith(')')) {
      const opens = (cleaned.match(/\(/g) || []).length
      const closes = (cleaned.match(/\)/g) || []).length
      if (closes > opens) cleaned = cleaned.slice(0, -1).replace(/[.,;:!?]+$/, '')
      else break
    }
    if (!cleaned) return
    try {
      const parsed = new URL(cleaned)
      if (!['http:', 'https:'].includes(parsed.protocol) || !parsed.hostname) return
      if (!seen.has(cleaned)) {
        seen.add(cleaned)
        urls.push(cleaned)
      }
    } catch { /* ignore invalid URLs */ }
  }
  for (const match of promptText.match(/https?:\/\/[^\s<>"{}|\\^`[\]]+/gi) || []) {
    add(match)
  }
  for (const item of items) {
    if (item.kind === 'link') add(item.url)
  }
  return urls
}

function formatLinkBriefBatchPlainText(items: LinkBriefItem[]): string {
  return items
    .filter((item): item is Extract<LinkBriefItem, { status: 'ok' }> => item.status === 'ok')
    .map(item => item.plainText)
    .join('\n\n')
}

function LocalClock() {
  const [now, setNow] = useState(() => new Date())
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout>
    const tick = () => { const current = new Date(); setNow(current); timer = setTimeout(tick, 60000 - (current.getSeconds() * 1000 + current.getMilliseconds())) }
    tick()
    const refresh = () => { clearTimeout(timer); tick() }
    document.addEventListener('visibilitychange', refresh)
    return () => { clearTimeout(timer); document.removeEventListener('visibilitychange', refresh) }
  }, [])
  const date = new Intl.DateTimeFormat('en-GB', { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' }).format(now)
  const mobileDate = new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'short' }).format(now)
  const time = new Intl.DateTimeFormat('en-US', { hour: 'numeric', minute: '2-digit', hour12: true }).format(now).replace(/\s/g, ' ')
  return <time className="local-clock" dateTime={now.toISOString()}><span className="clock-desktop">{date} · {time}</span><span className="clock-mobile">{mobileDate} · {time}</span></time>
}

function Logo({ small = false }: { small?: boolean }) { return <div className={'brand-lockup ' + (small ? 'small' : '')}><img className="logo-mark" src="/briefly-mark.svg" alt=""/><span className="wordmark">briefly<span>.</span></span></div> }
function Avatar({ name = 'User', size = '' }: { name?: string; size?: string }) { return <span className={'avatar ' + size} aria-label={name}>{name.trim().split(/\s+/).map(s => s[0] || '').join('').slice(0, 2).toUpperCase()}</span> }
function Chip({ children, active, onClick, className = '' }: { children: React.ReactNode; active?: boolean; onClick?: () => void; className?: string }) { return <button type="button" className={`chip ${active ? 'active' : ''} ${className}`} onClick={onClick}>{active && <Check size={13} />}{children}</button> }
function IconButton({ children, label, onClick, className = '' }: { children: React.ReactNode; label: string; onClick?: () => void; className?: string }) { return <button type="button" className={'icon-button ' + className} aria-label={label} title={label} onClick={onClick}>{children}</button> }
function Field({ label, ...props }: { label: string } & React.InputHTMLAttributes<HTMLInputElement>) { return <label className="field-label">{label}<input {...props} /></label> }
function ModalShell({ title, close, children, wide = false, dirty = false, showLogo = false }: { title: string; close: () => void; children: React.ReactNode; wide?: boolean; dirty?: boolean; showLogo?: boolean }) {
  const reduced = useReducedMotion()
  const dismiss = () => { if (!dirty || window.confirm('Discard your changes?')) close() }
  useEffect(() => { const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') dismiss() }; document.addEventListener('keydown', onKey); return () => document.removeEventListener('keydown', onKey) }, [dirty])
  return <motion.div className="modal-backdrop" initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }} onMouseDown={dismiss}>
    <motion.div role="dialog" aria-modal="true" aria-label={title} className={'modal ' + (wide ? 'wide' : '')} initial={reduced ? { opacity: 0 } : { opacity: 0, y: 45, scale: .98 }} animate={{ opacity: 1, y: 0, scale: 1 }} exit={reduced ? { opacity: 0 } : { opacity: 0, y: 35 }} transition={reduced ? { duration: .01 } : { type: 'spring', damping: 30, stiffness: 340 }} onMouseDown={e => e.stopPropagation()} drag={typeof window !== 'undefined' && window.innerWidth < 700 && !reduced ? 'y' : false} dragConstraints={{ top: 0, bottom: 0 }} dragElastic={{ top: 0, bottom: .4 }} onDragEnd={(_, info) => { if (info.offset.y > 100) dismiss() }}>
      <div className="sheet-handle"/>{showLogo && <div className="modal-brand"><Logo small/></div>}<div className="modal-header"><div><h2>{title}</h2></div><div className="modal-header-actions">{showLogo && <LocalClock/>}<IconButton label="Close" onClick={dismiss}><X size={19}/></IconButton></div></div>{children}
    </motion.div>
  </motion.div>
}

export default function App() {
  const [phase, setPhase] = useState<'splash' | 'welcome' | 'app'>('splash')
  const [screen, setScreen] = useState<Screen>('home')
  const [modal, setModal] = useState<Modal>(null)
  const [authUser, setAuthUser] = useState<AuthUser | null>(null)
  const [brandConfig, setBrandConfig] = useState<BrandConfigResponse | null>(null)
  const [email, setEmail] = useState('')
  const [password, setPassword] = useState('')
  const [tempPasswordForChange, setTempPasswordForChange] = useState('')
  const [manualCurrentPassword, setManualCurrentPassword] = useState('')
  const [needsManualCurrentOnFirstLogin, setNeedsManualCurrentOnFirstLogin] = useState(false)
  const [authSubmitting, setAuthSubmitting] = useState(false)
  const [showPassword, setShowPassword] = useState(false)
  const [loginError, setLoginError] = useState('')
  const [firstLogin, setFirstLogin] = useState(false)
  const [theme, setTheme] = useState<'light' | 'dark'>('light')

  const [summaries, setSummaries] = useState<SummaryRecord[]>([])
  const [deletedSummaries, setDeletedSummaries] = useState<SummaryRecord[]>([])
  const [showDeleted, setShowDeleted] = useState(false)
  const [deletedSummaryId, setDeletedSummaryId] = useState<string | null>(null)
  const [query, setQuery] = useState('')
  const [categoryFilter, setCategoryFilter] = useState('All categories')
  const [dateFilter, setDateFilter] = useState('Any time')
  const searchInputRef = useRef<HTMLInputElement>(null)
  const pendingSearchFocusRef = useRef(false)

  const [category, setCategory] = useState<Category>('Industry')
  const [brandName, setBrandName] = useState('')
  const [sector, setSector] = useState('Tech')
  const [competitors, setCompetitors] = useState<string[]>([])
  const [customCompetitors, setCustomCompetitors] = useState<string[]>([])
  const [customCompetitorDraft, setCustomCompetitorDraft] = useState('')

  const [prompt, setPrompt] = useState('')
  const [submittedPrompt, setSubmittedPrompt] = useState('')
  const [submittedBrandName, setSubmittedBrandName] = useState('')
  const [attachments, setAttachments] = useState<Attachment[]>([])
  const [submittedAttachments, setSubmittedAttachments] = useState<Attachment[]>([])
  const [notes, setNotes] = useState<Note[]>([])
  const [signedInEmail, setSignedInEmail] = useState('')
  const [notesCategory, setNotesCategory] = useState<Category>('Brand')
  const [notesReturn, setNotesReturn] = useState<'composer' | 'result' | null>(null)
  const [importedNotes, setImportedNotes] = useState<Note[]>([])
  const [submittedNotes, setSubmittedNotes] = useState<Note[]>([])
  const [followUpNotes, setFollowUpNotes] = useState<Note[]>([])
  const [deletedNote, setDeletedNote] = useState<{ note: Note; index: number } | null>(null)
  const [noteDraft, setNoteDraft] = useState<Note | null>(null)
  const [noteOriginal, setNoteOriginal] = useState('')
  const [noteWarning, setNoteWarning] = useState('')
  const [previewNote, setPreviewNote] = useState<Note | null>(null)
  const [attachMenu, setAttachMenu] = useState(false)
  const [showLinkField, setShowLinkField] = useState(false)
  const [linkDraft, setLinkDraft] = useState('')
  const [attachmentError, setAttachmentError] = useState('')
  const [draggingFiles, setDraggingFiles] = useState(false)
  const pdfInput = useRef<HTMLInputElement>(null)
  const imageInput = useRef<HTMLInputElement>(null)
  const attachmentId = useRef(0)

  const [followUp, setFollowUp] = useState('')
  const [range, setRange] = useState<'7 days' | '30 days'>('7 days')
  const [prefs, setPrefs] = useState<PersonaliseSettings>(DEFAULT_PERSONALISE)
  const [prefsDraft, setPrefsDraft] = useState<PersonaliseSettings>(DEFAULT_PERSONALISE)
  const [composerPersonalise, setComposerPersonalise] = useState<PersonaliseSettings>(DEFAULT_PERSONALISE)
  const [appliedPersonalise, setAppliedPersonalise] = useState<PersonaliseSettings | null>(null)
  const [savingPrefs, setSavingPrefs] = useState(false)
  const [noteSaving, setNoteSaving] = useState(false)
  const [lastSentSignature, setLastSentSignature] = useState<string | null>(null)
  const draftHydratedUserRef = useRef<string | null>(null)

  const [loading, setLoading] = useState(false)
  const [step, setStep] = useState(0)
  const generationAbortRef = useRef<AbortController | null>(null)
  const [resultState, setResultState] = useState('')
  const [activeMode, setActiveMode] = useState<SummaryMode>('research')
  const [activeResult, setActiveResult] = useState<GeneratedSummaryPayload | null>(null)
  const [linkBriefBatch, setLinkBriefBatch] = useState<{ batchId: string; items: LinkBriefItem[] } | null>(null)
  const [generationSessionId, setGenerationSessionId] = useState<string | null>(null)
  const [openedFromSaved, setOpenedFromSaved] = useState(false)
  const [selectedSummary, setSelectedSummary] = useState<SummaryRecord | null>(null)
  const [saved, setSaved] = useState(false)
  const [copied, setCopied] = useState(false)
  const [copiedItemId, setCopiedItemId] = useState<string | null>(null)
  const [recoveringItemId, setRecoveringItemId] = useState<string | null>(null)
  const [recoveryTextDrafts, setRecoveryTextDrafts] = useState<Record<string, string>>({})
  const [recoveryErrors, setRecoveryErrors] = useState<Record<string, string>>({})
  const [expandedSource, setExpandedSource] = useState<number | null>(null)
  const [selectedStoryUrls, setSelectedStoryUrls] = useState<string[]>([])
  const [toast, setToast] = useState('')
  const [menu, setMenu] = useState(false)
  const reduced = useReducedMotion()

  const loadSummaries = async (deletedMode = showDeleted) => {
    try {
      const res = await summariesApi.list({ deleted: deletedMode })
      if (deletedMode) setDeletedSummaries(res.summaries)
      else setSummaries(res.summaries)
    } catch {
      // Handled silently if unauthenticated
    }
  }

  const applyDraftForUser = (user: AuthUser, fetchedBrand: BrandConfigResponse | null, loadedNotes: Note[]): Screen => {
    const savedDraft = readComposerDraft(user.id)
    if (savedDraft && (savedDraft.prompt.trim() || savedDraft.links.length > 0 || savedDraft.noteIds.length > 0)) {
      setCategory(savedDraft.category)
      setPrompt(savedDraft.prompt)
      setBrandName(savedDraft.brandName || fetchedBrand?.defaultBrandName || '')
      setSector(savedDraft.sector)
      setCompetitors(savedDraft.competitors)
      setRange(savedDraft.range)
      if (savedDraft.personalise) setComposerPersonalise(savedDraft.personalise)
      const restoredLinks: Attachment[] = []
      for (const urlStr of savedDraft.links) {
        try {
          const parsedUrl = new URL(urlStr)
          restoredLinks.push({
            id: `attachment-${++attachmentId.current}`,
            kind: 'link',
            url: urlStr,
            domain: parsedUrl.hostname,
          })
        } catch { /* skip malformed draft link */ }
      }
      setAttachments(restoredLinks)
      setImportedNotes(loadedNotes.filter(n => savedDraft.noteIds.includes(n.id)))
      setLastSentSignature(null)
      draftHydratedUserRef.current = user.id
      return savedDraft.inComposer ? 'composer' : 'home'
    }
    setLastSentSignature(null)
    draftHydratedUserRef.current = user.id
    return 'home'
  }

  useEffect(() => {
    let active = true
    Promise.all([
      authApi.me().catch(() => null),
      new Promise(resolve => setTimeout(resolve, 650)),
    ]).then(async ([me]) => {
      if (!active) return
      if (me?.user) {
        const normalizedPrefs = normalizePersonalise(me.user.preferences)
        setAuthUser(me.user)
        setSignedInEmail(me.user.email)
        setTheme(me.user.theme)
        setPrefs(normalizedPrefs)
        setPrefsDraft(normalizedPrefs)
        setComposerPersonalise(normalizedPrefs)
        if (me.user.mustChangePassword) {
          setNotes([])
          setFirstLogin(true)
          setNeedsManualCurrentOnFirstLogin(true)
          setPhase('welcome')
          setModal('login')
        } else {
          const [brand, list, noteRes] = await Promise.all([
            brandApi.get().catch(() => null),
            summariesApi.list({ deleted: false }).catch(() => ({ summaries: [] })),
            notesApi.list().catch(() => ({ notes: [] })),
          ])
          if (!active) return
          if (brand) {
            setBrandConfig(brand)
            if (brand.defaultBrandName) setBrandName(brand.defaultBrandName)
          }
          setSummaries(list.summaries)
          setNotes(noteRes.notes)
          const initialScreen = applyDraftForUser(me.user, brand, noteRes.notes)
          setScreen(initialScreen)
          setPhase('app')
        }
      } else {
        setPhase('welcome')
      }
    })
    return () => { active = false }
  }, [])

  useEffect(() => { if (!toast) return; const timer = setTimeout(() => setToast(''), 3500); return () => clearTimeout(timer) }, [toast])
  useEffect(() => {
    if (!loading) return
    setStep(0)
    const a = setTimeout(() => setStep(1), 1200)
    const b = setTimeout(() => setStep(2), 2600)
    return () => { clearTimeout(a); clearTimeout(b) }
  }, [loading])

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k' && phase === 'app') {
        e.preventDefault()
        if (screen === 'home') {
          searchInputRef.current?.focus()
        } else {
          pendingSearchFocusRef.current = true
          setScreen('home')
        }
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [phase, screen])

  const visibleSummaries = showDeleted ? deletedSummaries : summaries

  const filtered = useMemo(() => {
    const now = Date.now()
    const todayStart = new Date()
    todayStart.setHours(0, 0, 0, 0)
    return visibleSummaries.filter(s => {
      if (categoryFilter !== 'All categories' && s.category !== categoryFilter) return false
      if (!showDeleted && dateFilter !== 'Any time') {
        const created = new Date(s.createdAt).getTime()
        if (dateFilter === 'Today' && created < todayStart.getTime()) return false
        if (dateFilter === 'Last 7 days' && created < now - 7 * 86_400_000) return false
        if (dateFilter === 'Last 30 days' && created < now - 30 * 86_400_000) return false
      }
      if (query.trim()) {
        const q = query.toLowerCase()
        return `${s.title} ${s.description} ${s.shortVersion}`.toLowerCase().includes(q)
      }
      return true
    })
  }, [visibleSummaries, categoryFilter, dateFilter, query, showDeleted])

  const availableCompetitors = useMemo(() => {
    const preset = brandConfig?.competitorsBySector?.[sector] || []
    return Array.from(new Set([...preset, ...customCompetitors]))
  }, [brandConfig, sector, customCompetitors])

  const navigate = (next: Screen) => { setScreen(next); setMenu(false); window.scrollTo({ top: 0 }) }

  const openSummary = (summary: SummaryRecord) => {
    if (generationSessionId) {
      void summariesApi.resetSession(generationSessionId).catch(() => {})
      setGenerationSessionId(null)
    }
    setSelectedSummary(summary)
    setCategory(summary.category)
    setSubmittedPrompt(summary.prompt || summary.title)
    setSubmittedBrandName(summary.brandName || '')
    setSubmittedAttachments([])
    setSubmittedNotes([])
    setFollowUpNotes([])
    setOpenedFromSaved(true)
    if (summary.mode === 'link_brief' && summary.linkBriefItems && summary.linkBriefItems.length > 0) {
      setActiveMode('link_brief')
      setLinkBriefBatch({ batchId: summary.id, items: summary.linkBriefItems })
      setActiveResult(null)
    } else {
      setActiveMode('research')
      setLinkBriefBatch(null)
      setActiveResult({
        title: summary.title,
        lede: summary.lede,
        shortVersion: summary.shortVersion,
        keyPoints: summary.keyPoints,
        whyItMatters: summary.whyItMatters,
        dateRangeUsed: summary.dateRange,
        readTime: summary.readTime,
        noRecentNews: false,
        noReliableSources: false,
        sources: [],
        searchSuggestionsHtml: null,
      })
    }
    setRecoveryTextDrafts({})
    setRecoveryErrors({})
    setSelectedStoryUrls([])
    setSaved(true)
    setAppliedPersonalise(null)
    setResultState('')
    setExpandedSource(null)
    navigate('result')
  }

  const detectedComposerUrls = useMemo(() => extractComposerUrls(prompt, attachments), [prompt, attachments])

  const composerSignature = useMemo(() => JSON.stringify({
    prompt: prompt.trim(),
    attachments: attachments.map(a => (a.kind === 'link' ? a.url : `${a.file.name}:${a.file.size}`)),
    noteIds: importedNotes.map(n => n.id),
  }), [prompt, attachments, importedNotes])

  const hasUnsentDraft = useMemo(() => {
    const hasContent = prompt.trim().length > 0 || attachments.length > 0 || importedNotes.length > 0
    return hasContent && composerSignature !== lastSentSignature
  }, [prompt, attachments, importedNotes, composerSignature, lastSentSignature])

  useEffect(() => {
    if (!authUser || phase !== 'app' || draftHydratedUserRef.current !== authUser.id) return
    const links = attachments.filter((a): a is Extract<Attachment, { kind: 'link' }> => a.kind === 'link').map(a => a.url)
    const noteIds = importedNotes.map(n => n.id)
    try {
      if (hasUnsentDraft && (prompt.trim().length > 0 || links.length > 0 || noteIds.length > 0)) {
        const payload: UnsentComposerDraft = {
          category,
          prompt,
          brandName,
          sector,
          competitors,
          range,
          links,
          noteIds,
          personalise: composerPersonalise,
          inComposer: screen === 'composer',
        }
        sessionStorage.setItem(draftKey(authUser.id), JSON.stringify(payload))
      } else {
        sessionStorage.removeItem(draftKey(authUser.id))
      }
    } catch { /* sessionStorage unavailable */ }
  }, [authUser, phase, screen, category, prompt, brandName, sector, competitors, range, attachments, importedNotes, composerPersonalise, hasUnsentDraft])

  const startNew = () => {
    if (hasUnsentDraft && !window.confirm('Discard your unsent draft?')) return
    if (generationSessionId) {
      void summariesApi.resetSession(generationSessionId).catch(() => {})
      setGenerationSessionId(null)
    }
    if (authUser) {
      try { sessionStorage.removeItem(draftKey(authUser.id)) } catch { /* ignore */ }
    }
    setSelectedSummary(null)
    setActiveMode('research')
    setActiveResult(null)
    setLinkBriefBatch(null)
    setRecoveryTextDrafts({})
    setRecoveryErrors({})
    setSelectedStoryUrls([])
    setOpenedFromSaved(false)
    setResultState('')
    setPrompt('')
    setAttachments([])
    setAttachmentError('')
    setImportedNotes([])
    setLastSentSignature(null)
    setRange('7 days')
    navigate('categories')
  }

  const openNotes = (initialCategory?: Category) => { setNotesReturn(screen === 'composer' || screen === 'result' ? screen : null); if (initialCategory) setNotesCategory(initialCategory); navigate('notes') }

  const handleGenerationError = (err: unknown) => {
    if (err instanceof DOMException && err.name === 'AbortError') return
    if (err instanceof ApiClientError) {
      if (err.status === 401) { setResultState('session'); setScreen('result'); return }
      if (['INVALID_FILE_TYPE', 'FILE_TOO_LARGE', 'PAYLOAD_TOO_LARGE', 'INVALID_URL', 'ATTACHMENT_LIMIT_EXCEEDED'].includes(err.code)) {
        setAttachmentError(err.message)
        setScreen('composer')
        return
      }
      if (err.code === 'DAILY_LIMIT_REACHED') { setResultState('limit'); setScreen('result'); return }
      if (err.code === 'UPSTREAM_RATE_LIMIT') { setResultState('rate-limit'); setScreen('result'); return }
      if (err.code === 'FREE_TIER_NEEDS_SOURCE') { setResultState('needs-source'); setScreen('result'); return }
      if (err.code === 'OFFLINE' || !navigator.onLine) { setResultState('offline'); setScreen('result'); return }
    }
    setResultState(!navigator.onLine ? 'offline' : 'error')
    setScreen('result')
  }

  const generate = async (
    text = prompt,
    items = attachments,
    selectedNotes = importedNotes,
    overrideRange?: '7 days' | '30 days',
    overrideMode?: SummaryMode,
    overridePersonalise?: PersonaliseSettings,
  ) => {
    if ((!text.trim() && !items.length && !selectedNotes.length) || loading) return
    const targetRange = overrideRange ?? range
    if (overrideRange) setRange(overrideRange)

    generationAbortRef.current?.abort()
    const controller = new AbortController()
    generationAbortRef.current = controller

    const sentSig = JSON.stringify({
      prompt: text.trim(),
      attachments: items.map(a => (a.kind === 'link' ? a.url : `${a.file.name}:${a.file.size}`)),
      noteIds: selectedNotes.map(n => n.id),
    })

    setAttachmentError('')
    setSubmittedPrompt(text.trim())
    setSubmittedBrandName(brandName.trim())
    setSubmittedAttachments([...items])
    setSubmittedNotes([...selectedNotes])
    setSelectedSummary(null)
    setOpenedFromSaved(false)
    setSaved(false)
    setExpandedSource(null)
    setSelectedStoryUrls([])
    setResultState('')
    setLoading(true)

    try {
      const uploadFiles = items
        .filter((a): a is Extract<Attachment, { kind: 'pdf' | 'image' }> => a.kind !== 'link')
        .map(a => a.file)
      const detectedUrls = extractComposerUrls(text, items)
      const resolvedMode: SummaryMode =
        overrideMode ??
        (detectedUrls.length > 0 ? 'link_brief' : uploadFiles.length > 0 ? 'research' : 'discovery')
      const res = await summariesApi.generate(
        {
          mode: resolvedMode,
          category,
          prompt: text.trim(),
          brandName: brandName.trim(),
          sector,
          competitors: category === 'Competition' ? competitors : [],
          dateRange: targetRange,
          timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC',
          noteIds: selectedNotes.map(n => n.id),
          links: items.filter(a => a.kind === 'link').map(a => a.url),
          personalise: overridePersonalise ?? composerPersonalise,
        },
        uploadFiles,
        controller.signal,
      )
      setGenerationSessionId(res.generationSessionId)
      setRecoveryTextDrafts({})
      setRecoveryErrors({})
      setCopiedItemId(null)
      if (res.mode === 'link_brief' && res.items) {
        setActiveMode('link_brief')
        setLinkBriefBatch({ batchId: res.batchId || res.generationSessionId, items: res.items })
        setAppliedPersonalise(res.personalise ?? overridePersonalise ?? composerPersonalise)
        setActiveResult(null)
        setResultState('')
      } else if (res.result) {
        setActiveMode(res.mode === 'discovery' ? 'discovery' : 'research')
        setLinkBriefBatch(null)
        setActiveResult(res.result)
        setAppliedPersonalise(res.result.personalise ?? res.personalise ?? overridePersonalise ?? composerPersonalise)
        if (res.result.discoveryUnavailable && selectedNotes.length === 0) {
          setResultState('discovery-unavailable')
        } else if (res.result.noRecentNews) {
          setResultState('no-news')
        } else if (res.result.noReliableSources) {
          setResultState('no-sources')
        } else {
          setResultState('')
        }
      }
      setLastSentSignature(sentSig)
      if (authUser) {
        setAuthUser({ ...authUser, dailyQuota: res.dailyQuota })
        try { sessionStorage.removeItem(draftKey(authUser.id)) } catch { /* ignore */ }
      }
      setScreen('result')
    } catch (err) {
      handleGenerationError(err)
    } finally {
      if (generationAbortRef.current === controller) {
        generationAbortRef.current = null
        setLoading(false)
      }
    }
  }

  const summariseDiscoveredLinks = async (urls: string[]) => {
    const uniqueUrls = Array.from(new Set(urls.map(u => u.trim()).filter(Boolean))).slice(0, 10)
    if (uniqueUrls.length === 0 || loading) return
    const linkAttachments: Attachment[] = uniqueUrls.map(url => {
      let domain = url
      try { domain = new URL(url).hostname } catch { /* keep url */ }
      return {
        id: `attachment-${++attachmentId.current}`,
        kind: 'link',
        url,
        domain,
      }
    })
    setScreen('composer')
    await generate(
      '',
      linkAttachments,
      submittedNotes,
      undefined,
      'link_brief',
      appliedPersonalise ?? composerPersonalise,
    )
  }

  const toggleStorySelection = (url: string) => {
    setSelectedStoryUrls(prev => {
      if (prev.includes(url)) return prev.filter(u => u !== url)
      if (prev.length >= 10) {
        notify('Select up to 10 stories at a time')
        return prev
      }
      return [...prev, url]
    })
  }

  const stopGeneration = () => {
    generationAbortRef.current?.abort()
    generationAbortRef.current = null
    setLoading(false)
    notify('Search stopped. Your text is still here.')
  }

  const sendFollowUp = async () => {
    if ((!followUp.trim() && !followUpNotes.length) || loading) return
    const followUpText = followUp.trim()
    const nextNotes = mergeNotes(submittedNotes, followUpNotes)

    if (!generationSessionId) {
      const combinedPrompt = submittedPrompt
        ? `${submittedPrompt}\nFollow-up: ${followUpText}`
        : followUpText
      setFollowUp('')
      setFollowUpNotes([])
      setScreen('composer')
      await generate(combinedPrompt, submittedAttachments, nextNotes)
      return
    }

    generationAbortRef.current?.abort()
    const controller = new AbortController()
    generationAbortRef.current = controller

    setSubmittedNotes(nextNotes)
    setFollowUp('')
    setFollowUpNotes([])
    setSaved(false)
    setResultState('')
    setLoading(true)
    setScreen('composer')

    try {
      const res = await summariesApi.followUp(
        {
          generationSessionId,
          followUpPrompt: followUpText,
          noteIds: followUpNotes.map(n => n.id),
          personalise: composerPersonalise,
        },
        controller.signal,
      )
      if (res.mode === 'link_brief' && res.items) {
        setActiveMode('link_brief')
        setLinkBriefBatch({ batchId: res.batchId || res.generationSessionId, items: res.items })
        setAppliedPersonalise(res.personalise ?? composerPersonalise)
        setActiveResult(null)
        setResultState('')
      } else if (res.result) {
        setActiveMode('research')
        setLinkBriefBatch(null)
        setActiveResult(res.result)
        setAppliedPersonalise(res.result.personalise ?? res.personalise ?? composerPersonalise)
        if (res.result.noRecentNews) setResultState('no-news')
        else if (res.result.noReliableSources) setResultState('no-sources')
        else setResultState('')
      }
      if (authUser) setAuthUser({ ...authUser, dailyQuota: res.dailyQuota })
      setScreen('result')
    } catch (err) {
      handleGenerationError(err)
    } finally {
      if (generationAbortRef.current === controller) {
        generationAbortRef.current = null
        setLoading(false)
      }
    }
  }

  const addFiles = (files: FileList | File[]) => {
    const accepted: Attachment[] = []
    const errors = new Set<string>()
    const maxSingleMb = brandConfig?.limits?.maxSingleFileMb ?? 4
    const maxTotalMb = brandConfig?.limits?.maxUploadTotalMb ?? 4
    const maxSingleBytes = maxSingleMb * 1024 * 1024
    const maxTotalBytes = maxTotalMb * 1024 * 1024
    let runningBytes = attachments.reduce((sum, a) => sum + (a.kind !== 'link' ? a.file.size : 0), 0)

    for (const file of Array.from(files)) {
      const extension = file.name.split('.').pop()?.toLowerCase()
      const type = file.type.toLowerCase()
      const isPdf = extension === 'pdf' && (!type || type === 'application/pdf')
      const expectedImageType = extension === 'jpg' || extension === 'jpeg' ? 'image/jpeg' : extension === 'png' ? 'image/png' : extension === 'webp' ? 'image/webp' : ''
      const isImage = !!expectedImageType && (!type || type === expectedImageType)
      if (!isPdf && !isImage) { errors.add('Only PDF, JPG, PNG, and WebP files are supported.'); continue }
      if (file.size > maxSingleBytes) { errors.add(`${file.name} exceeds the ${maxSingleMb} MB file limit.`); continue }
      if (runningBytes + file.size > maxTotalBytes) { errors.add(`Total attachments must be ${maxTotalMb} MB or smaller.`); continue }
      if (attachments.length + accepted.length >= 5) { errors.add('You can attach up to 5 items.'); continue }
      runningBytes += file.size
      accepted.push({ id: `attachment-${++attachmentId.current}`, kind: isPdf ? 'pdf' : 'image', file })
    }
    if (accepted.length) setAttachments(previous => [...previous, ...accepted])
    setAttachmentError(Array.from(errors).join(' '))
    setAttachMenu(false)
  }

  const addLink = () => {
    if (attachments.length >= 5) { setAttachmentError('You can attach up to 5 items.'); return }
    const rawUrl = linkDraft.trim()
    try {
      const url = new URL(rawUrl)
      if (!['http:', 'https:'].includes(url.protocol) || !url.hostname || url.username || url.password) throw new Error('Invalid URL')
      setAttachments(previous => [...previous, { id: `attachment-${++attachmentId.current}`, kind: 'link', url: rawUrl, domain: url.hostname }])
      setLinkDraft(''); setShowLinkField(false); setAttachmentError('')
    } catch { setAttachmentError('Enter a valid link beginning with http:// or https://.') }
  }

  const addCustomCompetitor = () => {
    const val = customCompetitorDraft.trim()
    if (!val) return
    if (!availableCompetitors.includes(val)) setCustomCompetitors(prev => [...prev, val])
    if (!competitors.includes(val)) setCompetitors(prev => [...prev, val])
    setCustomCompetitorDraft('')
  }

  const notify = (message: string) => setToast(message)
  const openNoteEditor = (note?: Note, text = '', initialCategory = notesCategory) => {
    const draft = note ? { ...note } : { id: '', title: '', text: text.slice(0, 1000), category: initialCategory }
    setNoteDraft(draft); setNoteOriginal(JSON.stringify(draft)); setNoteWarning(text.length > 1000 ? 'Note text is limited to 1,000 characters. Edit it before saving.' : '')
  }
  const saveNote = async () => {
    if (!noteDraft || !noteDraft.title.trim() || !noteDraft.text.trim() || noteSaving) return
    const title = noteDraft.title.trim()
    const text = noteDraft.text.trim()
    const isEdit = Boolean(noteDraft.id)
    setNoteSaving(true)
    setNoteWarning('')
    try {
      if (isEdit) {
        const res = await notesApi.update(noteDraft.id, { category: noteDraft.category, title, text })
        setNotes(prev => prev.map(item => (item.id === res.note.id ? res.note : item)))
        setImportedNotes(prev => prev.map(item => (item.id === res.note.id ? res.note : item)))
        setSubmittedNotes(prev => prev.map(item => (item.id === res.note.id ? res.note : item)))
        setFollowUpNotes(prev => prev.map(item => (item.id === res.note.id ? res.note : item)))
        notify('Note updated')
      } else {
        const res = await notesApi.create({ category: noteDraft.category, title, text })
        setNotes(prev => [res.note, ...prev])
        notify('Note saved')
      }
      setNoteDraft(null)
    } catch (err) {
      setNoteWarning(err instanceof ApiClientError ? err.message : 'Unable to save note.')
    } finally {
      setNoteSaving(false)
    }
  }
  const duplicateNote = async (note: Note) => {
    try {
      const res = await notesApi.create({
        category: note.category,
        title: `${note.title} (copy)`.slice(0, 120),
        text: note.text,
      })
      setNotes(prev => [res.note, ...prev])
      notify('Note duplicated')
    } catch (err) {
      notify(err instanceof ApiClientError ? err.message : 'Unable to duplicate note.')
    }
  }
  const deleteNote = async (note: Note) => {
    const index = notes.findIndex(item => item.id === note.id)
    try {
      await notesApi.remove(note.id)
      setNotes(prev => prev.filter(item => item.id !== note.id))
      setImportedNotes(prev => prev.filter(item => item.id !== note.id))
      setSubmittedNotes(prev => prev.filter(item => item.id !== note.id))
      setFollowUpNotes(prev => prev.filter(item => item.id !== note.id))
      setDeletedSummaryId(null)
      setDeletedNote({ note, index })
      notify('Note removed')
    } catch (err) {
      notify(err instanceof ApiClientError ? err.message : 'Unable to remove note.')
    }
  }
  const restoreDeletedNote = async () => {
    if (!deletedNote) return
    const target = deletedNote
    try {
      const res = await notesApi.create({
        category: target.note.category,
        title: target.note.title,
        text: target.note.text,
      })
      setNotes(prev => {
        const next = [...prev]
        next.splice(Math.min(Math.max(target.index, 0), next.length), 0, res.note)
        return next
      })
      setDeletedNote(null)
      notify('Note restored')
    } catch (err) {
      notify(err instanceof ApiClientError ? err.message : 'Unable to restore note.')
    }
  }
  const mergeNotes = (first: Note[], second: Note[]) => [...first, ...second.filter(note => !first.some(item => item.id === note.id))]

  const replaceRecoveredItem = (item: LinkBriefItem, dailyQuota: { used: number; limit: number }) => {
    setLinkBriefBatch(prev => prev ? { ...prev, items: prev.items.map(it => (it.itemId === item.itemId ? item : it)) } : prev)
    if (authUser) setAuthUser({ ...authUser, dailyQuota })
    setSaved(false)
    setRecoveryErrors(prev => {
      const next = { ...prev }
      delete next[item.itemId]
      return next
    })
    if (item.status === 'ok') {
      setRecoveryTextDrafts(prev => {
        const next = { ...prev }
        delete next[item.itemId]
        return next
      })
      notify('Brief generated')
    }
  }

  const getSiblingDescriptions = (excludeItemId: string) =>
    (linkBriefBatch?.items ?? [])
      .filter((it): it is Extract<LinkBriefItem, { status: 'ok' }> => it.status === 'ok' && it.itemId !== excludeItemId)
      .map(it => it.description)

  const retryFailedBriefUrl = async (item: LinkBriefItem) => {
    if (recoveringItemId) return
    setRecoveringItemId(item.itemId)
    setRecoveryErrors(prev => ({ ...prev, [item.itemId]: '' }))
    try {
      const res = await briefsApi.retryUrl({
        batchId: generationSessionId || linkBriefBatch?.batchId,
        itemId: item.itemId,
        url: item.url,
        category,
        sector,
        personalise: appliedPersonalise ?? composerPersonalise,
        existingDescriptions: getSiblingDescriptions(item.itemId),
      })
      replaceRecoveredItem(res.item, res.dailyQuota)
    } catch (err) {
      setRecoveryErrors(prev => ({
        ...prev,
        [item.itemId]: err instanceof ApiClientError ? err.message : 'Unable to retry link right now.',
      }))
    } finally {
      setRecoveringItemId(null)
    }
  }

  const submitFallbackText = async (item: LinkBriefItem) => {
    if (recoveringItemId) return
    const text = (recoveryTextDrafts[item.itemId] || '').trim()
    if (!text) {
      setRecoveryErrors(prev => ({ ...prev, [item.itemId]: 'Paste the article text before submitting.' }))
      return
    }
    setRecoveringItemId(item.itemId)
    setRecoveryErrors(prev => ({ ...prev, [item.itemId]: '' }))
    try {
      const res = await briefsApi.fallback({
        batchId: generationSessionId || linkBriefBatch?.batchId,
        itemId: item.itemId,
        originalUrl: item.url,
        category,
        sector,
        personalise: appliedPersonalise ?? composerPersonalise,
        pastedText: text,
        existingDescriptions: getSiblingDescriptions(item.itemId),
      })
      replaceRecoveredItem(res.item, res.dailyQuota)
    } catch (err) {
      setRecoveryErrors(prev => ({
        ...prev,
        [item.itemId]: err instanceof ApiClientError ? err.message : 'Unable to generate brief from text.',
      }))
    } finally {
      setRecoveringItemId(null)
    }
  }

  const submitFallbackPdf = async (item: LinkBriefItem, file: File) => {
    if (recoveringItemId) return
    const maxSingleMb = brandConfig?.limits?.maxSingleFileMb ?? 4
    if (file.size > maxSingleMb * 1024 * 1024) {
      setRecoveryErrors(prev => ({ ...prev, [item.itemId]: `${file.name} exceeds the ${maxSingleMb} MB file limit.` }))
      return
    }
    setRecoveringItemId(item.itemId)
    setRecoveryErrors(prev => ({ ...prev, [item.itemId]: '' }))
    try {
      const res = await briefsApi.fallback(
        {
          batchId: generationSessionId || linkBriefBatch?.batchId,
          itemId: item.itemId,
          originalUrl: item.url,
          category,
          sector,
          personalise: appliedPersonalise ?? composerPersonalise,
          existingDescriptions: getSiblingDescriptions(item.itemId),
        },
        file,
      )
      replaceRecoveredItem(res.item, res.dailyQuota)
    } catch (err) {
      setRecoveryErrors(prev => ({
        ...prev,
        [item.itemId]: err instanceof ApiClientError ? err.message : 'Unable to generate brief from PDF.',
      }))
    } finally {
      setRecoveringItemId(null)
    }
  }

  const saveSummary = async () => {
    if (saved) { notify('Already saved to your summaries'); return }
    if (activeMode === 'link_brief' && linkBriefBatch) {
      const okItems = linkBriefBatch.items.filter((it): it is Extract<LinkBriefItem, { status: 'ok' }> => it.status === 'ok')
      if (okItems.length === 0) {
        notify('Resolve at least one link brief before saving')
        return
      }
      const first = okItems[0]
      const title = okItems.length === 1 ? first.headline.slice(0, 280) : `${first.headline.slice(0, 240)} (+${okItems.length - 1} more)`
      try {
        const res = await summariesApi.save({
          summaryId: selectedSummary?.id,
          mode: 'link_brief',
          category,
          brandName: submittedBrandName,
          sector,
          prompt: submittedPrompt || okItems.map(i => i.url).join('\n'),
          dateRange: '7 days',
          title,
          lede: first.description,
          shortVersion: okItems.map(i => i.plainText).join('\n\n'),
          keyPoints: [],
          whyItMatters: 'Source-only link brief.',
          readTime: `${okItems.length} ${okItems.length === 1 ? 'link' : 'links'}`,
          competitors: category === 'Competition' ? competitors : [],
          attachmentFilenames: okItems.map(i => i.url),
          usedNoteTitles: submittedNotes.map(n => n.title),
          linkBriefItems: linkBriefBatch.items,
        })
        setSelectedSummary(res.summary)
        setSaved(true)
        notify('Saved to your summaries')
        await loadSummaries(false)
      } catch (err) {
        notify(err instanceof ApiClientError ? err.message : 'Unable to save summary.')
      }
      return
    }
    if (!activeResult) return
    try {
      const res = await summariesApi.save({
        summaryId: selectedSummary?.id,
        mode: 'research',
        category,
        brandName: submittedBrandName,
        sector,
        prompt: submittedPrompt,
        dateRange: activeResult.dateRangeUsed,
        title: activeResult.title,
        lede: activeResult.lede,
        shortVersion: activeResult.shortVersion,
        keyPoints: activeResult.keyPoints,
        whyItMatters: activeResult.whyItMatters,
        readTime: activeResult.readTime,
        competitors: category === 'Competition' ? competitors : [],
        attachmentFilenames: submittedAttachments.map(a => a.kind === 'link' ? a.domain : a.file.name),
        usedNoteTitles: submittedNotes.map(n => n.title),
      })
      setSelectedSummary(res.summary)
      setSaved(true)
      notify('Saved to your summaries')
      await loadSummaries(false)
    } catch (err) {
      notify(err instanceof ApiClientError ? err.message : 'Unable to save summary.')
    }
  }

  const removeSummary = async (summary: SummaryRecord) => {
    try {
      await summariesApi.remove(summary.id)
      setSummaries(prev => prev.filter(item => item.id !== summary.id))
      setDeletedNote(null)
      setDeletedSummaryId(summary.id)
      notify('Summary removed')
    } catch (err) {
      notify(err instanceof ApiClientError ? err.message : 'Unable to delete summary.')
    }
  }

  const restoreSummaryById = async (id: string) => {
    try {
      await summariesApi.restore(id)
      setDeletedSummaryId(null)
      await Promise.all([loadSummaries(false), loadSummaries(true)])
      notify('Summary restored')
    } catch (err) {
      notify(err instanceof ApiClientError ? err.message : 'Unable to restore summary.')
    }
  }

  const copySingleBrief = async (item: Extract<LinkBriefItem, { status: 'ok' }>) => {
    try { await navigator.clipboard.writeText(item.plainText) } catch { /* clipboard unavailable */ }
    setCopiedItemId(item.itemId)
    notify('Copied link brief')
    setTimeout(() => setCopiedItemId(prev => (prev === item.itemId ? null : prev)), 2500)
  }

  const copySummary = async () => {
    const text =
      activeMode === 'link_brief' && linkBriefBatch
        ? formatLinkBriefBatchPlainText(linkBriefBatch.items)
        : activeResult
          ? formatFullSummaryText(activeResult, submittedBrandName)
          : ''
    if (!text) return
    try { await navigator.clipboard.writeText(text) } catch { /* clipboard can be unavailable in preview */ }
    setCopied(true); notify('Copied to clipboard'); setTimeout(() => setCopied(false), 2500)
  }

  const shareSummary = async () => {
    const text =
      activeMode === 'link_brief' && linkBriefBatch
        ? formatLinkBriefBatchPlainText(linkBriefBatch.items)
        : activeResult
          ? formatFullSummaryText(activeResult, submittedBrandName)
          : ''
    const title =
      activeMode === 'link_brief' && linkBriefBatch
        ? linkBriefBatch.items.find((i): i is Extract<LinkBriefItem, { status: 'ok' }> => i.status === 'ok')?.headline || 'Briefly Link Briefs'
        : activeResult?.title || 'Briefly Summary'
    if (!text) return
    if (navigator.share) {
      navigator.share({ title, text }).catch(() => {})
    } else {
      try { await navigator.clipboard.writeText(text) } catch { /* fallback */ }
      setCopied(true); notify('Summary copied to share'); setTimeout(() => setCopied(false), 2500)
    }
  }

  const applyAuthenticatedUser = async (user: AuthUser) => {
    const isSameUser = user.email === signedInEmail
    const resumeUnsentComposer = isSameUser && Boolean(prompt.trim() || attachments.length || importedNotes.length)
    if (!isSameUser) {
      setSummaries([]); setDeletedSummaries([]); setNotes([]); setImportedNotes([]); setSubmittedNotes([]); setFollowUpNotes([]); setPrompt(''); setSubmittedPrompt(''); setAttachments([]); setSubmittedAttachments([]); setFollowUp(''); setDeletedNote(null); setNotesReturn(null); setActiveMode('research'); setActiveResult(null); setLinkBriefBatch(null); setRecoveryTextDrafts({}); setRecoveryErrors({}); setGenerationSessionId(null); setLastSentSignature(null)
    }
    const normalizedPrefs = normalizePersonalise(user.preferences)
    setAuthUser(user)
    setSignedInEmail(user.email)
    setTheme(user.theme)
    setPrefs(normalizedPrefs)
    setPrefsDraft(normalizedPrefs)
    if (!resumeUnsentComposer) setComposerPersonalise(normalizedPrefs)
    const [brand, list, noteRes] = await Promise.all([
      brandApi.get().catch(() => null),
      summariesApi.list({ deleted: false }).catch(() => ({ summaries: [] })),
      notesApi.list().catch(() => ({ notes: [] })),
    ])
    if (brand) {
      setBrandConfig(brand)
      if (!resumeUnsentComposer && brand.defaultBrandName) setBrandName(brand.defaultBrandName)
    }
    setSummaries(list.summaries)
    setNotes(noteRes.notes)
    const targetScreen = resumeUnsentComposer ? 'composer' : applyDraftForUser(user, brand, noteRes.notes)
    if (resumeUnsentComposer) draftHydratedUserRef.current = user.id
    setModal(null); setPhase('app'); setScreen(targetScreen); setPassword(''); setFirstLogin(false); setTempPasswordForChange(''); setManualCurrentPassword(''); setNeedsManualCurrentOnFirstLogin(false)
  }

  const login = async (e: React.FormEvent) => {
    e.preventDefault()
    if (authSubmitting) return
    setLoginError('')
    setAuthSubmitting(true)
    try {
      if (!firstLogin) {
        const { user } = await authApi.login(email.trim(), password)
        if (user.mustChangePassword) {
          setAuthUser(user)
          setTempPasswordForChange(password)
          setNeedsManualCurrentOnFirstLogin(false)
          setFirstLogin(true)
          setPassword('')
        } else {
          await applyAuthenticatedUser(user)
        }
      } else {
        const currentPwd = needsManualCurrentOnFirstLogin ? manualCurrentPassword : tempPasswordForChange
        await authApi.changePassword(currentPwd, password)
        const { user } = await authApi.me()
        await applyAuthenticatedUser(user)
        notify('Password updated')
      }
    } catch (err) {
      setLoginError(err instanceof ApiClientError ? err.message : 'Unable to complete sign in. Please try again.')
    } finally {
      setAuthSubmitting(false)
    }
  }

  const logout = async () => {
    await authApi.logout().catch(() => {})
    if (authUser) {
      try { sessionStorage.removeItem(draftKey(authUser.id)) } catch { /* ignore */ }
    }
    draftHydratedUserRef.current = null
    setAuthUser(null); setBrandConfig(null); setSummaries([]); setDeletedSummaries([]); setNotes([]); setImportedNotes([]); setSubmittedNotes([]); setFollowUpNotes([]); setPrompt(''); setSubmittedPrompt(''); setAttachments([]); setSubmittedAttachments([]); setAttachmentError(''); setFollowUp(''); setDeletedNote(null); setDeletedSummaryId(null); setActiveMode('research'); setActiveResult(null); setLinkBriefBatch(null); setRecoveryTextDrafts({}); setRecoveryErrors({}); setGenerationSessionId(null); setLastSentSignature(null); setAppliedPersonalise(null); setComposerPersonalise(DEFAULT_PERSONALISE); setSignedInEmail(''); setEmail(''); setPassword(''); setTempPasswordForChange(''); setManualCurrentPassword(''); setFirstLogin(false); setNeedsManualCurrentOnFirstLogin(false); setLoginError(''); setModal(null); setPhase('welcome')
  }

  const savePreferences = async (nextSettings: PersonaliseSettings = prefsDraft) => {
    if (savingPrefs) return
    setSavingPrefs(true)
    try {
      const payload = { ...nextSettings, extra: nextSettings.steering }
      const res = await profileApi.updatePreferences(payload)
      const normalized = normalizePersonalise(res.preferences)
      setPrefs(normalized)
      setPrefsDraft(normalized)
      setComposerPersonalise(normalized)
      if (authUser) setAuthUser({ ...authUser, preferences: res.preferences })
      setModal(null)
      notify('Preferences saved as your default')
    } catch (err) {
      notify(err instanceof ApiClientError ? err.message : 'Unable to save preferences.')
    } finally {
      setSavingPrefs(false)
    }
  }

  const toggleTheme = async () => {
    const prev = theme
    const next = theme === 'light' ? 'dark' : 'light'
    setTheme(next)
    try {
      const res = await profileApi.updateTheme(next)
      setTheme(res.theme)
      if (authUser) setAuthUser({ ...authUser, theme: res.theme })
    } catch {
      setTheme(prev)
      notify('Unable to save appearance preference.')
    }
  }

  const preferenceEditor = (
    <div>
      <PersonaliseFields value={prefsDraft} onChange={setPrefsDraft} idPrefix="profile" />
      <div className="modal-actions">
        <button type="button" className="text-button" onClick={() => setPrefsDraft(DEFAULT_PERSONALISE)}>Reset</button>
        <button type="button" className="button dark" disabled={savingPrefs} onClick={() => void savePreferences()}>Save as my default</button>
      </div>
    </div>
  )
  const personaliseSummaryTag = formatPersonaliseTag(appliedPersonalise)

  const sectors = brandConfig?.sectors?.length ? brandConfig.sectors : defaultSectors

  return <div className={`app ${theme === 'dark' ? 'dark-theme' : ''}`}>
    <AnimatePresence mode="wait">
    {phase === 'splash' ? <motion.div key="splash" className="splash" initial={reduced ? { opacity: 0 } : { opacity: 0, scale: .96 }} animate={{ opacity: 1, scale: 1 }} exit={{ opacity: 0 }} transition={{ duration: reduced ? .01 : .28, ease: [0.22, 1, 0.36, 1] }}><Logo/><div className="splash-clock"><LocalClock/></div></motion.div> : phase === 'welcome' ? <motion.div key="welcome" className="welcome" initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }} transition={transition}><div className="welcome-top"><Logo/><LocalClock/></div><div className="welcome-center"><motion.div initial={reduced ? { opacity: 0 } : { opacity: 0, y: 16 }} animate={{ opacity: 1, y: 0 }} transition={transition}><h1>Your news,<br/><em>briefed.</em></h1><motion.button className="button dark welcome-button" onClick={() => setModal('login')} initial={{ opacity: 0 }} animate={{ opacity: 1 }} transition={reduced ? { duration: .01 } : { delay: .06 }}>Log in <ArrowRight size={18}/></motion.button><p className="welcome-foot">A private space for your briefings.</p></motion.div></div><div className="welcome-bottom"><span>© BRIEFLY {new Date().getFullYear()}</span></div></motion.div> : <motion.div key="app" className="app-shell" initial={{ opacity: 0 }} animate={{ opacity: 1 }} transition={transition}>
      <aside className={'sidebar ' + (menu ? 'sidebar-open' : '')}>
        <div className="sidebar-logo"><Logo/><IconButton className="mobile-menu-close" label="Close menu" onClick={() => setMenu(false)}><X size={18}/></IconButton></div>
        <button className="sidebar-new" onClick={startNew}><Plus size={18}/><span>New summary</span></button>
        <div className="side-section"><span className="side-label">ACCOUNT</span><button className={'side-link ' + (screen === 'home' ? 'selected' : '')} onClick={() => navigate('home')}><Home size={18}/> Home</button><button className={'side-link ' + (screen === 'notes' ? 'selected' : '')} onClick={() => openNotes()}><BookOpen size={18}/> Notes</button></div>
        <div className="side-section history"><div className="side-label-row"><span className="side-label">RECENT SUMMARIES</span><button onClick={() => navigate('home')}>View all</button></div>{summaries.filter(s => !s.deletedAt).slice(0, 4).map(s => <button key={s.id} className="history-link" onClick={() => openSummary(s)}><FileText size={15}/><span>{s.title}</span></button>)}</div>
        <div className="sidebar-bottom"><button className="account-button" onClick={() => navigate('profile')}><Avatar name={authUser?.displayName}/><span><strong>{authUser?.displayName || 'Account'}</strong></span><MoreHorizontal size={18}/></button></div>
      </aside>
      {menu && <div className="mobile-overlay" onClick={() => setMenu(false)}/>}
      <main className="main-area"><header className="topbar"><div className="topbar-left"><IconButton className="mobile-menu" label="Open menu" onClick={() => setMenu(true)}><Menu size={20}/></IconButton><span className="breadcrumb">Private</span><ChevronRight size={15} className="muted"/><span className="breadcrumb-current">{screen === 'home' ? 'Home' : screen === 'categories' || screen === 'composer' ? 'New summary' : screen === 'result' ? 'Summary' : screen === 'profile' ? 'Profile' : 'Notes'}</span></div><div className="topbar-right"><LocalClock/><button className="top-avatar" onClick={() => navigate('profile')} aria-label="Open profile"><Avatar name={authUser?.displayName}/></button></div></header>
      <AnimatePresence mode="wait"><motion.div key={screen} className="page-wrap" initial={reduced ? { opacity: 0 } : { opacity: 0, x: 12 }} animate={{ opacity: 1, x: 0 }} exit={reduced ? { opacity: 0 } : { opacity: 0, x: -8 }} transition={transition}>
      {screen === 'home' && <div className="home-page"><div className="greeting-row"><div><h1>Home</h1></div><button className="button dark desktop-create" onClick={startNew}><Plus size={17}/> New summary</button></div>
        <div className="section-heading"><div><h2>{showDeleted ? 'Recently deleted' : 'Recent summaries'} <span>{visibleSummaries.length.toString().padStart(2, '0')}</span></h2></div><button className="subtle-link" onClick={startNew}>Make something new <ArrowRight size={15}/></button></div>
        <div className="filter-bar"><label className="search-field"><Search size={17}/><input ref={el => { searchInputRef.current = el; if (el && pendingSearchFocusRef.current) { pendingSearchFocusRef.current = false; requestAnimationFrame(() => el.focus()) } }} aria-label="Search summaries" placeholder="Search your summaries..." value={query} onChange={e => setQuery(e.target.value)}/><span>⌘ K</span></label><div className="filters"><label><span className="sr-only">Category</span><select value={categoryFilter} onChange={e => setCategoryFilter(e.target.value)}><option>All categories</option>{Object.keys(categoryInfo).map(c => <option key={c}>{c}</option>)}</select><ChevronDown size={14}/></label>{!showDeleted && <label><span className="sr-only">Date</span><select value={dateFilter} onChange={e => setDateFilter(e.target.value)}><option>Any time</option><option>Today</option><option>Last 7 days</option><option>Last 30 days</option></select><ChevronDown size={14}/></label>}<label><span className="sr-only">View</span><select value={showDeleted ? 'Deleted (30d)' : 'Saved'} onChange={e => { const nextDeleted = e.target.value === 'Deleted (30d)'; setShowDeleted(nextDeleted); void loadSummaries(nextDeleted) }}><option>Saved</option><option>Deleted (30d)</option></select><ChevronDown size={14}/></label></div></div>
        <div className="summary-list"><AnimatePresence initial={false}>{filtered.map((s, i) => <motion.article key={s.id} layout={!reduced} initial={reduced ? { opacity: 0 } : { opacity: 0, y: 8 }} animate={{ opacity: 1, y: 0 }} exit={reduced ? { opacity: 0 } : { opacity: 0, height: 0, margin: 0 }} transition={{ ...transition, delay: reduced ? 0 : Math.min(i, 6) * .035 }} className="summary-row"><button className="summary-main" disabled={showDeleted} onClick={() => openSummary(s)}><CategoryIcon category={s.category}/><span className="summary-text"><span className="summary-title">{s.title}</span><span className="summary-description">{s.description}</span></span></button><div className="summary-meta"><span className={`category-label ${categoryInfo[s.category].color}`}>{s.category}</span><span>{formatSummaryDate(showDeleted && s.deletedAt ? s.deletedAt : s.createdAt)}</span>{showDeleted ? <button type="button" className="restore-button" onClick={() => void restoreSummaryById(s.id)}><RotateCcw size={13}/> Restore</button> : <><IconButton label={`Delete ${s.title}`} onClick={() => void removeSummary(s)}><Trash2 size={16}/></IconButton><button className="row-arrow" aria-label={`Open ${s.title}`} onClick={() => openSummary(s)}><ArrowRight size={16}/></button></>}</div></motion.article>)}</AnimatePresence>{filtered.length === 0 && <div className="empty-state"><div className="empty-icon"><Newspaper size={24}/></div><h3>{showDeleted ? 'No deleted summaries' : visibleSummaries.length ? 'No summaries found' : 'Create your first summary'}</h3><p>{showDeleted ? 'Deleted summaries can be recovered here for 30 days across your devices.' : visibleSummaries.length ? 'Try a different search or filter.' : 'Start a new summary to see it here.'}</p>{!showDeleted && <button className="button dark" onClick={startNew}><Plus size={16}/> New summary</button>}</div>}</div><div className="library-footer"><span>SHOWING {filtered.length} OF {visibleSummaries.length} SUMMARIES</span></div></div>}
      {screen === 'categories' && <div className="narrow-page category-page"><button className="back-link" onClick={() => navigate('home')}><ArrowLeft size={16}/> Back to home</button><div className="page-intro"><h1>New summary</h1><p>Choose a starting point. You can always change it later.</p></div><div className="category-grid">{(Object.keys(categoryInfo) as Category[]).map((c, i) => <motion.button key={c} className="category-card" onClick={() => { setCategory(c); navigate('composer') }} initial={reduced ? { opacity: 0 } : { opacity: 0, y: 12 }} animate={{ opacity: 1, y: 0 }} transition={{ ...transition, delay: reduced ? 0 : i * .05 }} whileTap={reduced ? undefined : { scale: .97 }}><CategoryIcon category={c} size="large"/><span><strong>{c}</strong><small>{categoryInfo[c].description}</small></span><ArrowRight className="category-arrow" size={18}/></motion.button>)}</div><p className="bottom-hint"><LockKeyhole size={14}/> Your summaries are private to your account.</p></div>}
      {screen === 'composer' && <div className="narrow-page composer-page"><button className="back-link" onClick={() => navigate('categories')}><ArrowLeft size={16}/> All categories</button><div className="page-intro"><h1>New summary</h1><p>Ask about a topic and we’ll find the stories worth knowing.</p></div><div className={'composer-card ' + (draggingFiles ? 'dragging-files' : '')} onDragOver={e => { if (Array.from(e.dataTransfer.types).includes('Files')) { e.preventDefault(); setDraggingFiles(true) } }} onDragLeave={e => { if (!e.currentTarget.contains(e.relatedTarget as Node)) setDraggingFiles(false) }} onDrop={e => { if (e.dataTransfer.files.length) { e.preventDefault(); setDraggingFiles(false); addFiles(e.dataTransfer.files) } }}><div className="composer-category"><CategoryIcon category={category}/><label><span className="sr-only">Change category</span><select value={category} onChange={e => setCategory(e.target.value as Category)}>{Object.keys(categoryInfo).map(c => <option key={c}>{c}</option>)}</select><ChevronDown size={14}/></label><span className={'mode-pill ' + (detectedComposerUrls.length > 0 ? 'active' : '')} aria-live="polite">{detectedComposerUrls.length > 0 ? `Link Brief · ${detectedComposerUrls.length} ${detectedComposerUrls.length === 1 ? 'link' : 'links'}` : 'Research'}</span></div><label className="sr-only" htmlFor="prompt">What should I look for?</label><textarea id="prompt" value={prompt} onChange={e => setPrompt(e.target.value)} onKeyDown={e => { if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) { e.preventDefault(); void generate() } }} placeholder="What should I look for? Or paste article URLs..." rows={4}/><AttachmentChips items={attachments} onRemove={id => { setAttachments(previous => previous.filter(item => item.id !== id)); setAttachmentError('') }}/><NoteChips notes={importedNotes} onPreview={setPreviewNote} onRemove={id => setImportedNotes(previous => previous.filter(note => note.id !== id))}/><div className="composer-context"><div className="composer-brand-row"><label className="brand-inline-field"><span className="sr-only">Your brand name</span><input type="text" maxLength={80} placeholder="Add your brand name (optional)" value={brandName} onChange={e => setBrandName(e.target.value)}/></label><div className="chip-row" aria-label="Sector">{sectors.map(s => <Chip key={s} active={sector === s} onClick={() => setSector(s)}>{s}</Chip>)}</div></div>{category === 'Competition' && <div className="competitor-picker"><span>COMPETITORS</span><div className="chip-row">{availableCompetitors.map(c => <Chip key={c} active={competitors.includes(c)} onClick={() => setCompetitors(competitors.includes(c) ? competitors.filter(x => x !== c) : [...competitors, c])}>{c}</Chip>)}</div><div className="competitor-add-row"><label className="sr-only" htmlFor="custom-competitor">Add competitor</label><input id="custom-competitor" type="text" maxLength={60} placeholder="Add competitor..." value={customCompetitorDraft} onChange={e => setCustomCompetitorDraft(e.target.value)} onKeyDown={e => { if (e.key === 'Enter' && !e.nativeEvent.isComposing) { e.preventDefault(); addCustomCompetitor() } }}/><button type="button" onClick={addCustomCompetitor}>Add</button></div></div>}</div>{showLinkField && <div className="attachment-link-field"><label className="sr-only" htmlFor="attachment-url">Link URL</label><input id="attachment-url" type="url" placeholder="https://example.com" value={linkDraft} onChange={e => setLinkDraft(e.target.value)} onKeyDown={e => { if (e.key === 'Enter' && !e.nativeEvent.isComposing) { e.preventDefault(); addLink() } }}/><button type="button" onClick={addLink}>Add link</button><IconButton label="Close link field" onClick={() => { setShowLinkField(false); setAttachmentError('') }}><X size={16}/></IconButton></div>}{attachmentError && <p className="attachment-error" role="alert">{attachmentError}</p>}<div className="composer-bottom"><div className="composer-tools"><div className="attach-wrap" onKeyDown={e => { if (e.key === 'Escape') setAttachMenu(false) }}><button type="button" className="tool-select" aria-haspopup="true" aria-expanded={attachMenu} aria-controls={attachMenu ? "attach-options" : undefined} onClick={() => setAttachMenu(!attachMenu)}><Plus size={15}/> Attach</button>{attachMenu && <div className="attach-menu" id="attach-options"><button type="button" onClick={() => { setAttachMenu(false); pdfInput.current?.click() }}><FileText size={16}/> PDF</button><button type="button" onClick={() => { setAttachMenu(false); imageInput.current?.click() }}><ImageIcon size={16}/> Image</button><button type="button" onClick={() => { setAttachMenu(false); setShowLinkField(true); setAttachmentError('') }}><Link2 size={16}/> Link</button></div>}<input ref={pdfInput} type="file" accept=".pdf,application/pdf" multiple hidden onChange={e => { if (e.target.files) addFiles(e.target.files); e.target.value = '' }}/><input ref={imageInput} type="file" accept="image/jpeg,image/png,image/webp,.jpg,.jpeg,.png,.webp" multiple hidden onChange={e => { if (e.target.files) addFiles(e.target.files); e.target.value = '' }}/></div><PersonalisePicker value={composerPersonalise} onChange={setComposerPersonalise} onSaveDefault={savePreferences} savingDefault={savingPrefs}/><NotePicker notes={notes} category={category} imported={importedNotes} onImport={setImportedNotes} onOpenLibrary={() => openNotes(category)}/></div>{loading ? <button type="button" className="send-button stop" onClick={stopGeneration} aria-label="Stop generating"><span/></button> : <button type="button" className="send-button" disabled={!prompt.trim() && !attachments.length && !importedNotes.length} onClick={() => void generate()} aria-label="Create summary"><ArrowUp size={21}/></button>}</div></div>{loading ? <div className="loading-block" role="status"><div className="loading-line"><LoaderCircle size={18} className="spin"/><strong>{['Searching for stories', 'Reading the sources', 'Summarising what matters'][step]}</strong><span> · This won’t take long</span></div><div className="skeleton"/><div className="skeleton short"/></div> : <div className="suggestions"><span>Suggestions</span><div className="chip-row">{categoryInfo[category].suggestions.map(s => <button className="suggestion-chip" key={s} onClick={() => setPrompt(s)}><Plus size={14}/>{s}</button>)}</div></div>}</div>}
      {screen === 'result' && <div className={'result-layout ' + (activeMode === 'link_brief' ? 'single-column' : '')}><div className="result-main"><button className="back-link" onClick={() => navigate(selectedSummary ? 'home' : 'composer')}><ArrowLeft size={16}/> {selectedSummary ? 'Back to summaries' : 'Back to your question'}</button>{resultState ? <div className="empty-state result-error"><div className="empty-icon"><CircleHelp size={24}/></div><h2>{resultState === 'no-news' ? 'No recent news found' : resultState === 'no-sources' ? 'No reliable sources found' : resultState === 'discovery-unavailable' ? 'Live web discovery unavailable' : resultState === 'needs-source' ? 'Attach a link or file' : resultState === 'limit' ? 'Daily limit reached' : resultState === 'rate-limit' ? 'Too many requests right now' : resultState === 'offline' ? 'You’re offline' : resultState === 'session' ? 'Your session has expired' : 'Something went wrong'}</h2><p>{resultState === 'no-news' ? 'There weren’t enough recent stories for this search. Try a wider date range.' : resultState === 'no-sources' ? 'No verified news links matched this window. Try expanding to 30 days or edit your question.' : resultState === 'discovery-unavailable' ? (activeResult?.groundingNotice || 'Live web news discovery is unavailable on the current Free Tier key or quota. Paste article links directly into Link Brief Mode to generate briefs.') : resultState === 'needs-source' ? 'Live web search is disabled right now. Paste a URL (https://...) or attach a link or file to summarise.' : resultState === 'limit' ? 'You’ve used your summaries for today. Please come back tomorrow.' : resultState === 'rate-limit' ? 'Search quota is temporarily busy. Wait a moment and try again; your question is safe.' : resultState === 'offline' ? 'Check your connection and try again. Your question is safe.' : resultState === 'session' ? 'Please log in again. Your question is still here.' : 'Your question is safe. Please give it another try.'}</p><div className="result-error-actions">{resultState === 'discovery-unavailable' ? <><button type="button" className="button dark" onClick={() => { setResultState(''); setScreen('composer'); void generate(submittedPrompt, submittedAttachments, submittedNotes) }}>Retry</button><button type="button" className="button secondary" onClick={() => { setResultState(''); setShowLinkField(true); setScreen('composer') }}>Paste article links</button></> : resultState === 'no-sources' ? <>{range !== '30 days' && <button type="button" className="button dark" onClick={() => { setResultState(''); setScreen('composer'); void generate(submittedPrompt, submittedAttachments, submittedNotes, '30 days') }}>Try 30 days</button>}<button type="button" className={range === '30 days' ? 'button dark' : 'button secondary'} onClick={() => { setResultState(''); setScreen('composer') }}>Back to composer</button></> : <button type="button" className="button dark" onClick={() => { if (resultState === 'session') { setPhase('welcome'); setModal('login') } else if (resultState === 'no-news') { setResultState(''); setScreen('composer'); void generate(submittedPrompt, submittedAttachments, submittedNotes, '30 days') } else if (resultState === 'offline' || resultState === 'error' || resultState === 'rate-limit') { setResultState(''); setScreen('composer'); void generate(submittedPrompt, submittedAttachments, submittedNotes) } else { setResultState(''); setScreen('composer') } }}>{resultState === 'no-news' ? 'Try 30 days' : resultState === 'session' ? 'Log in' : resultState === 'needs-source' || resultState === 'limit' ? 'Back to composer' : 'Retry'}</button>}</div></div> : activeMode === 'link_brief' && linkBriefBatch ? <motion.div className="result-content" initial={{ opacity: 0, y: reduced ? 0 : 12 }} animate={{ opacity: 1, y: 0 }} transition={transition}><div className="result-topline"><span className={`category-label ${categoryInfo[category].color}`}>{category}</span><span>Link Brief · {linkBriefBatch.items.filter(i => i.status === 'ok').length}/{linkBriefBatch.items.length} ready</span>{personaliseSummaryTag && <span className="personalise-tag">{personaliseSummaryTag}</span>}</div><div className="link-brief-list">{linkBriefBatch.items.map(item => item.status === 'ok' ? <article className="link-brief-card" key={item.itemId}><h2>{item.headline}</h2><a className="link-brief-url" href={item.url} target="_blank" rel="noreferrer">{item.url} <ExternalLink size={12}/></a><p className="link-brief-description">{item.description}</p><div className="link-brief-card-actions"><button type="button" onClick={() => void copySingleBrief(item)}>{copiedItemId === item.itemId ? <Check size={15}/> : <Copy size={15}/>} {copiedItemId === item.itemId ? 'Copied' : 'Copy'}</button></div></article> : <article className="link-brief-card failed" key={item.itemId}><a className="link-brief-url" href={item.url} target="_blank" rel="noreferrer">{item.url} <ExternalLink size={12}/></a><p className="link-brief-error" role="alert">{item.message}</p>{recoveryErrors[item.itemId] && <p className="attachment-error" role="alert">{recoveryErrors[item.itemId]}</p>}<div className="link-brief-recovery"><div className="link-brief-recovery-actions"><button type="button" className="tool-select" disabled={recoveringItemId === item.itemId} onClick={() => void retryFailedBriefUrl(item)}><RefreshCw size={14}/> {recoveringItemId === item.itemId ? 'Working...' : 'Retry link'}</button><label className="tool-select link-brief-upload"><FileText size={14}/> Upload PDF<input type="file" accept=".pdf,application/pdf" hidden disabled={recoveringItemId === item.itemId} onChange={e => { const f = e.target.files?.[0]; if (f) void submitFallbackPdf(item, f); e.target.value = '' }}/></label></div><label className="sr-only" htmlFor={`fallback-text-${item.itemId}`}>Paste article text</label><textarea id={`fallback-text-${item.itemId}`} className="link-brief-paste" rows={3} placeholder="Paste the article text here..." value={recoveryTextDrafts[item.itemId] || ''} onChange={e => setRecoveryTextDrafts(prev => ({ ...prev, [item.itemId]: e.target.value }))}/><button type="button" className="button dark" disabled={recoveringItemId === item.itemId || !(recoveryTextDrafts[item.itemId] || '').trim()} onClick={() => void submitFallbackText(item)}>Generate brief</button></div></article>)}</div><div className="result-actions"><button disabled={!linkBriefBatch.items.some(i => i.status === 'ok')} onClick={() => void copySummary()}>{copied ? <Check size={16}/> : <Copy size={16}/>} {copied ? 'Copied' : 'Copy all'}</button><button disabled={!linkBriefBatch.items.some(i => i.status === 'ok')} onClick={() => void shareSummary()}><Link2 size={16}/> Share</button><button disabled={!linkBriefBatch.items.some(i => i.status === 'ok')} onClick={() => void saveSummary()}>{saved ? <Check size={16}/> : <Bookmark size={16}/>} {saved ? 'Saved' : 'Save'}</button><button onClick={() => { setScreen('composer'); void generate(submittedPrompt, submittedAttachments, submittedNotes) }}><RefreshCw size={16}/> Regenerate</button></div><div className="follow-up"><label htmlFor="followup">Keep the conversation going</label><p>Ask a follow-up to refine these briefs.</p><div className="follow-up-input"><input id="followup" placeholder="Refine phrasing or focus from these articles..." value={followUp} onChange={e => setFollowUp(e.target.value)} onKeyDown={e => { if (e.key === 'Enter' && !e.nativeEvent.isComposing) { e.preventDefault(); void sendFollowUp() } }}/><button className="send-button" disabled={(!followUp.trim() && !followUpNotes.length) || loading} aria-label="Send follow-up" onClick={() => void sendFollowUp()}><ArrowUp size={18}/></button></div></div></motion.div> : activeResult && <><div className="request-bubble"><span>YOU ASKED</span>{submittedPrompt && <p>{submittedPrompt}</p>}<AttachmentChips items={submittedAttachments}/>{submittedNotes.length > 0 && <div className="used-notes"><span>NOTES USED</span><NoteChips notes={submittedNotes} onPreview={setPreviewNote}/></div>}{submittedPrompt && <button className="save-request-note" onClick={() => openNoteEditor(undefined, submittedPrompt, category)}><BookOpen size={14}/> Save as note</button>}</div><motion.div className="result-content" initial={{ opacity: 0, y: reduced ? 0 : 12 }} animate={{ opacity: 1, y: 0 }} transition={transition}><div className="result-topline"><span className={`category-label ${categoryInfo[category].color}`}>{category}</span><span>{activeResult.dateRangeUsed}</span>{personaliseSummaryTag && <span className="personalise-tag">{personaliseSummaryTag}</span>}</div><h1>{activeResult.title}</h1><p className="result-lede">{activeResult.lede}</p><div className="result-byline"><img className="mini-logo" src="/briefly-mark.svg" alt=""/><span>Prepared by Briefly</span><span>·</span><span>{activeResult.readTime}</span><span>·</span><span>{formatSummaryDate(selectedSummary?.createdAt || new Date().toISOString())}</span></div>{activeResult.groundingNotice && <div className="grounding-notice" role="status"><CircleHelp size={15}/><div className="grounding-notice-body"><span>{activeResult.groundingNotice}</span>{activeResult.discoveryUnavailable && <div className="grounding-notice-actions"><button type="button" className="tool-select" onClick={() => { setScreen('composer'); void generate(submittedPrompt, submittedAttachments, submittedNotes) }}>Retry</button><button type="button" className="tool-select" onClick={() => { setShowLinkField(true); setScreen('composer') }}>Paste article links</button></div>}</div></div>}<div className="result-rule"/><section><h2>The short version</h2><p>{activeResult.shortVersion}</p></section>{activeResult.discoveredStories && activeResult.discoveredStories.length > 0 && <section className="discovery-section" aria-label="Discovered news"><div className="discovery-section-head"><h2>Discovered news <span>{activeResult.discoveredStories.length.toString().padStart(2, '0')}</span></h2>{selectedStoryUrls.length > 0 && <motion.button type="button" className="button dark discovery-batch-btn" initial={reduced ? { opacity: 0 } : { opacity: 0, y: 6 }} animate={{ opacity: 1, y: 0 }} transition={reduced ? { duration: 0.01 } : { duration: 0.18, ease: [0.23, 1, 0.32, 1] }} onClick={() => void summariseDiscoveredLinks(selectedStoryUrls)}>Summarise selected ({selectedStoryUrls.length})</motion.button>}</div><div className="link-brief-list">{activeResult.discoveredStories.map((story, idx) => <motion.article className="link-brief-card discovery-card" key={story.id} initial={reduced ? { opacity: 0 } : { opacity: 0, y: 8 }} animate={{ opacity: 1, y: 0 }} transition={reduced ? { duration: 0.01 } : { duration: 0.2, delay: Math.min(idx, 5) * 0.03, ease: [0.23, 1, 0.32, 1] }}><div className="discovery-card-top"><label className="discovery-select"><input type="checkbox" checked={selectedStoryUrls.includes(story.url)} onChange={() => toggleStorySelection(story.url)}/><span>Select</span></label>{(story.publisher || story.publishedDate) && <span className="discovery-card-meta">{[story.publisher, story.publishedDate].filter(Boolean).join(' · ')}</span>}</div><h3>{story.headline}</h3><p className="link-brief-description">{story.details}</p><a className="link-brief-url" href={story.url} target="_blank" rel="noreferrer">{story.sourceTitle || story.publisher || story.url} <ExternalLink size={12}/></a><div className="link-brief-card-actions"><button type="button" className="discovery-summarise-btn" onClick={() => void summariseDiscoveredLinks([story.url])}>Summarise</button></div></motion.article>)}</div></section>}{activeResult.keyPoints.length > 0 && <section><h2>Key points</h2><ul>{activeResult.keyPoints.map((kp, i) => <li key={i}><strong>{kp.lead}</strong> {kp.body}</li>)}</ul></section>}<section className="why-card"><span><Sparkles size={18}/></span><div><h2>{submittedBrandName ? `Why it matters for ${submittedBrandName}` : 'Why it matters for your brand'}</h2><p>{activeResult.whyItMatters}</p></div></section>{!activeResult.discoveryUnavailable && <div className="mobile-sources"><SourceList sources={activeResult.sources} searchSuggestionsHtml={activeResult.searchSuggestionsHtml} openedFromSaved={openedFromSaved} hasUploadedFiles={submittedAttachments.some(a => a.kind !== 'link')} expanded={expandedSource} setExpanded={setExpandedSource} onRegenerate={() => { setScreen('composer'); void generate(submittedPrompt, submittedAttachments, submittedNotes) }}/></div>}<div className="result-actions"><button onClick={() => void copySummary()}>{copied ? <Check size={16}/> : <Copy size={16}/>} {copied ? 'Copied' : 'Copy'}</button><button onClick={() => void shareSummary()}><Link2 size={16}/> Share</button><button onClick={() => void saveSummary()}>{saved ? <Check size={16}/> : <Bookmark size={16}/>} {saved ? 'Saved' : 'Save'}</button><button onClick={() => { setScreen('composer'); void generate(submittedPrompt, submittedAttachments, submittedNotes) }}><RefreshCw size={16}/> Regenerate</button></div><div className="follow-up"><label htmlFor="followup">Keep the conversation going</label><p>Ask a follow-up to refine this summary.</p><div className="follow-up-input"><input id="followup" placeholder="Ask a follow-up question..." value={followUp} onChange={e => setFollowUp(e.target.value)} onKeyDown={e => { if (e.key === 'Enter' && !e.nativeEvent.isComposing) { e.preventDefault(); void sendFollowUp() } }}/><button className="send-button" disabled={(!followUp.trim() && !followUpNotes.length) || loading} aria-label="Send follow-up" onClick={() => void sendFollowUp()}><ArrowUp size={18}/></button></div><NoteChips notes={followUpNotes} onPreview={setPreviewNote} onRemove={id => setFollowUpNotes(previous => previous.filter(note => note.id !== id))}/><div className="follow-up-tools"><NotePicker notes={notes} category={category} imported={followUpNotes} onImport={setFollowUpNotes} onOpenLibrary={() => openNotes(category)}/><button className="tool-select" disabled={!followUp.trim()} onClick={() => openNoteEditor(undefined, followUp, category)}><BookOpen size={15}/> Save as note</button></div></div></motion.div></>}</div>{!resultState && (activeMode === 'research' || activeMode === 'discovery') && activeResult && !activeResult.discoveryUnavailable && <aside className="sources-panel"><SourceList sources={activeResult.sources} searchSuggestionsHtml={activeResult.searchSuggestionsHtml} openedFromSaved={openedFromSaved} hasUploadedFiles={submittedAttachments.some(a => a.kind !== 'link')} expanded={expandedSource} setExpanded={setExpandedSource} onRegenerate={() => { setScreen('composer'); void generate(submittedPrompt, submittedAttachments, submittedNotes) }}/></aside>}</div>}
      {screen === 'profile' && <div className="settings-page"><button className="back-link" onClick={() => navigate('home')}><ArrowLeft size={16}/> Back to home</button><div className="settings-heading"><h1>Profile</h1></div><div className="settings-card profile-card"><Avatar name={authUser?.displayName} size="big"/><div><h2>{authUser?.displayName || 'Account'}</h2><p>{authUser?.email || ''}</p></div></div><div className="settings-card settings-list"><h2>Preferences</h2><button onClick={() => { setPrefsDraft(prefs); setModal('preferences') }}><span><SlidersHorizontal size={18}/> Default summary preferences</span><span>{prefs.focus} <ChevronRight size={17}/></span></button><button onClick={() => void toggleTheme()}><span>{theme === 'light' ? <Sun size={18}/> : <Moon size={18}/>} Appearance</span><span>{theme === 'light' ? 'Light' : 'Dark'} <ChevronRight size={17}/></span></button><button onClick={() => setModal('password')}><span><LockKeyhole size={18}/> Change password</span><ChevronRight size={17}/></button><button onClick={() => setModal('logout')}><span><LogOut size={18}/> Log out</span><ChevronRight size={17}/></button></div></div>}
      {screen === 'notes' && <NotesPage onBack={notesReturn ? () => navigate(notesReturn) : undefined} backLabel={notesReturn === 'result' ? 'Back to summary' : 'Back to composer'} notes={notes} category={notesCategory} setCategory={setNotesCategory} onNew={() => openNoteEditor()} onEdit={note => openNoteEditor(note)} onDuplicate={note => void duplicateNote(note)} onDelete={note => void deleteNote(note)}/>} 
      </motion.div></AnimatePresence></main>
      <nav className="mobile-nav" aria-label="Main navigation"><button className={screen === 'home' ? 'active' : ''} onClick={() => navigate('home')}><Home size={19}/> Home</button><button className={screen === 'categories' || screen === 'composer' ? 'active' : ''} onClick={startNew}><Plus size={20}/> New</button><button className={screen === 'notes' ? 'active' : ''} onClick={() => openNotes()}><BookOpen size={19}/> Notes</button></nav>
    </motion.div>}</AnimatePresence>
    <AnimatePresence>{modal === 'login' && <ModalShell showLogo title={firstLogin ? 'Set your password' : 'Welcome back'} close={() => { if (firstLogin) { void logout() } else { setModal(null); setLoginError(''); setFirstLogin(false) } }}><p className="modal-description">{firstLogin ? 'Choose a new password to make your account yours.' : 'Good to have you here. Log in to your private account.'}</p><form className="login-form" onSubmit={login}>{!firstLogin && <Field label="Email address" type="email" autoComplete="email" value={email} onChange={e => setEmail(e.target.value)} placeholder="you@company.com" required/>}{firstLogin && needsManualCurrentOnFirstLogin && <Field label="Temporary password" type="password" autoComplete="current-password" value={manualCurrentPassword} onChange={e => { setManualCurrentPassword(e.target.value); setLoginError('') }} placeholder="Enter your temporary password" required/>}<div className="field-label"><label htmlFor="login-password">{firstLogin ? 'New password' : 'Password'}</label><span className="password-wrap"><input id="login-password" type={showPassword ? 'text' : 'password'} value={password} onChange={e => { setPassword(e.target.value); setLoginError('') }} placeholder={firstLogin ? 'Choose a new password' : 'Enter your password'} autoComplete={firstLogin ? 'new-password' : 'current-password'} required/><IconButton label={showPassword ? 'Hide password' : 'Show password'} onClick={() => setShowPassword(!showPassword)}>{showPassword ? <EyeOff size={18}/> : <Eye size={18}/>}</IconButton></span></div>{firstLogin && <p className="password-rules"><Check size={15}/> At least 12 characters. Use a password you don’t use elsewhere.</p>}{loginError && <motion.p className="form-error" role="alert" animate={reduced ? {} : { x: [0, -5, 5, -3, 0] }} transition={{ duration: .25 }}>{loginError}</motion.p>}<button className="button dark full" disabled={authSubmitting || (!firstLogin ? !email.includes('@') || !password : password.length < 12 || (needsManualCurrentOnFirstLogin && !manualCurrentPassword))}>{firstLogin ? 'Set password' : 'Continue'} <ArrowRight size={17}/></button></form>{!firstLogin && <p className="login-help">Forgot password? <strong>Ask your admin.</strong></p>}</ModalShell>}
    {modal === 'preferences' && <ModalShell title="Make it yours" close={() => setModal(null)} wide dirty={JSON.stringify(prefs) !== JSON.stringify(prefsDraft)}><p className="modal-description">Choose your default summary preferences.</p>{preferenceEditor}</ModalShell>}
    {modal === 'logout' && <ModalShell title="Log out?" close={() => setModal(null)}><p className="modal-description">You can log back in at any time.</p><div className="modal-actions"><button className="button secondary" onClick={() => setModal(null)}>Stay logged in</button><button className="button dark" onClick={() => void logout()}>Log out</button></div></ModalShell>}
    {modal === 'password' && <ModalShell title="Change password" close={() => setModal(null)}><PasswordForm onSave={() => { setModal(null); notify('Password updated') }}/></ModalShell>}
    </AnimatePresence>
    <AnimatePresence>{noteDraft && <ModalShell title={noteDraft.id ? 'Edit note' : 'New note'} close={() => setNoteDraft(null)} dirty={JSON.stringify(noteDraft) !== noteOriginal}>
      <form className="login-form note-editor" onSubmit={e => { e.preventDefault(); void saveNote() }}><label className="field-label">Category<select value={noteDraft.category} onChange={e => setNoteDraft({ ...noteDraft, category: e.target.value as Category })}>{Object.keys(categoryInfo).map(item => <option key={item}>{item}</option>)}</select></label><Field label="Title" maxLength={120} value={noteDraft.title} onChange={e => setNoteDraft({ ...noteDraft, title: e.target.value })} placeholder="Give this note a title" required/><div className="field-label"><label htmlFor="note-text">Note</label><textarea id="note-text" value={noteDraft.text} maxLength={1000} onChange={e => setNoteDraft({ ...noteDraft, text: e.target.value })} placeholder="Write a note to use later..." required/><span className="character-count" aria-hidden="true">{noteDraft.text.length}/1,000</span></div>{noteWarning && <p className="note-warning">{noteWarning}</p>}<button className="button dark full" disabled={noteSaving || !noteDraft.title.trim() || !noteDraft.text.trim()}>Save note</button></form>
    </ModalShell>}{previewNote && <ModalShell title={previewNote.title} close={() => setPreviewNote(null)}><p className="note-preview-category">{previewNote.category}</p><p className="note-preview-text">{previewNote.text}</p></ModalShell>}</AnimatePresence>
    <AnimatePresence>{toast && <motion.div className="toast" role="status" initial={reduced ? { opacity: 0 } : { opacity: 0, y: 10 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0 }} transition={transition}><Check size={17}/>{toast}{deletedSummaryId && toast === 'Summary removed' && <button onClick={() => void restoreSummaryById(deletedSummaryId)}>Undo</button>}{deletedNote && toast === 'Note removed' && <button onClick={() => void restoreDeletedNote()}>Undo</button>}</motion.div>}</AnimatePresence>
  </div>
}

function PasswordForm({ onSave }: { onSave: () => void }) {
  const [current, setCurrent] = useState('')
  const [next, setNext] = useState('')
  const [error, setError] = useState('')
  const [saving, setSaving] = useState(false)
  const submit = async (e: React.FormEvent) => {
    e.preventDefault()
    if (saving) return
    setError('')
    setSaving(true)
    try {
      await authApi.changePassword(current, next)
      onSave()
    } catch (err) {
      setError(err instanceof ApiClientError ? err.message : 'Unable to update password.')
    } finally {
      setSaving(false)
    }
  }
  return <form className="login-form" onSubmit={submit}><p className="modal-description">Choose a password with at least 12 characters.</p><Field label="Current password" type="password" autoComplete="current-password" value={current} onChange={e => { setCurrent(e.target.value); setError('') }} required/><Field label="New password" type="password" autoComplete="new-password" minLength={12} value={next} onChange={e => { setNext(e.target.value); setError('') }} required/>{error && <p className="form-error" role="alert">{error}</p>}<button className="button dark full" disabled={saving || !current || next.length < 12}>Update password</button></form>
}

function SourceList({
  sources,
  searchSuggestionsHtml,
  openedFromSaved,
  hasUploadedFiles,
  expanded,
  setExpanded,
  onRegenerate,
}: {
  sources: GroundedSource[]
  searchSuggestionsHtml: string | null
  openedFromSaved: boolean
  hasUploadedFiles: boolean
  expanded: number | null
  setExpanded: (n: number | null) => void
  onRegenerate: () => void
}) {
  return <div className="source-list">
    <div className="source-heading"><h2>Sources <span>{sources.length.toString().padStart(2, '0')}</span></h2></div>
    {openedFromSaved ? <div className="sources-empty">
      <p>Regenerate for current sources</p>
      <button type="button" className="restore-button" style={{ marginTop: 10 }} onClick={onRegenerate}><RefreshCw size={13}/> Regenerate</button>
    </div> : sources.length === 0 ? <div className="sources-empty">{hasUploadedFiles ? 'Summarised from your uploaded files' : 'No reliable sources found'}</div> : sources.map((source, i) => <div className="source-card" key={source.url}>
      <button onClick={() => setExpanded(expanded === i ? null : i)} aria-expanded={expanded === i}>
        <span className="source-num">{(i + 1).toString().padStart(2, '0')}</span>
        <span>{source.publisher && <strong>{source.publisher}</strong>}{source.date && <small>{source.date}</small>}<b>{source.title}</b></span>
        <ChevronDown size={15}/>
      </button>
      {expanded === i && <div className="source-expanded"><a href={source.url} target="_blank" rel="noreferrer">Visit source <ExternalLink size={13}/></a></div>}
    </div>)}
    {searchSuggestionsHtml && <div className="search-suggestions-box">
      <div className="search-suggestions-head"><Search size={16}/><strong>Google Search Suggestions</strong></div>
      <iframe className="search-suggestions-frame" title="Google Search Suggestions" sandbox="allow-popups allow-popups-to-escape-sandbox" srcDoc={searchSuggestionsHtml}/>
    </div>}
  </div>
}
