import { useState } from 'react'
import { AnimatePresence, motion, useReducedMotion } from 'motion/react'
import { Check, SlidersHorizontal, X } from 'lucide-react'
import type {
  PersonaliseAudience,
  PersonaliseFocus,
  PersonaliseSettings,
  PersonaliseTone,
  UserPreferences,
} from '../types'

export const DEFAULT_PERSONALISE: PersonaliseSettings = {
  focus: 'Balanced',
  tone: 'Neutral Editorial',
  audience: 'PR & Comms Team',
  steering: '',
}

export const FOCUS_OPTIONS: PersonaliseFocus[] = [
  'Balanced',
  'Business & Market Impact',
  'Product & Specs',
  'PR & Sentiment',
  'Executive Brief',
]

export const TONE_OPTIONS: PersonaliseTone[] = [
  'Neutral Editorial',
  'Crisp Analytical',
  'Executive Direct',
]

export const AUDIENCE_OPTIONS: PersonaliseAudience[] = [
  'PR & Comms Team',
  'Leadership / CXO',
  'Product & Strategy',
]

export function normalizePersonalise(
  prefs?: Partial<PersonaliseSettings> | UserPreferences | null,
): PersonaliseSettings {
  const focus =
    prefs?.focus && FOCUS_OPTIONS.includes(prefs.focus)
      ? prefs.focus
      : DEFAULT_PERSONALISE.focus
  const rawTone = prefs?.tone
  const tone: PersonaliseTone =
    rawTone === 'Crisp Analytical' || rawTone === 'Executive Direct'
      ? rawTone
      : rawTone === 'Professional'
        ? 'Crisp Analytical'
        : DEFAULT_PERSONALISE.tone
  const audience =
    prefs?.audience && AUDIENCE_OPTIONS.includes(prefs.audience)
      ? prefs.audience
      : DEFAULT_PERSONALISE.audience
  const extraVal = prefs && 'extra' in prefs ? prefs.extra : undefined
  const steering = (prefs?.steering ?? extraVal ?? '').trim().slice(0, 200)
  return { focus, tone, audience, steering }
}

export function countActivePersonalise(settings: PersonaliseSettings): number {
  let count = 0
  if (settings.focus !== DEFAULT_PERSONALISE.focus) count++
  if (settings.tone !== DEFAULT_PERSONALISE.tone) count++
  if (settings.audience !== DEFAULT_PERSONALISE.audience) count++
  if (settings.steering.trim().length > 0) count++
  return count
}

export function formatPersonaliseTag(settings?: PersonaliseSettings | null): string {
  if (!settings || countActivePersonalise(settings) === 0) return ''
  const parts: string[] = []
  if (settings.focus !== DEFAULT_PERSONALISE.focus) parts.push(settings.focus)
  if (settings.tone !== DEFAULT_PERSONALISE.tone) parts.push(settings.tone)
  if (settings.audience !== DEFAULT_PERSONALISE.audience) parts.push(settings.audience)
  if (settings.steering.trim()) parts.push('Custom note')
  return parts.join(' · ')
}

export function PersonaliseFields({
  value,
  onChange,
  idPrefix,
}: {
  value: PersonaliseSettings
  onChange: (next: PersonaliseSettings) => void
  idPrefix: string
}) {
  return (
    <div className="preference-content">
      <div className="pref-group">
        <label>Focus</label>
        <div className="chip-row">
          {FOCUS_OPTIONS.map((option) => (
            <button
              key={option}
              type="button"
              className={`chip ${value.focus === option ? 'active' : ''}`}
              onClick={() => onChange({ ...value, focus: option })}
            >
              {value.focus === option && <Check size={13} />}
              {option}
            </button>
          ))}
        </div>
      </div>

      <div className="pref-group">
        <label>Tone</label>
        <div className="chip-row">
          {TONE_OPTIONS.map((option) => (
            <button
              key={option}
              type="button"
              className={`chip ${value.tone === option ? 'active' : ''}`}
              onClick={() => onChange({ ...value, tone: option })}
            >
              {value.tone === option && <Check size={13} />}
              {option}
            </button>
          ))}
        </div>
      </div>

      <div className="pref-group">
        <label>Audience</label>
        <div className="chip-row">
          {AUDIENCE_OPTIONS.map((option) => (
            <button
              key={option}
              type="button"
              className={`chip ${value.audience === option ? 'active' : ''}`}
              onClick={() => onChange({ ...value, audience: option })}
            >
              {value.audience === option && <Check size={13} />}
              {option}
            </button>
          ))}
        </div>
      </div>

      <div className="field-label">
        <label htmlFor={`${idPrefix}-steering`}>
          Custom steering note <span className="muted normal">(optional)</span>
        </label>
        <textarea
          id={`${idPrefix}-steering`}
          maxLength={200}
          value={value.steering}
          onChange={(e) => onChange({ ...value, steering: e.target.value })}
          placeholder="e.g. Highlight India pricing and launch timeline first"
        />
        <span className="character-count" aria-hidden="true">
          {value.steering.length}/200
        </span>
      </div>
    </div>
  )
}

