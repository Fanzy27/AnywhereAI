import { Suspense, lazy, type ComponentType } from 'react'
import { useRoute, type PageId } from './lib/router'
import { Shell } from './shell/Shell'

// Each page default-exports a component: ({ param, go }) => JSX. Pages may also export `Detail` for the desktop right panel.
const pages = import.meta.glob('./pages/*/index.tsx') as Record<string, () => Promise<{ default: ComponentType<PageProps> }>>
export interface PageProps { param?: string; go: (p: PageId, param?: string) => void }
const cache: Partial<Record<PageId, ComponentType<PageProps>>> = {}
const load = (id: PageId) => cache[id] ?? (cache[id] = lazy(pages[`./pages/${id}/index.tsx`] ?? (() => Promise.resolve({ default: () => <div className="page">{id}</div> }))))

export function App() {
  const [route, go] = useRoute()
  const Page = load(route.page)
  return (
    <Shell page={route.page} go={go}>
      <Suspense fallback={<div className="page" />}><Page param={route.param} go={go} /></Suspense>
    </Shell>
  )
}
