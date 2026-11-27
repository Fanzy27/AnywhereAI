/**
 * Files tab (contract §2, owner semantics): files the AGENT explicitly presents (`present` / deliverables) plus files the
 * OWNER opens (clicked a path in a tool row, or browsed the device in the panel). Reading a file while working no longer
 * fills this tab. Bodies are read from the device (`GET /sessions/:id/files`) with the tool's read as fallback.
 *
 * Layout adapted from deepseek-harness (MIT) ui-sidebar-documentpreview CodeBody; see NOTICE.
 */
import { useMemo, useState } from 'react'
import { FolderOpen } from 'lucide-react'
import { ArrowUp, Check, Copy, FileText, Folder, X } from '../../ui/icons'
import { CodeBlock, MarkdownText } from '@deepseek-ai/dsh-client-ui-primitives'
import { languageForPath } from '@deepseek-ai/dsh-util-code-language'
import { useT } from '../../lib/i18n'
import { cx } from '../../ui'
import { baseName, isBinaryText, previewKind } from './model'
import type { InspectorStore, OpenFile } from './useInspector'

const joinPath = (dir: string, name: string): string => (dir.endsWith('/') ? `${dir}${name}` : `${dir}/${name}`)

/** One file body. The only content contract a future device read needs to satisfy. */
export function FilePreview({ path, text, eof }: { path: string; text: string; eof: boolean }) {
  const t = useT()
  const labels = useMemo(() => ({ code: { copyLabel: t('cx.copy'), copiedLabel: t('cx.copied') }, footnotes: t('cx.footnotes') }), [t])
  const kind = previewKind(path)
  const binary = isBinaryText(text)
  if (!text) {
    return <div className="cx-inspector-empty">{eof ? t('insp.files.emptyContent') : t('insp.files.loading')}</div>
  }
  // A PDF/image/archive read as text is not a preview: rendering up to 1 MB of binary through CodeBlock freezes the
  // panel. Show the note only (the file is still readable on the device / via the agent).
  if (binary) {
    return <div className="cx-inspector-note" data-preview="binary">{t('insp.files.binaryNote')}</div>
  }
  // Very large text files: cap the initial render; the full body remains available to copy from the toolbar.
  const MAX_PREVIEW = 200_000
  const shown = text.length > MAX_PREVIEW ? text.slice(0, MAX_PREVIEW) : text
  const clipped = text.length > MAX_PREVIEW
  if (kind === 'markdown' && !binary) {
    return <div className="cx-file-md" data-preview="markdown"><MarkdownText text={shown} streaming={!eof} labels={labels} />{clipped && <p className="cx-inspector-note">{t('insp.files.previewTruncated')}</p>}</div>
  }
  return (
    <div className="cx-file-code-wrap" data-preview={kind}>
      {(kind === 'text' || clipped) && <p className="cx-inspector-note">{clipped ? t('insp.files.previewTruncated') : t('insp.files.plainNote')}</p>}
      <CodeBlock code={shown} lang={languageForPath(path)} streaming={!eof} lineNumbers
        copyLabel={t('cx.copy')} copiedLabel={t('cx.copied')} className="cx-file-code"
        toolbarLabels={{ codeLabel: t('insp.files.codeLabel'), wrapLabel: t('insp.files.wrap'), unwrapLabel: t('insp.files.unwrap') }} />
    </div>
  )
}

/** Copy the whole file body (the code/text toolbar has its own copy; Markdown documents need one too). */
function FileCopyButton({ text }: { text: string }) {
  const t = useT()
  const [copied, setCopied] = useState(false)
  return (
    <button type="button" className="cx-file-copy" aria-label={copied ? t('cx.copied') : t('cx.copy')} title={copied ? t('cx.copied') : t('cx.copy')}
      onClick={() => {
        const done = () => { setCopied(true); window.setTimeout(() => setCopied(false), 1000) }
        if (navigator.clipboard?.writeText) void navigator.clipboard.writeText(text).then(done).catch(() => { /* clipboard blocked: the code card copy still works */ })
      }}>
      {copied ? <Check size={13} aria-hidden /> : <Copy size={13} aria-hidden />}
    </button>
  )
}

