import { ApiError } from '../middleware/errorHandler.js'
import { validateExternalUrl } from './gemini.js'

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

export const MAX_LINK_BRIEF_BATCH = 10

const KNOWN_COMPOUND_WORDS = [
  'gadgets',
  'techno',
  'sports',
  'financial',
  'express',
  'economic',
  'times',
  'hindustan',
  'business',
  'standard',
  'indian',
  'money',
  'control',
  'android',
  'central',
  'authority',
  'pocket',
  'smart',
  'prix',
  'phone',
  'arena',
  'mobile',
  'world',
  'daily',
  'post',
  'wire',
  'mint',
  'live',
  'tech',
  'radar',
  'crunch',
  'verge',
  'wired',
  'news',
  'india',
  'today',
  'gsm',
]

const IGNORED_GENERIC_TOKENS = new Set([
  'www',
  'com',
  'org',
  'net',
  'info',
  'news',
  'blog',
  'tech',
  'media',
  'press',
  'online',
  'digital',
  'live',
  'mobile',
  'india',
  'global',
  'example',
  'co',
  'in',
  'uk',
  'us',
  'io',
])

const SECOND_LEVEL_TLDS = new Set(['co', 'com', 'org', 'net', 'gov', 'edu', 'ac'])

const DOMAIN_PUBLISHER_ALIASES: Record<string, string[]> = {
  'livemint.com': ['mint', 'livemint', 'live mint'],
  'indiatimes.com': ['economic times', 'times of india', 'navbharat times', 'indiatimes'],
  'indianexpress.com': ['indian express', 'indianexpress'],
  'hindustantimes.com': ['hindustan times', 'hindustantimes'],
  'gadgets360.com': ['gadgets360', 'gadgets 360', 'ndtv'],
  'jagran.com': ['dainik jagran', 'jagran'],
  'bhaskar.com': ['dainik bhaskar', 'bhaskar'],
  'amarujala.com': ['amar ujala', 'amarujala'],
  'technosports.co.in': ['technosports', 'techno sports'],
  'financialexpress.com': ['financial express', 'financialexpress'],
}

function trimUnbalancedTrailingPunctuation(raw: string): string {
  let out = raw.replace(/[.,;:!?]+$/, '')
  while (out.endsWith(')')) {
    const opens = (out.match(/\(/g) || []).length
    const closes = (out.match(/\)/g) || []).length
    if (closes > opens) {
      out = out.slice(0, -1).replace(/[.,;:!?]+$/, '')
    } else {
      break
    }
  }
  return out
}

/**
 * Extracts public HTTP/HTTPS URLs from freeform text and explicit links in user order,
 * preserving exact user-supplied strings while validating each URL against SSRF rules.
 */
