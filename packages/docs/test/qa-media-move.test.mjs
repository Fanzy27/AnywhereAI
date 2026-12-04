import test from 'node:test'
import assert from 'node:assert/strict'
import {
  extractHtmlHeadings,
  extractHtmlTitle,
  htmlHasScripts,
  replaceHtmlTitle,
  stripHtmlToText,
  vaultDiskPathOf,
} from '../src/htmlDoc.ts'
import {
  MAX_PROJECT_NESTING,
  buildProjectTree,
  countSubtreeProjects,
  isTopLevelProject,
  latestSubtreeUpdatedAt,
  projectAncestorsOf,
} from '../src/docTree.ts'
import { withBodyNodes, withFolderNodes, allFileRows } from '../src/allFiles.ts'
import { navView } from '../src/navDoc.ts'
import { parseProjectConfigDoc, renderProjectConfigDoc } from '../src/projectConfig.ts'
import { parseWorkbench } from '../src/workbenchDoc.ts'
import { buildIndex } from '../src/mdIndex.ts'

test('htmlDoc: vaultDiskPathOf preserves _module.md, AGENTS.md, and .html/.htm without double .md suffix', () => {
  assert.equal(vaultDiskPathOf('_module.md'), '_module.md')
  assert.equal(vaultDiskPathOf('notes/_module.md'), 'notes/_module.md')
  assert.equal(vaultDiskPathOf('AGENTS.md'), 'AGENTS.md')
  assert.equal(vaultDiskPathOf('projects/AGENTS.md'), 'projects/AGENTS.md')
  assert.equal(vaultDiskPathOf('notes/plan.html'), 'notes/plan.html')
  assert.equal(vaultDiskPathOf('notes/hello'), 'notes/hello.md')
})

test('htmlDoc: htmlHasScripts catches slash-separated handlers, javascript: URLs, and iframe srcdoc', () => {
  assert.equal(htmlHasScripts('<svg/onload=alert(1)>'), true)
  assert.equal(htmlHasScripts('<img/onerror="alert(1)" src=x>'), true)
  assert.equal(htmlHasScripts('<a href="javascript:alert(1)">click</a>'), true)
  assert.equal(htmlHasScripts('<a href="  JAVASCRIPT:void(0)">click</a>'), true)
  assert.equal(htmlHasScripts('<form action="javascript:alert(1)"></form>'), true)
  assert.equal(htmlHasScripts('<iframe srcdoc="<script>alert(1)</script>"></iframe>'), true)
  assert.equal(htmlHasScripts('<!-- <script>ignored()</script> --><p>Safe static page</p>'), false)
  assert.equal(htmlHasScripts('<a href="https://example.com/javascript-guide">Safe link</a>'), false)
  assert.equal(htmlHasScripts('<div data-onclick="not-an-event">Safe attr</div>'), false)
})

test('htmlDoc: extractHtmlHeadings ignores data-id and decodes HTML entities in id', () => {
  const html = `
    <h2 data-id="wrong-id" id="real-id">Section One</h2>
    <h3 id="sec&amp;2">Section Two &amp; More</h3>
    <h4 data-id="only-data-id">No Real Id</h4>
  `
  assert.deepEqual(extractHtmlHeadings(html), [
    { level: 2, text: 'Section One', id: 'real-id' },
    { level: 3, text: 'Section Two & More', id: 'sec&2' },
    { level: 4, text: 'No Real Id' },
  ])
})