/** Files the agent explicitly handed to the owner (one row per presented path, latest wins). */
function PresentedList({ store }: { store: InspectorStore }) {
  const t = useT()
  const latest = useMemo(() => {
    const byPath = new Map<string, (typeof store.presented)[number]>()
    for (const item of store.presented) {
      const previous = byPath.get(item.path)
      if (previous === undefined || item.at >= previous.at) byPath.set(item.path, item)
    }
    return [...byPath.values()]
  }, [store.presented])
  if (latest.length === 0) return null
  return (
    <section className="cx-presented" data-testid="inspector-presented">
      <div className="cx-inspector-listhead"><span className="cx-inspector-note grow">{t('insp.files.presented')}</span></div>
      <ul className="cx-presented-list">
        {latest.map((item) => (
          <li key={`${item.toolId}:${item.path}`}>
            <button type="button" className="cx-presented-row" title={item.path} onClick={() => store.openPresented(item.path)}>
              <FileText size={13} aria-hidden />
              <span className="cx-presented-main">
                <span className="cx-presented-name">{baseName(item.path)}</span>
                <span className="cx-presented-path">{item.path}</span>
                {item.description !== undefined && <span className="cx-presented-desc">{item.description}</span>}
              </span>
            </button>
          </li>
        ))}
      </ul>
    </section>
  )
}

