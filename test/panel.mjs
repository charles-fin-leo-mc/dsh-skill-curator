/**
 * Panel render test for the Web half.
 *
 * `client.js` is a browser module: it registers two slots through
 * `window.__ModuleLoader__` and expects React. Neither is available to a Node
 * test, and a broken render branch (an archive list that throws, a report card
 * that reads a field nobody sends) fails silently in the browser — the panel
 * just goes blank. So this test substitutes a twenty-line element runtime for
 * React, feeds the component the payload the Host now returns, and walks the
 * resulting tree as text.
 *
 * Run with `node test/panel.mjs`. No browser, no React, no network.
 */

import { readFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const source = await readFile(join(here, '..', 'client.js'), 'utf8')

let captured
const window = {
  __ModuleLoader__: {
    load(module) {
      captured = module
    },
  },
}

let failures = 0
let checks = 0
function ok(condition, label) {
  checks += 1
  if (condition) {
    console.log(`  ok    ${label}`)
    return
  }
  failures += 1
  console.log(`  FAIL  ${label}`)
}

const h = (type, props, ...children) => ({
  type,
  props: {
    ...(props ?? {}),
    children: children.flat(Infinity).filter((child) => child !== null && child !== undefined && child !== false),
  },
})

// The component only builds elements; it never needs a dispatcher. Hooks are
// supplied from a queue so one render can start in the "ready, one row open,
// report expanded" state instead of the loading state.
let hooks = []
const React = {
  createElement: h,
  useState(initial) {
    if (hooks.length === 0) return [initial, () => {}]
    return [hooks.shift(), () => {}]
  },
  useEffect() {},
  useCallback(fn) {
    return fn
  },
  useMemo(fn) {
    return fn()
  },
  useRef(value) {
    return { current: value }
  },
}

const fakeRequire = (name) => {
  if (name === 'react') return React
  throw new Error(`unexpected require ${name}`)
}

new Function('window', 'require', source)(window, fakeRequire)
const plugin = captured.factory(fakeRequire)

let main
const ctx = {
  locale: { getLocale: () => ({ id: 'zh' }) },
  slots: {
    inject(_name, callback) {
      callback()
    },
    register(definition, component) {
      if (definition.name === 'main') main = component
      return () => {}
    },
  },
}
plugin.apply(ctx)

const payload = {
  ok: true,
  cwd: 'E:\\repo',
  complete: true,
  skills: [
    {
      name: 'demo-skill',
      description: 'Use when demoing',
      source: 'user-dsh',
      path: 'C:\\Users\\x\\.dsh\\skills\\demo-skill',
      stats: { useCount: 2, patchCount: 55, cleanUses: 1, frictionUses: 0, state: 'stale', origin: 'agent-chat' },
      pending: 1,
    },
    {
      name: 'builtin-demo',
      description: 'bundled',
      source: 'bundled',
      provider: 'bundled',
    },
  ],
  pending: [
    {
      id: 'p1',
      skill: 'demo-skill',
      action: 'patch',
      tier: 'structural',
      actor: 'review',
      path: 'SKILL.md',
      reason: '1 replacement',
      dependsOn: 'p0',
      at: '2026-12-01T00:00:00.000Z',
      diff: { rows: [{ kind: '+', text: 'new' }], truncated: false },
    },
    {
      id: 'p0',
      skill: 'demo-skill',
      action: 'patch',
      tier: 'user-authored',
      actor: 'review',
      path: 'SKILL.md',
      reason: '1 replacement',
      dependsOn: 'gone',
      at: '2026-11-30T00:00:00.000Z',
      diff: { rows: [{ kind: '-', text: 'old' }], truncated: false },
    },
  ],
  recent: [],
  budget: { used: 10, limit: 100, passes: 1 },
  archive: [{ name: 'old-skill', bundle: 'old-skill', root: 'C:\\Users\\x\\.dsh\\skills', scope: 'user' }],
  reports: {
    review: {
      items: [{ name: 'session-review-1.md', at: '2026-12-01T00:00:00.000Z' }],
      latest: { name: 'session-review-1.md', at: '2026-12-01T00:00:00.000Z', text: 'RESULT: NO_CHANGE', truncated: false },
    },
    curator: { lastRunAt: '2026-12-01T00:00:00.000Z' },
  },
  controls: { projectRoot: 'E:\\repo\\.dsh\\skills', userRoot: 'C:\\Users\\x\\.dsh\\skills', userOwnedSkills: [] },
}

hooks = [
  'ready',
  payload,
  '',
  '',
  'demo-skill',
  '',
  false,
  '',
  { name: 'demo-skill', text: '---\nname: demo-skill\n---', files: ['references/a.md'], path: 'C:\\x\\SKILL.md' },
  true,
]
const tree = main({ ctx })

const lines = []
const walk = (node) => {
  if (node === null || node === undefined || node === false) return
  if (Array.isArray(node)) {
    for (const child of node) walk(child)
    return
  }
  if (typeof node === 'string' || typeof node === 'number') {
    lines.push(String(node))
    return
  }
  if (typeof node.type === 'function') {
    walk(node.type(node.props))
    return
  }
  walk(node.props?.children)
}
walk(tree)
const text = lines.join('\n')

ok(text.includes('已归档（不在目录里）'), 'the archive section renders')
ok(text.includes('恢复'), 'an archived bundle offers restore')
ok(text.includes('55 补 / 2 用'), 'a high-churn row carries the churn badge')
ok(text.includes('待审 1'), 'a pending count is shown on the row')
ok(text.includes('整篇/删文件'), 'a staged change names its tier in the panel language')
ok(text.includes('依赖 p0'), 'a chained change names the proposal it was written on')
ok(text.includes('前置 gone 已不在'), 'a dependency that already left the queue is called out')
ok(text.includes('session-review-1.md'), 'the report card names the newest report')
ok(text.includes('RESULT: NO_CHANGE'), 'the latest report body is rendered')
ok(text.includes('收起'), 'an open preview toggles to its hide label')
ok(text.includes('references/a.md'), 'the preview lists supporting files')
ok(text.includes('巡检'), 'the maintain button renders')
ok(text.includes('复盘'), 'the review button renders')

console.log(failures === 0 ? `${checks}/${checks} checks passed` : `${failures} of ${checks} check(s) failed`)
process.exitCode = failures === 0 ? 0 : 1
