// Worktree naming (ADVISORY): a `+` anywhere in a worktree path, or in the
// branch `git worktree add -b` creates, interferes with Gradle.
//
// `git worktree add "$WT"` reaches the hook as the literal `$WT`, and nothing
// expands it without also running whatever substitutions the string holds. So
// the rule judges what is literally spelled out and stays silent on the rest:
// a name behind an expansion is an accepted false negative.

import type { Finding, Rule } from './policy'
import type { Invocation } from './shell'

const WORKTREE_VALUE_FLAGS = new Set(['-b', '-B', '--reason'])

/** True when the shell would rewrite this token before git sees it. */
const unresolved = (tok: string) => tok.includes('$') || tok.includes('`')

/** The value of the first of `flags` present, or undefined. */
function flagValue(toks: readonly string[], flags: readonly string[]): string | undefined {
  for (let i = 0; i < toks.length; i++) {
    const tok = toks[i]!
    for (const f of flags) {
      if (tok === f) return toks[i + 1]
      if (f.startsWith('--') && tok.startsWith(`${f}=`)) return tok.slice(f.length + 1)
    }
  }
  return undefined
}

function positionals(toks: readonly string[]): string[] {
  const out: string[] = []
  let skip = false
  for (const tok of toks) {
    if (skip) {
      skip = false
      continue
    }
    if (tok.startsWith('-')) {
      skip = WORKTREE_VALUE_FLAGS.has(tok)
      continue
    }
    out.push(tok)
  }
  return out
}

/** Every name `git worktree add` would create: the path, and any `-b` branch. */
export function worktreeNames(inv: Invocation): string[] {
  const toks = inv.opts(2)
  const branch = flagValue(toks, ['-b', '-B'])
  return [...positionals(toks).slice(0, 1), ...(branch ? [branch] : [])]
}

export const worktreeName: Rule = {
  name: 'worktree-name',
  tier: 'advisory',
  prefixes: [['git', 'worktree', 'add']],
  readsNothing: true,
  async check(invocations) {
    const findings: Finding[] = []
    for (const inv of invocations) {
      const name = worktreeNames(inv).find(n => !unresolved(n) && n.includes('+'))
      if (name === undefined) continue
      findings.push({
        decision: 'deny',
        rule: 'worktree-name',
        tier: 'advisory',
        msg: `\`${name}\` carries a \`+\`, which interferes with Gradle. Choose a worktree path and branch without one.`,
      })
    }
    return findings
  },
}
