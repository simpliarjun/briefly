import { useState } from 'react'
import { AnimatePresence, motion, useReducedMotion } from 'motion/react'
import { ArrowLeft, BookOpen, Check, Copy, FileText, Pencil, Plus, Search, Trash2, X } from 'lucide-react'

export type Category = 'Brand' | 'Industry' | 'Competition' | 'General'
export type Note = { id: string; category: Category; title: string; text: string }
export const categories: Category[] = ['Brand', 'Industry', 'Competition', 'General']

export function NotesPage({ notes, category, setCategory, onNew, onEdit, onDuplicate, onDelete, onBack, backLabel }: {
  notes: Note[]; category: Category; setCategory: (category: Category) => void
  onNew: () => void; onEdit: (note: Note) => void; onDuplicate: (note: Note) => void; onDelete: (note: Note) => void; onBack?: () => void; backLabel: string
}) {
  const [search, setSearch] = useState('')
  const filtered = notes.filter(note => note.category === category && `${note.title} ${note.text}`.toLowerCase().includes(search.toLowerCase()))
  return <div className="settings-page notes-page">
    {onBack && <button type="button" className="back-link" onClick={onBack}><ArrowLeft size={16}/> {backLabel}</button>}
    <div className="notes-heading"><div><h1>Notes</h1><p>Save context to import into a summary when you need it.</p></div><button type="button" className="button dark" onClick={onNew}><Plus size={16}/> New note</button></div>
    <div className="notes-tabs" role="tablist" aria-label="Note categories">{categories.map(item => <button type="button" key={item} role="tab" aria-selected={category === item} onClick={() => setCategory(item)}>{item}</button>)}</div>
    <label className="search-field notes-search"><Search size={17}/><input aria-label="Search notes" placeholder="Search notes..." value={search} onChange={e => setSearch(e.target.value)}/></label>
    {filtered.length ? <div className="notes-list">{filtered.map(note => <article className="note-card" key={note.id}><div className="note-card-main"><div className="note-card-icon"><FileText size={18}/></div><div><h2>{note.title}</h2><p>{note.text}</p></div></div><div className="note-card-actions"><button type="button" onClick={() => onEdit(note)} aria-label={`Edit ${note.title}`} title="Edit"><Pencil size={16}/></button><button type="button" onClick={() => onDuplicate(note)} aria-label={`Duplicate ${note.title}`} title="Duplicate"><Copy size={16}/></button><button type="button" onClick={() => onDelete(note)} aria-label={`Delete ${note.title}`} title="Delete"><Trash2 size={16}/></button></div></article>)}</div> : <div className="empty-state notes-empty"><div className="empty-icon"><BookOpen size={24}/></div><h2>{search ? 'No notes found' : 'No notes yet'}</h2><p>{search ? 'Try a different search.' : 'Create a note to reuse it in your summaries.'}</p>{!search && <button type="button" className="button dark" onClick={onNew}><Plus size={16}/> New note</button>}</div>}
    <p className="notes-storage">Notes are private to your account.</p>
  </div>
}

export function NoteChips({ notes, onPreview, onRemove }: { notes: Note[]; onPreview: (note: Note) => void; onRemove?: (id: string) => void }) {
  if (!notes.length) return null
  return <div className="note-chips" aria-label="Imported notes">{notes.map(note => <div className="note-chip" key={note.id}><button type="button" className="note-chip-preview" onClick={() => onPreview(note)}><FileText size={15}/><span>{note.title}</span></button>{onRemove && <button type="button" className="note-chip-remove" aria-label={`Remove note ${note.title}`} onClick={() => onRemove(note.id)}><X size={14}/></button>}</div>)}</div>
}

export function NotePicker({ notes, category, imported, onImport, onOpenLibrary }: { notes: Note[]; category: Category; imported: Note[]; onImport: (notes: Note[]) => void; onOpenLibrary: () => void }) {
  const [open, setOpen] = useState(false)
  const [all, setAll] = useState(false)
  const [selected, setSelected] = useState<string[]>([])
  const [preview, setPreview] = useState<string | null>(null)
  const reduced = useReducedMotion()
  const visible = all ? [...notes].sort((a, b) => Number(b.category === category) - Number(a.category === category)) : notes.filter(note => note.category === category)
  const toggle = (id: string) => setSelected(previous => previous.includes(id) ? previous.filter(item => item !== id) : [...previous, id])
  return <div className="note-picker-wrap" onKeyDown={e => { if (e.key === 'Escape' && open) { e.stopPropagation(); setOpen(false) } }}>
    <button type="button" className="tool-select" aria-expanded={open} aria-haspopup="dialog" onClick={() => { setSelected(imported.map(note => note.id)); setAll(false); setPreview(null); setOpen(!open) }}><BookOpen size={15}/> Import note</button>
    <AnimatePresence>{open && <><motion.div className="note-picker-backdrop" initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }} transition={reduced ? { duration: .01 } : { duration: .18 }} onClick={() => setOpen(false)}/><motion.div className="note-picker" role="dialog" aria-label="Import notes" initial={reduced ? { opacity: 0 } : { opacity: 0, y: 12 }} animate={{ opacity: 1, y: 0 }} exit={reduced ? { opacity: 0 } : { opacity: 0, y: 10 }} transition={reduced ? { duration: .01 } : { duration: .22, ease: [0.22, 1, 0.36, 1] }}><div className="sheet-handle"/><div className="note-picker-heading"><div><h2>Import notes</h2><p>Select the notes to use in this summary.</p></div><button type="button" className="icon-button" aria-label="Close note picker" onClick={() => setOpen(false)}><X size={18}/></button></div><div className="note-picker-tabs"><button type="button" className={!all ? 'active' : ''} onClick={() => setAll(false)}>{category}</button><button type="button" className={all ? 'active' : ''} onClick={() => setAll(true)}>All notes</button></div><div className="note-picker-list">{visible.length ? visible.map(note => <div className="picker-note" key={note.id}><div className="picker-note-row"><label><input type="checkbox" checked={selected.includes(note.id)} onChange={() => toggle(note.id)}/><span><strong>{note.title}</strong><small>{note.category}</small></span></label><button type="button" onClick={() => setPreview(preview === note.id ? null : note.id)} aria-expanded={preview === note.id}>{preview === note.id ? 'Hide' : 'Preview'}</button></div>{preview === note.id && <p className="picker-preview">{note.text}</p>}</div>) : <div className="picker-empty"><p>No notes yet{!all ? ` in ${category}` : ''}.</p><button type="button" onClick={() => { setOpen(false); onOpenLibrary() }}>Go to Notes</button></div>}</div><button type="button" className="button dark full" onClick={() => { onImport(notes.filter(note => selected.includes(note.id))); setOpen(false) }}><Check size={16}/> Import selected ({selected.length})</button></motion.div></>}</AnimatePresence>
  </div>
}