test('htmlDoc: extractHtmlTitle and replaceHtmlTitle ignore comments/scripts and stripHtmlToText handles unclosed script/style', () => {
  const commented = '<!-- <title>Commented Fake</title> --><html><head><title>Real Title</title></head><body><h1>Body H1</h1></body></html>'
  assert.equal(extractHtmlTitle(commented, 'notes/page.html'), 'Real Title')

  const scriptH1 = '<html><body><script>const x = "<h1>Fake H1</h1>";</script><h1>Real H1</h1></body></html>'
  assert.equal(extractHtmlTitle(scriptH1, 'notes/page.html'), 'Real H1')

  const renamedCommented = replaceHtmlTitle(commented, 'Updated Title')
  assert.ok(renamedCommented.includes('<!-- <title>Commented Fake</title> -->'), 'comment must stay untouched')
  assert.ok(renamedCommented.includes('<title>Updated Title</title>'), 'real title must be updated')

  const noHead = '<html><body><h1>Hello</h1></body></html>'
  const renamedNoHead = replaceHtmlTitle(noHead, 'Added Title')
  assert.equal(extractHtmlTitle(renamedNoHead, 'notes/x.html'), 'Added Title')

  const unclosedScript = '<p>Visible text</p><script>const secretToken = "LEAKED_JS";'
  const strippedScript = stripHtmlToText(unclosedScript)
  assert.ok(strippedScript.includes('Visible text'))
  assert.ok(!strippedScript.includes('LEAKED_JS'), `unclosed script leaked into plain text: ${strippedScript}`)

  const unclosedStyle = '<p>Hello</p><style>.secret-css { color: red; }'
  const strippedStyle = stripHtmlToText(unclosedStyle)
  assert.ok(strippedStyle.includes('Hello'))
  assert.ok(!strippedStyle.includes('secret-css'), `unclosed style leaked into plain text: ${strippedStyle}`)
})

test('docTree: 3-level sub-project tree clamps L4 projects to MAX_PROJECT_NESTING and keeps only top-level roots', () => {
  const docs = [
    { path: 'projects/l1', type: 'project', status: 'active', updatedAt: '2026-12-01T00:00:00Z' },
    { path: 'projects/l1/l2', type: 'project', status: 'active', updatedAt: '2026-12-02T00:00:00Z' },
    { path: 'projects/l1/l2/l3', type: 'project', status: 'active', updatedAt: '2026-12-03T00:00:00Z' },
    { path: 'projects/l1/l2/l3/l4', type: 'project', status: 'active', updatedAt: '2026-12-04T00:00:00Z' },
    { path: 'projects/l1/l2/l3/l4/log', type: 'project-log', updatedAt: '2026-12-05T00:00:00Z' },
  ]
  const roots = buildProjectTree(docs)
  assert.equal(MAX_PROJECT_NESTING, 3)
  assert.deepEqual(roots.map((r) => r.doc.path), ['projects/l1'])
  assert.equal(roots[0].depth, 0)

  const l2 = roots[0].subprojects[0]
  assert.equal(l2.doc.path, 'projects/l1/l2')
  assert.equal(l2.depth, 1)
  assert.equal(l2.parentPath, 'projects/l1')

  // L3 and clamped L4 both live at max depth 2 under L2 (never depth >= MAX_PROJECT_NESTING)
  const l3Paths = l2.subprojects.map((n) => n.doc.path).sort()
  assert.deepEqual(l3Paths, ['projects/l1/l2/l3', 'projects/l1/l2/l3/l4'])
  for (const child of l2.subprojects) {
    assert.equal(child.depth, MAX_PROJECT_NESTING - 1)
    assert.equal(child.parentPath, 'projects/l1/l2')
    assert.equal(child.subprojects.length, 0, 'no level-4 subprojects allowed')
  }
  const l4Node = l2.subprojects.find((n) => n.doc.path === 'projects/l1/l2/l3/l4')
  assert.ok(l4Node)
  assert.deepEqual(l4Node.subdocs.map((d) => d.path), ['projects/l1/l2/l3/l4/log'])
  assert.equal(countSubtreeProjects(roots[0]), 3)
  assert.equal(latestSubtreeUpdatedAt(roots[0], (d) => d.updatedAt), '2026-12-05T00:00:00Z')
})

