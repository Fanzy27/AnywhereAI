/**
 * Sandboxed HTML file preview for the Right Sidebar.
 * Renders untrusted HTML inside `<iframe sandbox="" srcDoc={...}>` so scripts and parent origin access stay blocked.
 */
import { baseName } from '../model'

export function HtmlViewer({ filePath, text }: { filePath: string; text: string }) {
  return (
    <div className="orca-html-shell" data-preview="html">
      <iframe
        className="orca-html-frame"
        sandbox=""
        title={baseName(filePath)}
        srcDoc={text}
      />
    </div>
  )
}
