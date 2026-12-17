// good-citizen: checks every Bash command Claude runs against the commit, PR
// and issue hygiene rules and the git history-safety rules, and puts the
// user's standing preferences in the system prompt.

import { atom, read, update } from 'claude-code'
import type { PluginOptions, Register } from 'claude-code'

import type { LoopState } from '../types'
import { CRITICAL_FALLBACK_RE, checkCommand } from './bash'
import type { Config, Context, Store, Verdict } from './policy'

const acks = atom({ plugin: 'good-citizen', key: 'acks' } as const, [] as string[])
const loops = atom({ plugin: 'good-citizen', key: 'loops' } as const, {} as Record<string, LoopState>)

// Old acknowledgements only matter for a retry right after the denial.
const MAX_ACKS = 500

// All git inspection for one command, as the Python hook allowed. The hook's
// own 10 s budget stops while a `$` call is in flight, so git's time is not
// counted there: this bound is the hook's own, so a hung git cannot stall the
// tool call.
const GIT_BUDGET_MS = 20_000

const PRIMER_CATS = ['shared', 'commit', 'pr', 'issue', 'comments'] as const
const PRIMER_LEAD = "The user's standing preferences for commits, PRs, issues and code comments:"

function stringList(value: PluginOptions[string] | undefined): string[] {
  if (Array.isArray(value)) return value.filter(s => s !== '')
  if (typeof value !== 'string') return []
  return value
    .split(/[,\n]/)
    .map(s => s.trim())
    .filter(s => s !== '')
}

export const register: Register = (on, options) => {
  const config: Config = { signoffCwdSubstrings: stringList(options['signoff_cwd_substrings']) }
  let primers: string | undefined
  let home: string | undefined

  // Decided at tool.call, which knows the loop the call runs in; an ask or an
  // allow is answered at classic.PreToolUse, which runs inside it and holds
  // the permission decision.
  const pending = new Map<string, Verdict>()

  on('tool.call', { tool: 'Bash' }, async ($, e, next) => {
    const command = e.command
    if (!command) return next(e)
    // Read here, inside the hook: the directory of the loop making the call,
    // so a subagent's commands are checked in its own worktree.
    const cwd = await $.session.cwd()

    const store: Store = {
      hasAck: async key => (await read($, acks)).includes(key),
      addAck: async key => {
        await update($, acks, list => [...list.filter(k => k !== key), key].slice(-MAX_ACKS))
      },
      getLoop: async key => (await read($, loops))[key],
      setLoop: async (key, value) => {
        await update($, loops, map => {
          const { [key]: _, ...rest } = map
          return value ? { ...rest, [key]: value } : rest
        })
      },
    }
    const deadline = (await $.clock.now()) + GIT_BUDGET_MS
    const ctx: Context = {
      command,
      cwd,
      ...(e.agentId ? { agentId: e.agentId } : {}),
      config,
      store,
      async git(args) {
        const remaining = deadline - (await $.clock.now())
        if (remaining <= 0) throw new Error('git inspection budget exhausted')
        const r = await $.process.run(['git', ...args], { cwd: this.cwd, timeoutMs: remaining })
        // Out of time or killed, however the run reports it: no answer, so a
        // critical rule fails closed rather than reading it as a clean repo.
        if ((await $.clock.now()) >= deadline) throw new Error('git inspection budget exhausted')
        if (r.exitCode >= 130) throw new Error(`git ${args[0] ?? ''} exited ${r.exitCode}`)
        // part of an answer reads as a clean one
        if (r.isStdoutTruncated) throw new Error(`git ${args[0] ?? ''} printed more than the hook can read`)
        return { exitCode: r.exitCode, stdout: r.stdout }
      },
      async home() {
        if (home) return home
        const r = await $.process.run(['printenv', 'HOME'])
        const found = r.exitCode === 0 ? r.stdout.trim() : ''
        if (!found.startsWith('/')) throw new Error('HOME is not set')
        home = found
        return home
      },
      async readFile(path) {
        if (path === '~' || path.startsWith('~/')) path = (await this.home()) + path.slice(1)
        if (!path.startsWith('/')) path = `${this.cwd.replace(/\/+$/, '')}/${path}`
        return $.fs.read(path)
      },
    }

    const verdict = await checkCommand(command, ctx)
    if (verdict.decision === 'deny') return { deny: verdict.reason ?? '' }
    if (verdict.decision === undefined && !verdict.context) return next(e)
    if (verdict.decision !== undefined) pending.set(e.tool_use_id, verdict)
    let ran
    try {
      ran = await next(e)
    } finally {
      pending.delete(e.tool_use_id)
    }
    if (ran.deny !== undefined || !verdict.context) return ran
    return { ...ran, context: [...(ran.context ?? []), verdict.context] }
  }).catch(($, e, next) => {
    // Once next ran, next(e) replays what that call settled to (its result or
    // its error) and runs nothing twice: plugin-authoring reference, `.catch`.
    if (next.called) return next(e)
    if (!CRITICAL_FALLBACK_RE.test(e.command)) return next(e)
    return {
      deny:
        'The git history-safety check could not run on this command. Refusing ' +
        'rather than letting a git push/commit/rebase through unchecked; retry it, ' +
        'or split it into simpler commands.',
    }
  })

  on('classic.PreToolUse', { tool: 'Bash' }, async ($, e, next) => {
    const verdict = pending.get(e.tool_use_id)
    if (verdict === undefined) return next(e)
    // A settings hook beneath may still refuse or ask: deny > ask > allow.
    const below = await next(e)
    if (below.deny !== undefined || below.ask !== undefined) return below
    if (verdict.decision === 'ask') return { ...below, allow: undefined, ask: verdict.reason ?? '' }
    return { ...below, allow: true as const }
  }).catch(($, e, next) => {
    // a replay, as above: nothing runs twice
    if (next.called) return next(e)
    const verdict = pending.get(e.tool_use_id)
    return verdict?.decision === 'ask' ? { ask: verdict.reason ?? '' } : next(e)
  })

  /** The primers, read once from the files the plugin ships. */
  async function primerText(fsRead: (path: string) => Promise<string>, root: string): Promise<string> {
    if (primers !== undefined) return primers
    const parts: string[] = []
    for (const cat of PRIMER_CATS) {
      try {
        parts.push((await fsRead(`${root}/hygiene/primer-${cat}.md`)).trim())
      } catch {
        // a missing primer leaves the others in place
      }
    }
    if (parts.length === 0) return ''
    primers = `${PRIMER_LEAD}\n\n${parts.join('\n\n')}`
    return primers
  }

  // In the system prompt the primers are in place before anything is drafted
  // and survive compaction.
  on('prompt.compose', async ($, e, next) => {
    const composed = await next(e)
    if (e.traits.includes('bare')) return composed
    const text = await primerText(p => $.fs.read(p), $.plugin.root)
    if (!text) return composed
    return {
      ...composed,
      sections: [...composed.sections, { id: 'good-citizen:primers', text, scope: 'session' as const }],
    }
  })

  // A subagent runs on its own system prompt, so it gets them at its start.
  on('classic.SubagentStart', async ($, e, next) => {
    const started = await next(e)
    const text = await primerText(p => $.fs.read(p), $.plugin.root)
    if (!text) return started
    return { ...started, additionalContext: [...(started.additionalContext ?? []), text] }
  })

  // The hygiene rules refuse attribution lines, so Claude Code is not asked
  // to write them in the first place.
  on('attribution.text', () => ({ text: '' }))
}
