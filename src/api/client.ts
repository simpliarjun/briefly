import type {
  AuthUser,
  BrandConfigResponse,
  Category,
  DailyQuota,
  GeneratedSummaryPayload,
  KeyPoint,
  LinkBriefItem,
  NoteRecord,
  PersonaliseSettings,
  SummaryMode,
  SummaryRecord,
  UserPreferences,
} from '../types'

export class ApiClientError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
  ) {
    super(message)
    this.name = 'ApiClientError'
  }
}

async function apiRequest<T>(url: string, options: RequestInit = {}): Promise<T> {
  const method = (options.method || 'GET').toUpperCase()
  const headers = new Headers(options.headers)

  if (['POST', 'PUT', 'PATCH', 'DELETE'].includes(method)) {
    headers.set('X-Requested-With', 'fetch')
  }
  if (options.body && !(options.body instanceof FormData) && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json')
  }

  let response: Response
  try {
    response = await fetch(url, {
      ...options,
      method,
      headers,
      credentials: 'include',
    })
  } catch (err) {
    if (err instanceof DOMException && err.name === 'AbortError') {
      throw err
    }
    throw new ApiClientError(
      0,
      navigator.onLine ? 'NETWORK_ERROR' : 'OFFLINE',
      navigator.onLine ? 'Network request failed.' : 'You appear to be offline.',
    )
  }

  if (response.status === 204) {
    return undefined as T
  }

  const contentType = response.headers.get('content-type') || ''
  const data = contentType.includes('application/json') ? await response.json() : null

  if (!response.ok) {
    const code = data?.error?.code || 'HTTP_ERROR'
    const message = data?.error?.message || 'Something went wrong. Please try again.'
    throw new ApiClientError(response.status, code, message)
  }

  return data as T
}

export const authApi = {
  me: () => apiRequest<{ user: AuthUser }>('/api/auth/me'),
  login: (email: string, password: string) =>
    apiRequest<{ user: AuthUser }>('/api/auth/login', {
      method: 'POST',
      body: JSON.stringify({ email, password }),
    }),
  logout: () =>
    apiRequest<void>('/api/auth/logout', {
      method: 'POST',
    }),
  changePassword: (currentPassword: string, newPassword: string) =>
    apiRequest<{ ok: boolean }>('/api/auth/change-password', {
      method: 'POST',
      body: JSON.stringify({ currentPassword, newPassword }),
    }),
}

export const brandApi = {
  get: () => apiRequest<BrandConfigResponse>('/api/brand'),
}