export function PersonalisePicker({
  value,
  onChange,
  onSaveDefault,
  savingDefault,
}: {
  value: PersonaliseSettings
  onChange: (next: PersonaliseSettings) => void
  onSaveDefault: (next: PersonaliseSettings) => Promise<void>
  savingDefault: boolean
}) {
  const [open, setOpen] = useState(false)
  const reduced = useReducedMotion()
  const activeCount = countActivePersonalise(value)

  return (
    <div
      className="note-picker-wrap personalise-wrap"
      onKeyDown={(e) => {
        if (e.key === 'Escape' && open) {
          e.stopPropagation()
          setOpen(false)
        }
      }}
    >
      <button
        type="button"
        className={`tool-select ${activeCount > 0 ? 'active' : ''}`}
        aria-expanded={open}
        aria-haspopup="dialog"
        onClick={() => setOpen(!open)}
      >
        <SlidersHorizontal size={15} />
        <span>{activeCount > 0 ? `Personalise (${activeCount})` : 'Personalise'}</span>
      </button>

      <AnimatePresence>
        {open && (
          <>
            <motion.div
              className="note-picker-backdrop"
              initial={{ opacity: 0 }}
              animate={{ opacity: 1 }}
              exit={{ opacity: 0 }}
              transition={reduced ? { duration: 0.01 } : { duration: 0.18 }}
              onClick={() => setOpen(false)}
            />
            <motion.div
              className="note-picker personalise-popover"
              role="dialog"
              aria-label="Personalise summary"
              initial={reduced ? { opacity: 0 } : { opacity: 0, y: 12 }}
              animate={{ opacity: 1, y: 0 }}
              exit={reduced ? { opacity: 0 } : { opacity: 0, y: 10 }}
              transition={
                reduced
                  ? { duration: 0.01 }
                  : { duration: 0.22, ease: [0.22, 1, 0.36, 1] }
              }
            >
              <div className="sheet-handle" />
              <div className="note-picker-heading">
                <div>
                  <h2>Personalise</h2>
                  <p>
                    Shape focus, tone, and reader lens. Summaries stay 60–80 words in English.
                  </p>
                </div>
                <button
                  type="button"
                  className="icon-button"
                  aria-label="Close personalise options"
                  onClick={() => setOpen(false)}
                >
                  <X size={18} />
                </button>
              </div>

              <PersonaliseFields value={value} onChange={onChange} idPrefix="composer" />

              <div className="personalise-actions">
                <button
                  type="button"
                  className="text-button"
                  onClick={() => onChange(DEFAULT_PERSONALISE)}
                >
                  Reset
                </button>
                <div className="personalise-actions-right">
                  <button
                    type="button"
                    className="button secondary"
                    disabled={savingDefault}
                    onClick={() => void onSaveDefault(value)}
                  >
                    Save as default
                  </button>
                  <button
                    type="button"
                    className="button dark"
                    onClick={() => setOpen(false)}
                  >
                    Done
                  </button>
                </div>
              </div>
            </motion.div>
          </>
        )}
      </AnimatePresence>
    </div>
  )
}
