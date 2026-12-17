import { useEffect, useState } from 'react'
import { FileText, Link2, X } from 'lucide-react'

export type Attachment =
  | { id: string; kind: 'pdf' | 'image'; file: File }
  | { id: string; kind: 'link'; url: string; domain: string }

function ImageThumbnail({ file }: { file: File }) {
  const [url, setUrl] = useState('')
  useEffect(() => {
    const objectUrl = URL.createObjectURL(file)
    setUrl(objectUrl)
    return () => URL.revokeObjectURL(objectUrl)
  }, [file])
  return url ? <img className="attachment-thumbnail" src={url} alt="" /> : null
}

function fileSize(size: number) {
  return size < 1024 * 1024 ? `${Math.max(1, Math.ceil(size / 1024))} KB` : `${(size / (1024 * 1024)).toFixed(1)} MB`
}

export function AttachmentChips({ items, onRemove }: { items: Attachment[]; onRemove?: (id: string) => void }) {
  if (!items.length) return null
  return <div className="attachment-list" aria-label="Attachments">
    {items.map(item => <div className="attachment-chip" key={item.id}>
      {item.kind === 'image' ? <ImageThumbnail file={item.file} /> : item.kind === 'pdf' ? <FileText size={16} aria-hidden="true" /> : <Link2 size={16} aria-hidden="true" />}
      <span className="attachment-details"><strong title={item.kind === 'link' ? item.domain : item.file.name}>{item.kind === 'link' ? item.domain : item.file.name}</strong>{item.kind !== 'link' && <small>{fileSize(item.file.size)}</small>}</span>
      {onRemove && <button type="button" className="attachment-remove" aria-label={`Remove ${item.kind === 'link' ? item.domain : item.file.name}`} onClick={() => onRemove(item.id)}><X size={14}/></button>}
    </div>)}
  </div>
}