export const summariesApi = {
  list: (params: { q?: string; category?: string; range?: string; deleted?: boolean } = {}) => {
    const qs = new URLSearchParams()
    if (params.q) qs.set('q', params.q)
    if (params.category) qs.set('category', params.category)
    if (params.range) qs.set('range', params.range)
    if (params.deleted) qs.set('deleted', 'true')
    const suffix = qs.toString() ? `?${qs.toString()}` : ''
    return apiRequest<{ summaries: SummaryRecord[] }>(`/api/summaries${suffix}`)
  },
  get: (id: string) => apiRequest<{ summary: SummaryRecord }>(`/api/summaries/${id}`),
  generate: (
    payload: {
      mode?: SummaryMode | 'auto'
      category: Category
      prompt: string
      brandName: string
      sector: string
      competitors: string[]
      dateRange: '7 days' | '30 days'
      timeZone: string
      noteIds: string[]
      links: string[]
      personalise?: PersonaliseSettings
    },
    files: File[] = [],
    signal?: AbortSignal,
  ) => {
    let body: BodyInit
    if (files.length > 0) {
      const form = new FormData()
      form.append('payload', JSON.stringify(payload))
      for (const file of files) {
        form.append('files', file)
      }
      body = form
    } else {
      body = JSON.stringify(payload)
    }
    return apiRequest<{
      generationSessionId: string
      mode?: SummaryMode
      result?: GeneratedSummaryPayload
      batchId?: string
      items?: LinkBriefItem[]
      plainText?: string
      personalise?: PersonaliseSettings
      dailyQuota: DailyQuota
    }>('/api/summaries/generate', {
      method: 'POST',
      body,
      signal,
    })
  },
  followUp: (
    payload: {
      generationSessionId: string
      followUpPrompt: string
      noteIds: string[]
      personalise?: PersonaliseSettings
    },
    signal?: AbortSignal,
  ) =>
    apiRequest<{
      generationSessionId: string
      mode?: SummaryMode
      result?: GeneratedSummaryPayload
      batchId?: string
      items?: LinkBriefItem[]
      plainText?: string
      personalise?: PersonaliseSettings
      dailyQuota: DailyQuota
    }>('/api/summaries/follow-up', {
      method: 'POST',
      body: JSON.stringify(payload),
      signal,
    }),
  resetSession: (generationSessionId?: string | null) =>
    apiRequest<void>('/api/summaries/session/reset', {
      method: 'POST',
      body: JSON.stringify(generationSessionId ? { generationSessionId } : {}),
    }),
  save: (payload: {
    summaryId?: string
    mode?: SummaryMode
    category: Category
    brandName: string
    sector: string
    prompt: string
    dateRange: string
    title: string
    lede: string
    shortVersion: string
    keyPoints: KeyPoint[]
    whyItMatters: string
    readTime: string
    competitors: string[]
    attachmentFilenames: string[]
    usedNoteTitles: string[]
    linkBriefItems?: LinkBriefItem[]
  }) =>
    apiRequest<{ summary: SummaryRecord }>('/api/summaries', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  remove: (id: string) =>
    apiRequest<{ ok: boolean; recoverableDays: number }>(`/api/summaries/${id}`, {
      method: 'DELETE',
    }),
  restore: (id: string) =>
    apiRequest<{ summary: SummaryRecord }>(`/api/summaries/${id}/restore`, {
      method: 'POST',
    }),
}

export const briefsApi = {
  retryUrl: (payload: {
    batchId?: string
    itemId: string
    url: string
    category: Category
    sector?: string
    personalise?: PersonaliseSettings
    existingDescriptions?: string[]
  }) =>
    apiRequest<{ item: LinkBriefItem; dailyQuota: DailyQuota }>('/api/briefs/retry-url', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  fallback: (
    payload: {
      batchId?: string
      itemId: string
      originalUrl: string
      category: Category
      sector?: string
      personalise?: PersonaliseSettings
      pastedText?: string
      existingDescriptions?: string[]
    },
    file?: File,
  ) => {
    let body: BodyInit
    if (file) {
      const form = new FormData()
      form.append('payload', JSON.stringify(payload))
      form.append('file', file)
      body = form
    } else {
      body = JSON.stringify(payload)
    }
    return apiRequest<{ item: LinkBriefItem; dailyQuota: DailyQuota }>('/api/briefs/fallback', {
      method: 'POST',
      body,
    })
  },
}

export const notesApi = {
  list: () => apiRequest<{ notes: NoteRecord[] }>('/api/notes'),
  create: (payload: { category: Category; title: string; text: string }) =>
    apiRequest<{ note: NoteRecord }>('/api/notes', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  update: (
    id: string,
    payload: Partial<{ category: Category; title: string; text: string }>,
  ) =>
    apiRequest<{ note: NoteRecord }>(`/api/notes/${id}`, {
      method: 'PATCH',
      body: JSON.stringify(payload),
    }),
  remove: (id: string) =>
    apiRequest<void>(`/api/notes/${id}`, {
      method: 'DELETE',
    }),
}

export const profileApi = {
  updatePreferences: (preferences: UserPreferences) =>
    apiRequest<{ preferences: UserPreferences }>('/api/profile/preferences', {
      method: 'PATCH',
      body: JSON.stringify(preferences),
    }),
  updateTheme: (theme: 'light' | 'dark') =>
    apiRequest<{ theme: 'light' | 'dark' }>('/api/profile/theme', {
      method: 'PATCH',
      body: JSON.stringify({ theme }),
    }),
}