export function extractOrderedUrls(promptText: string, explicitLinks: string[]): string[] {
  const seen = new Set<string>()
  const ordered: string[] = []

  const addRawUrl = (rawCandidate: string) => {
    const trimmed = trimUnbalancedTrailingPunctuation(rawCandidate.trim())
    if (!trimmed) return
    validateExternalUrl(trimmed)
    if (!seen.has(trimmed)) {
      seen.add(trimmed)
      ordered.push(trimmed)
    }
  }

  const textMatches = promptText.match(/https?:\/\/[^\s<>"{}|\\^`[\]]+/gi) || []
  for (const match of textMatches) {
    addRawUrl(match)
  }

  for (const link of explicitLinks) {
    addRawUrl(link)
  }

  if (ordered.length > MAX_LINK_BRIEF_BATCH) {
    throw new ApiError(
      'TOO_MANY_LINKS',
      400,
      `You can submit up to ${MAX_LINK_BRIEF_BATCH} links in a single batch.`,
    )
  }

  return ordered
}

export function sanitizeBriefText(raw: string): string {
  let text = raw
    // Strip formatting emojis/pictographs cleanly while preserving Devanagari (\u0900-\u097F) and Latin/punctuation
    .replace(/\p{Extended_Pictographic}/gu, '')
    .replace(/\uFE0F/gu, '')
    .trim()

  // Strip wrapping markdown bold/italics and accidental leading bullet/label prefixes line by line
  const lines = text
    .split(/\r?\n/)
    .map((line) =>
      line
        .trim()
        .replace(/^(?:[-•*]|\d+[.)])\s+/, '')
        .replace(/^\*{1,2}|_{1,2}/g, '')
        .replace(/\*{1,2}|_{1,2}$/g, '')
        .replace(
          /^(?:\*{0,2}(?:headline|title|link|url|description|summary)\*{0,2}\s*:\s*)/i,
          '',
        )
        .replace(/\*{1,2}([^*]+)\*{1,2}/g, '$1')
        .trim(),
    )
    .filter(Boolean)

  text = lines.join(' ').replace(/\s+/g, ' ').trim()

  // Remove outer matching wrapping quotes
  if (
    (text.startsWith('"') && text.endsWith('"') && text.length >= 2) ||
    (text.startsWith("'") && text.endsWith("'") && text.length >= 2)
  ) {
    text = text.slice(1, -1).trim()
  }

  return text
}

/**
 * Counts non-empty word tokens deterministically while keeping numbers, currency, percentages,
 * and hyphenated terms intact as single word tokens.
 */
export function countWords(text: string): number {
  const normalized = text
    .replace(/[\u2014\u2013/]+/g, ' ')
    .trim()
  if (!normalized) return 0
  return normalized
    .split(/\s+/)
    .map((token) => token.replace(/^[^\p{L}\p{N}$£€₹¥]+|[^\p{L}\p{N}%]+$/gu, ''))
    .filter((token) => /[\p{L}\p{N}]/u.test(token))
    .length
}

export function isWordCountValid(text: string, min = 60, max = 80): boolean {
  const words = countWords(text)
  return words >= min && words <= max
}

// Non-Latin, non-Devanagari scripts (regional Indian languages, CJK, Arabic, Cyrillic, etc.)
const NON_LATIN_NON_HINDI_RE =
  /[\u0980-\u0DFF\u0400-\u04FF\u0590-\u05FF\u0600-\u06FF\u0E00-\u0E7F\u3040-\u30FF\u4E00-\u9FFF\uAC00-\uD7AF\u0370-\u03FF]/

// Any non-Latin script in summary bodies violates the English-only summary requirement
const NON_LATIN_BODY_RE =
  /[\u0900-\u0DFF\u0400-\u04FF\u0590-\u05FF\u0600-\u06FF\u0E00-\u0E7F\u3040-\u30FF\u4E00-\u9FFF\uAC00-\uD7AF\u0370-\u03FF]/

export function needsHeadlineTranslation(headline: string): boolean {
  return NON_LATIN_NON_HINDI_RE.test(headline)
}

export function hasNonEnglishBodyLeak(text: string): boolean {
  if (!text.trim()) return false
  if (NON_LATIN_BODY_RE.test(text)) return true
  const asciiLetters = (text.match(/[A-Za-z]/g) || []).length
  const totalLetters = (text.match(/\p{L}/gu) || []).length
  return totalLetters > 0 && asciiLetters / totalLetters < 0.7
}

export function assemblePlainText(
  headline: string,
  originalUrl: string,
  description: string,
): string {
  const cleanHeadline = sanitizeBriefText(headline)
  const cleanDescription = sanitizeBriefText(description)
  const exactUrl = originalUrl.trim()
  return `${cleanHeadline}\n\n${exactUrl}\n\n${cleanDescription}`
}

export function formatBatchPlainText(
  items: Array<{ status: string; plainText?: string }>,
): string {
  return items
    .filter((item): item is { status: 'ok'; plainText: string } => item.status === 'ok' && Boolean(item.plainText))
    .map((item) => item.plainText)
    .join('\n\n')
}

export function extractPublisherTokens(rawUrl: string): string[] {
  let host: string
  try {
    host = new URL(rawUrl).hostname.toLowerCase().replace(/^www\./, '')
  } catch {
    return []
  }

  const tokens = new Set<string>()
  const addToken = (tok: string) => {
    const clean = tok.trim().toLowerCase()
    if (clean.length >= 4 && !IGNORED_GENERIC_TOKENS.has(clean)) {
      tokens.add(clean)
    }
  }

  for (const [domain, aliases] of Object.entries(DOMAIN_PUBLISHER_ALIASES)) {
    if (host === domain || host.endsWith(`.${domain}`)) {
      for (const alias of aliases) {
        addToken(alias)
      }
    }
  }

  const parts = host.split('.').filter(Boolean)
  if (parts.length === 0) return Array.from(tokens)

  // Drop TLD (e.g. .com, .co.in, .org) and leading subdomain if >2 meaningful parts remain (e.g. m., amp., news.)
  const endIdx =
    parts.length >= 3 && SECOND_LEVEL_TLDS.has(parts[parts.length - 2])
      ? parts.length - 2
      : parts.length - 1
  const coreParts = parts.slice(0, Math.max(1, endIdx))
  const mainLabel = coreParts[coreParts.length - 1]
  if (!mainLabel || mainLabel.length < 4) return Array.from(tokens)

  addToken(mainLabel)

  if (mainLabel.includes('-')) {
    addToken(mainLabel.replace(/-/g, ' '))
    addToken(mainLabel.replace(/-/g, ''))
  } else {
    // Split compound domains cleanly: e.g. gadgets360 -> "gadgets 360", technosports -> "techno sports", financialexpress -> "financial express"
    const digitSplit = mainLabel.replace(/([a-z])(\d+)/g, '$1 $2').replace(/(\d+)([a-z])/g, '$1 $2')
    if (digitSplit !== mainLabel) addToken(digitSplit)

    for (const prefix of KNOWN_COMPOUND_WORDS) {
      if (mainLabel.startsWith(prefix) && mainLabel.length > prefix.length + 2) {
        const rest = mainLabel.slice(prefix.length)
        if (!IGNORED_GENERIC_TOKENS.has(rest) || !IGNORED_GENERIC_TOKENS.has(prefix)) {
          addToken(`${prefix} ${rest}`)
        }
      }
    }
  }

  return Array.from(tokens)
}

export function findPublisherLeaks(description: string, url: string): string[] {
  const lower = description.toLowerCase()
  const tokens = extractPublisherTokens(url)
  const leaks: string[] = []
  for (const token of tokens) {
    const escaped = token.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    const re = new RegExp(`(^|[^a-z0-9])${escaped}([^a-z0-9]|$)`, 'i')
    if (re.test(lower)) {
      leaks.push(token)
    }
  }
  return leaks
}

export function containsPublisherLeak(description: string, url: string): boolean {
  return findPublisherLeaks(description, url).length > 0
}
