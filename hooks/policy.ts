// Rule registry, criticality tiers and the decision fold.
//
// Each rule runs isolated, so a bug in a hygiene rule cannot take down the
// force-push rule. An ADVISORY rule that throws is skipped (a style gate never
// blocks work); a CRITICAL rule that throws denies, so a bug in it never
// silently removes push protection.

import type { Invocation } from './shell'

export type Decision = 'allow' | 'ask' | 'deny'
export type Tier = 'critical' | 'advisory'

export type Finding = {
  /** `note`: no decision, only `context` for the model. */
  decision: Decision | 'note'
  rule: string
  msg: string
  tier: Tier
  /** Text the model reads after the command's result. */
  context?: string
}

export type GitResult = { exitCode: number; stdout: string }

export type LoopState = { count: number; rules: string[] }

/** Per-session memory: acknowledgements and the hygiene loop guard. */
export type Store = {
  hasAck(key: string): Promise<boolean>
  /** Rejects when the acknowledgement could not be kept. */
  addAck(key: string): Promise<void>
  getLoop(key: string): Promise<LoopState | undefined>
  setLoop(key: string, value: LoopState | undefined): Promise<void>
}

export type Config = { signoffCwdSubstrings: readonly string[] }

/** Per-call facts and capabilities the rules need. */
export type Context = {
  command: string
  cwd: string
  /** The subagent the call comes from; absent on the main loop. */
  agentId?: string
  config: Config
  store: Store
  git(args: readonly string[]): Promise<GitResult>
  /** Resolves `~` and relative paths against the working directory. */
  readFile(path: string): Promise<string>
  /** The user's home directory, for `~`. */
  home(): Promise<string>
}

/** Whether a rule looks at an invocation. */
export function selects(rule: Rule, inv: Invocation): boolean {
  return rule.prefixes.some(p => inv.matches(p)) && (rule.selects?.(inv) ?? true)
}

export type Rule = {
  name: string
  tier: Tier
  prefixes: readonly (readonly string[])[]
  /** Reads nothing from the repository, so where its commands run does not matter. */
  readsNothing?: boolean
  /** Narrows the invocations its prefixes match. */
  selects?(inv: Invocation): boolean
  /** Receives every matching invocation at once. */
  check(invocations: Invocation[], ctx: Context): Promise<Finding[]>
}

export type Verdict = {
  decision?: Decision
  reason?: string
  context?: string
  matched: boolean
  findings: Finding[]
}

const PRECEDENCE: Record<Decision, number> = { allow: 0, ask: 1, deny: 2 }

/** Runs every applicable rule and folds the findings: deny > ask > allow. */
export async function evaluate(
  invocations: Invocation[],
  ctx: Context,
  rules: readonly Rule[],
): Promise<Verdict> {
  const findings: Finding[] = []
  const allowed = new Set<Invocation>()
  let matched = false
  for (const rule of rules) {
    const selected = invocations.filter(inv => selects(rule, inv))
    if (selected.length === 0) continue
    matched = true
    try {
      const found = await rule.check(selected, ctx)
      findings.push(...found)
      if (found.some(f => f.decision === 'allow')) for (const inv of selected) allowed.add(inv)
    } catch (err) {
      if (rule.tier === 'critical') {
        const why = err instanceof Error ? `${err.name}: ${err.message}` : String(err)
        findings.push({
          decision: 'deny',
          rule: rule.name,
          tier: 'critical',
          msg:
            `Safety rule \`${rule.name}\` could not be evaluated (${why}). Refusing ` +
            'rather than letting the command through unchecked.',
        })
      }
    }
  }

  const blocking = findings.filter(
    (f): f is Finding & { decision: 'ask' | 'deny' } => f.decision === 'ask' || f.decision === 'deny',
  )
  if (blocking.length > 0) {
    const decision = blocking
      .map(f => f.decision)
      .reduce((a, b) => (PRECEDENCE[b] > PRECEDENCE[a] ? b : a))
    return { decision, reason: render(blocking), matched: true, findings }
  }

  // `allow` is opt-in, never a consequence of merely matching: the hygiene
  // rules assert it on a validated artifact, while the git-history rules stay
  // silent on a pass, so a push that clears them is not auto-approved. It
  // covers only the invocations a rule vouched for: with anything else in the
  // command (`git commit … && git push`), the user's permissions decide.
  const context = findings.flatMap(f => (f.context ? [f.context] : [])).join('\n\n')
  const notes = context ? { context } : {}
  // an assignment on its own (`PATH=…;`) changes what the rest runs: it counts
  const commands = invocations.filter(inv => inv.words.length > 0 || /[A-Za-z_][A-Za-z0-9_]*(?:\[[^\]]*\])?\+?=/.test(inv.seg))
  if (allowed.size > 0 && commands.every(inv => allowed.has(inv))) return { decision: 'allow', matched: true, findings, ...notes }
  return { matched, findings, ...notes }
}

/** One message listing every blocking finding, so one denial reports all. */
export function render(blocking: readonly Finding[]): string {
  if (blocking.length === 1) return blocking[0]!.msg
  return [
    `${blocking.length} policy finding(s) — fix all and re-run:`,
    ...blocking.map((f, i) => `${i + 1}. [${f.rule}] ${f.msg}`),
  ].join('\n')
}

/** A short, stable key for a long text (FNV-1a, 64 bits as two halves). */
export function digest(text: string): string {
  let h1 = 0x811c9dc5
  let h2 = 0x01000193
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i)
    h1 = Math.imul(h1 ^ c, 0x01000193) >>> 0
    h2 = Math.imul(h2 ^ c, 0x5bd1e995) >>> 0
  }
  return h1.toString(16).padStart(8, '0') + h2.toString(16).padStart(8, '0')
}