test('docTree: buildProjectTree guards against self-cycles, multi-hop parent cycles, and orphaned parent refs', () => {
  const docs = [
    { path: 'projects/self-loop', type: 'project', parent: 'projects/self-loop' },
    { path: 'projects/cyc-a', type: 'project', parent: 'projects/cyc-b' },
    { path: 'projects/cyc-b', type: 'project', parent: 'projects/cyc-a' },
    { path: 'projects/orphan', type: 'project', parent: 'projects/does-not-exist' },
    { path: 'projects/non-proj-parent', type: 'project', parent: 'notes/plain-note' },
    { path: 'notes/plain-note', type: 'note' },
  ]
  const roots = buildProjectTree(docs)
  // Every project must remain reachable in the tree with no infinite loop or dropped nodes
  const visited = new Set()
  const walk = (nodes, expectedDepth) => {
    for (const n of nodes) {
      assert.ok(!visited.has(n.doc.path), `cycle detected at ${n.doc.path}`)
      visited.add(n.doc.path)
      assert.equal(n.depth, expectedDepth)
      assert.ok(n.depth < MAX_PROJECT_NESTING)
      walk(n.subprojects, expectedDepth + 1)
    }
  }
  walk(roots, 0)
  assert.equal(visited.size, 5, 'all 5 project nodes must be preserved cleanly')
  // Self-loop, orphan, and non-project parent become roots
  const rootPaths = new Set(roots.map((r) => r.doc.path))
  assert.ok(rootPaths.has('projects/self-loop'))
  assert.ok(rootPaths.has('projects/orphan'))
  assert.ok(rootPaths.has('projects/non-proj-parent'))
  // Cycle A <-> B is broken cleanly so one is root and the other is its child (or both roots)
  assert.ok(rootPaths.has('projects/cyc-a') || rootPaths.has('projects/cyc-b'))
})

test('mdIndex: 3-level sub-project todo inheritance populates projectPath and full projectAncestors chain', () => {
  const docs = [
    { path: 'projects/p1', title: 'L1', type: 'project' },
    { path: 'projects/p1/p2', title: 'L2', type: 'project' },
    { path: 'projects/p1/p2/p3', title: 'L3', type: 'project' },
    { path: 'projects/p1/p2/p3/log', title: 'L3 Log', type: 'project-log' },
  ]
  const bodies = {
    'projects/p1': '---\ntype: project\ncreated: 2026-12-01\n---\n# L1\n- [ ] Task L1\n',
    'projects/p1/p2': '---\ntype: project\ncreated: 2026-12-01\n---\n# L2\n- [ ] Task L2\n',
    'projects/p1/p2/p3': '---\ntype: project\ncreated: 2026-12-01\n---\n# L3\n- [ ] Task L3\n',
    'projects/p1/p2/p3/log': '---\ntype: project-log\ncreated: 2026-12-01\n---\n# L3 Log\n- [ ] Task L3 Log\n',
  }
  const typeByPath = new Map(docs.map((d) => [d.path, d.type]))
  assert.equal(isTopLevelProject('projects/p1', typeByPath), true)
  assert.equal(isTopLevelProject('projects/p1/p2', typeByPath), false)
  assert.equal(isTopLevelProject('projects/p1/p2/p3', typeByPath), false)
  assert.deepEqual(projectAncestorsOf('projects/p1/p2/p3/log', typeByPath), [
    'projects/p1/p2/p3',
    'projects/p1/p2',
    'projects/p1',
  ])

  const idx = buildIndex(docs, (p) => bodies[p])
  const t3 = idx.todos.find((t) => t.text === 'Task L3')
  const t3Log = idx.todos.find((t) => t.text === 'Task L3 Log')
  assert.equal(t3?.projectPath, 'projects/p1/p2/p3')
  assert.deepEqual(t3?.projectAncestors, ['projects/p1/p2', 'projects/p1'])
  assert.equal(t3Log?.projectPath, 'projects/p1/p2/p3')
  assert.deepEqual(t3Log?.projectAncestors, ['projects/p1/p2', 'projects/p1'])
})

