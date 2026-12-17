export type Category = 'Brand' | 'Industry' | 'Competition' | 'General'
export type SummaryMode = 'research' | 'link_brief' | 'discovery'

export type LinkBriefItem =
  | {
      itemId: string
      status: 'ok'
      url: string
      headline: string
      description: string
      plainText: string
      attempts: number
    }
  | {
      itemId: string
      status: 'unable_to_process'
      url: string
      reason: string
      message: string
      attempts: number
    }

export type PersonaliseFocus =
  | 'Balanced'
  | 'Business & Market Impact'
  | 'Product & Specs'
  | 'PR & Sentiment'
  | 'Executive Brief'

export type PersonaliseTone =
  | 'Neutral Editorial'
  | 'Crisp Analytical'
  | 'Executive Direct'

export type PersonaliseAudience =
  | 'PR & Comms Team'
  | 'Leadership / CXO'
  | 'Product & Strategy'

export interface PersonaliseSettings {
  focus: PersonaliseFocus
  tone: PersonaliseTone
  audience: PersonaliseAudience
  steering: string
}

export interface UserPreferences {
  length?: 'Short' | 'Balanced' | 'Detailed'
  format?: 'Key points' | 'Paragraphs'
  tone?: PersonaliseTone | 'Conversational' | 'Professional'
  language?: 'English' | 'Spanish' | 'French'
  extra?: string
  focus?: PersonaliseFocus
  audience?: PersonaliseAudience
  steering?: string
}

export interface DailyQuota {
  used: number
  limit: number
}

export interface AuthUser {
  id: string
  email: string
  displayName: string
  isActive: boolean
  mustChangePassword: boolean
  theme: 'light' | 'dark'
  preferences: UserPreferences
  createdAt: string
  dailyQuota: DailyQuota
}

export interface BrandConfigResponse {
  defaultBrandName: string
  sectors: string[]
  competitorsBySector: Record<string, string[]>
  limits?: {
    maxSingleFileMb: number
    maxUploadTotalMb: number
  }
}

export interface DiscoveredStory {
  id: string
  headline: string
  details: string
  url: string
  publishedDate?: string
  publisher?: string
  sourceTitle?: string
}

export interface GroundedSource {
  title: string
  url: string
  publisher?: string
  date?: string
}

export interface KeyPoint {
  lead: string
  body: string
}

export interface GeneratedSummaryPayload {
  title: string
  lede: string
  shortVersion: string
  keyPoints: KeyPoint[]
  whyItMatters: string
  dateRangeUsed: string
  readTime: string
  noRecentNews: boolean
  noReliableSources: boolean
  discoveryUnavailable?: boolean
  retryAfterSeconds?: number
  discoveredStories?: DiscoveredStory[]
  groundingNotice?: string | null
  personalise?: PersonaliseSettings
  sources: GroundedSource[]
  searchSuggestionsHtml: string | null
}

export interface SummaryRecord {
  id: string
  mode?: SummaryMode
  category: Category
  brandName: string
  sector: string
  title: string
  description: string
  prompt: string
  dateRange: string
  lede: string
  shortVersion: string
  keyPoints: KeyPoint[]
  whyItMatters: string
  readTime: string
  competitors: string[]
  attachmentFilenames: string[]
  usedNoteTitles: string[]
  linkBriefItems?: LinkBriefItem[]
  deletedAt: string | null
  createdAt: string
  updatedAt: string
  expiresAt: string
}

export interface NoteRecord {
  id: string
  category: Category
  title: string
  text: string
  createdAt: string
  updatedAt: string
}