/** The owner's device file browser (`node.file.list` via the hub; the device enforces its scopes). */
export function FileBrowser({ store }: { store: InspectorStore }) {
  const t = useT()
  const browser = store.browser
  const [input, setInput] = useState(browser.path)
  const [lastPath, setLastPath] = useState(browser.path)
  if (browser.path !== lastPath) { setLastPath(browser.path); setInput(browser.path) }
  return (
    <div className="cx-browser" data-testid="inspector-browser">
      <div className="cx-browser-head">
        <button type="button" className="cx-browser-up" title={t('insp.files.browser.up')} aria-label={t('insp.files.browser.up')}
          disabled={browser.path === '' || browser.path === '/'} onClick={store.browseUp}>
          <ArrowUp size={13} aria-hidden />
        </button>
        <form className="cx-browser-form" onSubmit={(e) => { e.preventDefault(); if (input.trim() !== '') store.browse(input.trim()) }}>
          <input className="cx-browser-input" value={input} spellCheck={false} aria-label={t('insp.files.browser.path')}
            placeholder={t('insp.files.browser.placeholder')} onChange={(e) => setInput(e.target.value)} />
        </form>
        <button type="button" className="cx-browser-close" aria-label={t('insp.files.browser.close')} title={t('insp.files.browser.close')}
          onClick={store.closeBrowser}><X size={13} aria-hidden /></button>
      </div>
      {browser.loading && <p className="cx-inspector-note cx-browser-note">{t('insp.files.loading')}</p>}
      {!browser.loading && browser.error !== null && <p className="cx-inspector-note cx-browser-note is-error">{t('insp.files.browser.error', { code: browser.error })}</p>}
      {!browser.loading && browser.error === null && browser.entries.length === 0 && <p className="cx-inspector-note cx-browser-note">{t('insp.files.browser.empty')}</p>}
      {!browser.loading && browser.error === null && (
        <ul className="cx-browser-list">
          {browser.entries.map((entry) => (
            <li key={entry.name}>
              <button type="button" className="cx-browser-row" title={joinPath(browser.path, entry.name)}
                onClick={() => {
                  const path = joinPath(browser.path, entry.name)
                  if (entry.kind === 'dir') store.browse(path)
                  else { store.openFile({ path }); store.closeBrowser() }
                }}>
                {entry.kind === 'dir' ? <Folder size={13} aria-hidden /> : <FileText size={13} aria-hidden />}
                <span className="cx-browser-name">{entry.name}</span>
                {entry.kind === 'dir' && <span className="cx-browser-kind">{t('insp.files.browser.dir')}</span>}
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}

/** Why a file is showing: the agent presented it, or the owner opened it. */
function sourceLabel(file: OpenFile, t: ReturnType<typeof useT>): string {
  return file.source === 'agent' ? t('insp.files.fromAgent') : t('insp.files.fromUser')
}

export function FilesTab({ store }: { store: InspectorStore }) {
  const t = useT()
  const active = (store.activePath ? store.files.find((file) => file.path === store.activePath) : undefined) ?? store.files[store.files.length - 1]
  return (
    <div className="cx-files">
      <div className="cx-files-head">
        <span className="cx-inspector-note grow">{t('insp.files.hint')}</span>
        <button type="button" className="cx-files-open" onClick={() => store.openBrowser()}>
          <FolderOpen size={13} aria-hidden />{t('insp.files.openFile')}
        </button>
      </div>
      {store.browser.open
        ? <FileBrowser store={store} />
        : (
          <>
            <PresentedList store={store} />
            {store.files.length === 0
              ? <div className="cx-inspector-empty">{t('insp.files.empty')}</div>
              : (
                <>
                  <div className="cx-file-chips" role="tablist" aria-label={t('insp.files.list')}>
                    {store.files.map((file) => (
                      <span key={file.path} className={cx('cx-file-chip', active?.path === file.path && 'is-on')}>
                        <button type="button" role="tab" aria-selected={active?.path === file.path} title={file.path}
                          className="cx-file-chip-name" onClick={() => store.setActiveFile(file.path)}>
                          {baseName(file.path)}
                        </button>
                        <button type="button" className="cx-file-chip-x" aria-label={t('insp.files.close', { name: baseName(file.path) })}
                          onClick={() => store.closeFile(file.path)}>
                          <X size={11} aria-hidden />
                        </button>
                      </span>
                    ))}
                  </div>
                  {active && (
                    <div className="cx-file-view" data-path={active.path} data-source={active.source}>
                      <div className="cx-file-head">
                        <span className="cx-file-path" title={active.path}>{active.path}</span>
                        {active.loading && <span className="cx-file-reading">{t('insp.files.loading')}</span>}
                        <FileCopyButton text={active.text} />
                      </div>
                      <p className={cx('cx-inspector-note cx-file-source', active.error !== undefined && 'is-error')}>
                        {active.error !== undefined && active.text === '' ? t('insp.files.unreadable') : sourceLabel(active, t)}
                      </p>
                      {active.description !== undefined && active.source === 'agent' && <p className="cx-inspector-note cx-file-desc">{active.description}</p>}
                      <div className="cx-file-body">
                        {active.loading && active.text === ''
                          ? <div className="cx-inspector-empty">{t('insp.files.loading')}</div>
                          : <FilePreview path={active.path} text={active.text} eof={active.eof} />}
                      </div>
                    </div>
                  )}
                </>
              )}
          </>
        )}
    </div>
  )
}

/** A file occupies its own workbench tab, rather than a second row of nested file chips. */
export function FileDocument({ file }: { file: OpenFile }) {
  const t = useT()
  return <div className="cx-files cx-file-view cx-file-document" data-path={file.path} data-source={file.source}>
    <div className="cx-file-head"><span className="cx-file-path" title={file.path}>{file.path}</span><FileCopyButton text={file.text} /></div>
    {file.error && <p className="cx-inspector-note is-error" role="alert">{t('insp.files.unreadable')}</p>}
    <p className="cx-inspector-note cx-file-source">{sourceLabel(file, t)}</p>
    {file.description && <p className="cx-inspector-note">{file.description}</p>}
    <div className="cx-file-body">{file.loading && !file.text ? <div className="cx-inspector-empty">{t('insp.files.loading')}</div>
      : <FilePreview path={file.path} text={file.text} eof={file.eof} />}</div>
  </div>
}

export default FilesTab
