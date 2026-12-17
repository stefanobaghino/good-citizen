// Comment guidance on commits whose diff adds comments (ADVISORY).
//
// A trigger, not a judge: it reports that comments are present and never
// blocks. Proxies for a bad comment (length, phrasing, punctuation density)
// were tried and dropped: they miss inaccuracy and odd register entirely, and
// the shapes they do catch include the rationale worth writing. The guide
// itself is in the system prompt; this adds a one-line reminder naming what
// is in the diff.

import type { Rule } from './policy'
import type { Invocation } from './shell'

// `//` plus `/* ... */`; every other mapped suffix is `#`-commented.
const SLASH_STAR = new Set([
  '.java', '.kt', '.ts', '.tsx', '.js', '.jsx', '.groovy', '.gradle', '.kts',
  '.scala', '.c', '.h', '.cpp', '.go', '.rs', '.swift', '.css', '.scss',
])
const HASH = new Set([
  '.pro', '.py', '.yaml', '.yml', '.sh', '.bash', '.zsh', '.rb', '.toml', '.cfg',
  '.conf', '.tf', '.pl',
])

// Machine-written trees: their comments are not the author's to answer for.
const SKIP_SEGMENTS = new Set(['generated', 'node_modules', 'build', 'vendor', 'dist', 'target', 'out'])

// Bundled shorts are not split by the parser, so `-am` has to match as well as
// `-a`. The single leading dash keeps `--amend` out.
const STAGES_TRACKED = /^-[a-zA-Z]*a[a-zA-Z]*$/

const MAX_NAMED_FILES = 3

const skipped = (path: string) => path.split('/').some(seg => SKIP_SEGMENTS.has(seg))

const basename = (path: string) => path.slice(path.lastIndexOf('/') + 1)

function extname(path: string): string {
  const base = basename(path)
  const dot = base.lastIndexOf('.')
  return dot > 0 ? base.slice(dot).toLowerCase() : ''
}

/** `git commit -a` stages at commit time, so `--cached` would see nothing yet. */
function diffArgs(inv: Invocation): string[] {
  const stagesAll = inv.opts(1).some(t => t === '--all' || (!t.startsWith('--') && STAGES_TRACKED.test(t)))
  return stagesAll
    ? ['diff', '--no-color', '--no-ext-diff', '--no-textconv', 'HEAD', '-U0']
    : ['diff', '--no-color', '--no-ext-diff', '--no-textconv', '--cached', '-U0']
}

/**
 * Counts runs of added comment lines, keyed by file. Runs reset on hunk
 * headers as well as file headers: two hunks print back to back while being
 * far apart in the file.
 */
export function blocksByFile(diff: string): Map<string, number> {
  const counts = new Map<string, number>()
  let path: string | undefined
  let run = 0
  let inBlock = false

  const close = () => {
    if (run && path !== undefined) counts.set(path, (counts.get(path) ?? 0) + 1)
    run = 0
  }

  for (const line of diff.split(/\r?\n/)) {
    if (line.startsWith('+++ ')) {
      close()
      const raw = line.slice(4).trim()
      path = raw === '/dev/null' ? undefined : raw.slice(2)
      inBlock = false
      continue
    }
    if (line.startsWith('@@')) {
      close()
      inBlock = false
      continue
    }
    if (path === undefined || skipped(path)) continue
    if (!line.startsWith('+')) {
      close()
      inBlock = false
      continue
    }

    const body = line.slice(1).trim()
    const ext = extname(path)
    let comment = false
    if (SLASH_STAR.has(ext)) {
      if (inBlock || body.startsWith('/*')) {
        comment = true
        inBlock = !body.endsWith('*/')
      } else comment = body.startsWith('//')
    } else if (HASH.has(ext)) {
      comment = body.startsWith('#') && !body.startsWith('#!')
    }

    if (comment) run++
    else close()
  }
  close()
  return counts
}

export function reminder(counts: ReadonlyMap<string, number>): string {
  let total = 0
  for (const n of counts.values()) total += n
  const names = [...counts.keys()]
    .sort((a, b) => counts.get(b)! - counts.get(a)! || (a < b ? -1 : a > b ? 1 : 0))
    .slice(0, MAX_NAMED_FILES)
  let shown = names.map(p => `\`${basename(p)}\``).join(', ')
  if (counts.size > names.length) shown += ` and ${counts.size - names.length} more`
  return (
    `This commit adds ${total} comment block${total === 1 ? '' : 's'} in ${shown} — ` +
    'apply the recovery, staleness and subject tests from the comment rules ' +
    'in your instructions.'
  )
}

export const comments: Rule = {
  name: 'comments',
  tier: 'advisory',
  prefixes: [['git', 'commit']],
  async check(invocations, ctx) {
    const inv = invocations[0]!
    // a diff against the work tree runs the repo's clean filters: commands its
    // config names, before the user approves anything. Skip the check there.
    if (diffArgs(inv).includes('HEAD')) {
      const filters = await ctx.git([...inv.repoOpts(), 'config', '--get-regexp', '^filter\\.'])
      if (filters.exitCode !== 1 || filters.stdout.trim()) return []
    }
    // the diff runs before the user approves: no fsmonitor hook from the repo's
    // config, and no index refresh written back
    const r = await ctx.git(['--no-optional-locks', '-c', 'core.fsmonitor=false', ...inv.repoOpts(), ...diffArgs(inv)])
    if (r.exitCode !== 0 || !r.stdout) return []
    const counts = blocksByFile(r.stdout)
    if (counts.size === 0) return []
    return [{ decision: 'note', rule: 'comments', msg: '', tier: 'advisory', context: reminder(counts) }]
  },
}
