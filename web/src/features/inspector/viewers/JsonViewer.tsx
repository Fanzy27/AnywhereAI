/**
 * Structured JSON tree viewer for the Right Sidebar (falls back to syntax-highlighted code for invalid/huge JSON).
 */
import { useMemo } from 'react'
import { CodeBlock, JsonTree } from '@deepseek-ai/dsh-client-ui-primitives'
import { useT } from '../../../lib/i18n'
import { baseName } from '../model'

const MAX_TREE_CHARS = 160_000

export function JsonViewer({ filePath, text }: { filePath: string; text: string }) {
  const t = useT()
  const labels = useMemo(() => ({
    copyValue: t('cx.copy'),
    copyJson: t('cx.copy'),
    copyPath: t('wb.preview.copyPath'),
    copyPrettyJson: t('cx.copy'),
    copyCompactJson: t('cx.copy'),
    copied: t('cx.copied'),
    copyFailed: t('sources.copyFailed'),
    collapseNode: t('wb.fe.collapseAll'),
    expandNode: t('wb.panel.expand'),
    copyButtonTitle: (action: string) => action,
  }), [t])

  const parsed = useMemo(() => {
    if (text.length > MAX_TREE_CHARS) return null
    try {
      const value = JSON.parse(text) as unknown
      if (value !== null && typeof value === 'object') return value as object | unknown[]
      return null
    } catch {
      return null
    }
  }, [text])

  if (parsed === null) {
    return (
      <div className="cx-file-code-wrap orca-fe-code-wrap" data-preview="code">
        <CodeBlock
          code={text}
          lang="json"
          streaming={false}
          lineNumbers
          copyLabel={t('cx.copy')}
          copiedLabel={t('cx.copied')}
          className="cx-file-code"
          toolbarLabels={{
            codeLabel: 'JSON',
            wrapLabel: t('insp.files.wrap'),
            unwrapLabel: t('insp.files.unwrap'),
          }}
        />
      </div>
    )
  }

  return (
    <div className="orca-json-shell" data-preview="json">
      <JsonTree
        data={parsed}
        label={baseName(filePath)}
        expandTopLevel
        copyable
        labels={labels}
      />
    </div>
  )
}