test('allFiles: frontmatter parsing never bleeds into body and Chinese paths get unique node IDs', () => {
  const bodies = {
    'notes/会议': '---\ncreated: 2026-12-01\n---\n# 会议\n\n```yaml\ntype: project\nzone: sealed\n```\n',
    'notes/计划': '---\ntype: note\ncreated: 2026-12-01\n---\n# 计划\n\nzone: sealed\n',
  }
  const tree = withBodyNodes([], Object.keys(bodies), (p) => bodies[p], 'zh')
  const withDirs = withFolderNodes(tree, ['知识库', '工作台'])

  const notes = withDirs.find((n) => n.path === 'notes')
  assert.ok(notes && notes.children)
  const docA = notes.children.find((c) => c.path === 'notes/会议')
  const docB = notes.children.find((c) => c.path === 'notes/计划')
  assert.ok(docA && docB)
  // Body YAML examples must not leak into type/zone
  assert.equal(docA.type, 'note')
  assert.equal(docA.zone, 'open')
  assert.equal(docB.zone, 'open')
  // Chinese sibling docs and folders must have distinct IDs
  assert.notEqual(docA.id, docB.id, `Chinese sibling docs collided on id: ${docA.id}`)
  const dirA = withDirs.find((n) => n.path === '知识库')
  const dirB = withDirs.find((n) => n.path === '工作台')
  assert.ok(dirA && dirB)
  assert.notEqual(dirA.id, dirB.id, `Chinese sibling folders collided on id: ${dirA.id}`)

  // Open docs with `zone: sealed` inside body stay visible in allFileRows
  const rows = allFileRows(withDirs, navView(undefined))
  assert.ok(rows.some((r) => r.path === 'notes/会议'))
  assert.ok(rows.some((r) => r.path === 'notes/计划'))

  // Case-insensitive SEALED/ and System/ path zoning (macOS APFS parity)
  const caseTree = withBodyNodes([], ['SEALED/secret', 'System/cfg'], () => '---\ntype: note\n---\n# Hidden\n', 'zh')
  const sealedDir = caseTree.find((n) => n.path === 'SEALED')
  const sysDir = caseTree.find((n) => n.path === 'System')
  assert.equal(sealedDir?.children?.[0]?.zone, 'sealed', 'SEALED/ must classify as zone=sealed')
  assert.equal(sysDir?.children?.[0]?.zone, 'system', 'System/ must classify as zone=system')
})

test('projectConfig: multiline project name stays single-line in H1 and YAML special chars round-trip cleanly', () => {
  const rendered = renderProjectConfigDoc({
    projectId: 'prj_1',
    slug: 'demo',
    name: 'Line1\n# Injected',
    status: 'active',
    description: null,
    deviceId: 'dev_1',
    rootPath: '/work/demo:v2 [test]',
    defaultAgentId: null,
    defaultModel: 'claude:3.7',
    defaultEffort: null,
    defaultPermission: 'full',
    defaultModeId: null,
    autonomyMode: 'ask_all',
    routingHint: null,
    docPath: 'projects/demo',
    createdAt: '2026-12-01',
    updatedAt: '2026-12-02',
  })
  const h1Lines = rendered.split('\n').filter((l) => l.startsWith('# '))
  assert.equal(h1Lines.length, 1, 'multiline name must not inject a second heading line')
  const parsed = parseProjectConfigDoc(rendered)
  assert.equal(parsed?.name, 'Line1 # Injected')
  assert.equal(parsed?.rootPath, '/work/demo:v2 [test]')
  assert.equal(parsed?.defaultModel, 'claude:3.7')
})

test('workbenchDoc: rejects slash-separated raw HTML tags with E_WB_HTML', () => {
  const md = '---\ntype: workbench\ncreated: 2026-12-01\n---\n## main\n\n### Card\n\n<svg/onload=alert(1)>\n'
  const parsed = parseWorkbench(md)
  assert.ok(parsed.errors.some((e) => e.code === 'E_WB_HTML'), `expected E_WB_HTML, got ${JSON.stringify(parsed.errors)}`)
})
