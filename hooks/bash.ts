// The Bash policy: every rule, run over one parse of the command.

import { comments } from './comments'
import { commitSigning, forcePush, publishedRewrite, storedAlias, unsignedPush } from './githist'
import { hygiene } from './hygiene'
import { worktreeName } from './naming'
import { evaluate, selects, type Context, type Rule, type Verdict } from './policy'
import { parse, type Invocation } from './shell'

export const RULES: readonly Rule[] = [
  storedAlias,
  forcePush,
  unsignedPush,
  commitSigning,
  publishedRewrite,
  comments,
  hygiene,
  worktreeName,
]

/**
 * A crude textual net for when the command cannot be checked at all: these
 * are refused rather than waved through unchecked.
 */
export const CRITICAL_FALLBACK_RE = /\bgit\b[^\n;|&]*\b(?:push|commit|rebase)\b/

export async function checkCommand(command: string, ctx: Context, rules = RULES): Promise<Verdict> {
  let invocations
  try {
    invocations = parse(command)
  } catch (err) {
    if (!CRITICAL_FALLBACK_RE.test(command)) return { matched: false, findings: [] }
    const why = err instanceof Error ? err.message : String(err)
    return {
      decision: 'deny',
      reason:
        'This command could not be parsed well enough to check it against the git ' +
        `history-safety rules (${why}). Refusing rather than allowing an unchecked ` +
        'git push/commit/rebase — split it into simpler commands.',
      matched: true,
      findings: [],
    }
  }
  const where = await directoryOf(invocations, ctx, rules)
  if (where === ctx.cwd) return evaluate(invocations, ctx, rules)
  if (where !== undefined) return evaluate(invocations, { ...ctx, cwd: where }, rules)
  // Where git would run is unknown: rules that read nothing (force flags)
  // still answer; a history-safety rule that needs the repo fails closed; an
  // advisory one reads nothing and so approves nothing.
  const lost = () =>
    Promise.reject(
      new Error(
        'the command changes directory in a way the hook cannot follow; run the `cd` as its own command first',
      ),
    )
  // a draft at an absolute path is the same file wherever the command runs
  const readFile = (path: string) => (/^(?:\/|~(?:\/|$))/.test(path) ? ctx.readFile(path) : lost())
  return evaluate(invocations, { ...ctx, git: lost, readFile }, rules)
}

/**
 * The one directory every checked invocation runs in, following the
 * command's own `cd` with a literal path: a subshell's move ends with it, and
 * a move in a pipeline or background job does not outlive its command.
 * Undefined when they run in more than one place, or where the hook cannot
 * follow: a computed path, `cd -`, `pushd`/`popd`, or a move in a
 * substitution.
 */
async function directoryOf(invocations: Invocation[], ctx: Context, rules: readonly Rule[]): Promise<string | undefined> {
  // only commands a rule reads the repository for: where `git status` runs is no matter
  const checked = (inv: Invocation) => rules.some(r => !r.readsNothing && selects(r, inv))
  let here: string | undefined = ctx.cwd
  // where each open subshell started
  const subshells: (string | undefined)[] = []
  const seen = new Set<string | undefined>()
  let before = ''
  // a move made in this `&&`/`||` list: after a `||` it may not have run
  let moved = false
  for (const [idx, inv] of invocations.entries()) {
    for (let k = 0; k < inv.opens; k++) subshells.push(here)
    const tool = inv.path[0]
    const piped = inv.op === '|' || inv.op === '&' || before === '|'
    if (tool === 'pushd' || tool === 'popd' || (tool === 'cd' && inv.nested)) here = undefined
    else if (tool === 'cd' && !piped) {
      const target = inv.words.slice(1).find(w => !w.startsWith('-') || /^-\d*$/.test(w))
      const to = await destination(here, target, ctx)
      // `cd X || exit` stops the command when the move fails
      const next = invocations.slice(idx + 1).find(n => !n.nested)
      const bails = inv.op === '||' && (next?.path[0] === 'exit' || next?.path[0] === 'return')
      // after `||` the move runs only if what came before failed
      // a move that fails leaves the shell where it was; only `&&`, or
      // `|| exit`, makes what follows depend on it
      here = (inv.op === '&&' || inv.op === '' || bails) && before !== '||' ? to : undefined
      moved = true
    } else if (checked(inv)) seen.add(before === '||' && moved ? undefined : here)
    for (let k = 0; k < inv.closes && subshells.length > 0; k++) here = subshells.pop()
    if (!inv.nested) {
      before = inv.op
      if (inv.op !== '&&' && inv.op !== '||') moved = false
    }
  }
  // a subshell the parse never saw close: where it ends is unknown
  if (subshells.length > 0 && seen.size > 0) return undefined
  if (seen.size === 0) return ctx.cwd
  return seen.size === 1 ? [...seen][0] : undefined
}

/** Where `cd target` from `here` leads; undefined when the hook cannot tell. */
async function destination(here: string | undefined, target: string | undefined, ctx: Context) {
  if (here === undefined) return undefined
  if (target === undefined || target === '~' || target.startsWith('~/')) {
    const home = await ctx.home().catch(() => undefined)
    // no HOME: where `~` leads is unknown
    return home ? resolve(home, target?.slice(2) ?? '') : undefined
  }
  if (/^[+-]/.test(target) || /[$`~*?[]/.test(target)) return undefined
  return resolve(here, target)
}

function resolve(from: string, path: string): string {
  const parts = path.startsWith('/') ? [] : from.split('/').filter(Boolean)
  for (const part of path.split('/')) {
    if (part === '..') parts.pop()
    else if (part && part !== '.') parts.push(part)
  }
  return `/${parts.join('/')}`
}
