import { useEffect, useMemo, useState } from 'react'
import { Loader2 } from 'lucide-react'
import { cn } from '../lib/utils'

/** Above this a page is offered as a download, not loaded into the tab. */
export const MAX_HTML_PREVIEW_BYTES = 10 * 1024 * 1024

// A plain .html file (an email template, an export) is shown, not run. No
// scripts, forms or frames, so the page can't read or send anything. Styles,
// images and fonts load from wherever the page points, the way an email does.
const CSP = [
  "default-src 'none'",
  "style-src 'unsafe-inline' https:",
  'img-src data: blob: https:',
  'font-src data: https:',
  'media-src data: blob: https:',
  "form-action 'none'",
  "base-uri 'none'",
].join('; ')

/** No allow-scripts and no same-origin. Links open in a new tab, outside the sandbox. */
const SANDBOX = 'allow-popups allow-popups-to-escape-sandbox'

const attr = (s: string) => s.replace(/&/g, '&amp;').replace(/"/g, '&quot;')

export function buildHtmlPreviewDocument(html: string) {
  // The policy and the link target have to come before anything the page brings.
  // The page's own <!doctype>, <html> and <head> after this are merged in by the parser.
  return (
    `<!doctype html><html><head><meta charset="utf-8">` +
    `<meta http-equiv="Content-Security-Policy" content="${attr(CSP)}">` +
    `<base target="_blank">` +
    `<meta name="viewport" content="width=device-width, initial-scale=1"></head>\n` +
    html
  )
}

/**
 * Shows a plain HTML file as the page it describes. Give it the HTML itself
 * (a doc) or the URL to fetch it from (a stored file).
 */
export function HtmlPreview({ name, html, src, className }: { name: string; html?: string; src?: string; className?: string }) {
  const [fetched, setFetched] = useState<{ src: string; html: string } | null>(null)
  const [failed, setFailed] = useState(false)

  useEffect(() => {
    if (html !== undefined || !src) return
    let live = true
    setFailed(false)
    fetch(src)
      .then((res) => (res.ok ? res.text() : Promise.reject(new Error(String(res.status)))))
      .then(
        (text) => live && setFetched({ src, html: text }),
        () => live && setFailed(true),
      )
    return () => {
      live = false
    }
  }, [html, src])

  const source = html ?? (fetched && fetched.src === src ? fetched.html : undefined)
  const doc = useMemo(() => (source === undefined ? null : buildHtmlPreviewDocument(source)), [source])

  if (failed) return <p className="p-6 text-center text-sm text-ink-2">Couldn't load {name}.</p>
  if (doc === null) {
    return (
      <p className="flex items-center justify-center gap-2 p-6 text-sm text-ink-2">
        <Loader2 className="size-3.5 animate-spin" /> Loading the page
      </p>
    )
  }
  return <iframe title={name} srcDoc={doc} sandbox={SANDBOX} referrerPolicy="no-referrer" className={cn('h-[75vh] w-full rounded bg-white', className)} />
}
