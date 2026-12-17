// Commit-message / PR / issue hygiene rules. ADVISORY: a bug here must never
// block work, which is also why the ack-and-retry escape exists and why the
// loop guard hands a finding that survives two rewrites to the user.

import { digest, type Config, type Context, type Finding, type Rule } from './policy'
import { substitutionAt, type Invocation } from './shell'

type Kind = 'commit' | 'pr' | 'issue'

const HYGIENE_COMMANDS: readonly (readonly [readonly string[], Kind])[] = [
  [['git', 'commit'], 'commit'],
  [['gh', 'pr', 'create'], 'pr'],
  [['gh', 'pr', 'edit'], 'pr'],
  [['gh', 'pr', 'comment'], 'pr'],
  [['gh', 'issue', 'create'], 'issue'],
  [['gh', 'issue', 'comment'], 'issue'],
  [['gh', 'issue', 'edit'], 'issue'],
]

const INLINE_BODY_LIMIT = 200
const SUBJECT_LIMIT = 70
const PR_TITLE_LIMIT = 70

const CAT_HEREDOC_RE = /^\$\(\s*cat\s+<<-?\s*(['"]?)([A-Za-z0-9_][A-Za-z0-9_.-]*)\1\n(.*)\n\2\s*\)$/s

/**
 * The `$(cat <<EOF … EOF)` substitution `value` is, if it is exactly one: the
 * body ends at the first delimiter line, as the shell reads it, so nothing
 * after it can pass as message text.
 */
function catHeredoc(value: string): RegExpExecArray | undefined {
  const m = CAT_HEREDOC_RE.exec(value.trim())
  if (!m || m[3]!.split('\n').some(line => line.replace(/^\t+/, '') === m[2])) return undefined
  return m
}

type Role = 'msg' | 'file' | 'skip' | 'trailer' | 'title' | 'body' | 'bodyfile' | 'flagonly'

const GH_SKIPS = ['-a', '--assignee', '-l', '--label', '-m', '--milestone', '-p', '--project', '-R', '--repo', '-T', '--template']

const roles = (entries: Record<string, Role>, skips: readonly string[] = []) =>
  new Map<string, Role>([...Object.entries(entries), ...skips.map(s => [s, 'skip'] as const)])

const FLAGS_WITH_VALUE: Record<Kind, Map<string, Role>> = {
  commit: roles(
    { '-m': 'msg', '--message': 'msg', '-F': 'file', '--file': 'file', '--trailer': 'trailer' },
    ['-C', '--reuse-message', '-c', '--author', '--date', '-t', '--template', '--fixup', '--squash'],
  ),
  pr: roles(
    { '-t': 'title', '--title': 'title', '-b': 'body', '--body': 'body', '-F': 'bodyfile', '--body-file': 'bodyfile' },
    [...GH_SKIPS, '-B', '--base', '-H', '--head', '-r', '--reviewer'],
  ),
  issue: roles(
    {
      '-t': 'title',
      '--title': 'title',
      '-b': 'body',
      '--body': 'body',
      '-F': 'bodyfile',
      '--body-file': 'bodyfile',
      '--edit-last': 'flagonly',
    },
    [
      ...GH_SKIPS,
      '--add-label',
      '--remove-label',
      '--add-assignee',
      '--remove-assignee',
      '--add-project',
      '--remove-project',
    ],
  ),
}

/** Length in code points, as a person counts characters. */
const clen = (s: string) => [...s].length

export function kindOf(inv: Invocation): Kind | undefined {
  return HYGIENE_COMMANDS.find(([prefix]) => inv.matches(prefix))?.[1]
}

export type Artifact = {
  kind: Kind
  /** PR/issue title; a commit's subject is its body's first line. */
  title: string
  body: string
  source: 'inline' | 'heredoc' | 'file' | 'none'
  /** The message comes from a file outside the temporary directories. */
  sensitive: boolean
  signoffFlag: boolean
  extractionFailed: boolean
  /** gh subcommand: create | edit | comment */
  action: string
}

const subjectOf = (art: Artifact) =>
  art.kind === 'commit' ? (art.body.split('\n', 1)[0] ?? '').trim() : art.title.trim()

const fullOf = (art: Artifact) => (art.title ? `${art.title}\n${art.body}`.trim() : art.body)

/** Builds the artifact from an already tokenized invocation. */
export async function extract(inv: Invocation, kind: Kind, ctx: Context): Promise<Artifact> {
  const art: Artifact = {
    kind,
    title: '',
    body: '',
    source: 'none',
    sensitive: false,
    signoffFlag: false,
    extractionFailed: false,
    action: inv.path[2] ?? '',
  }
  const words = inv.words
  const flags = FLAGS_WITH_VALUE[kind]
  const msgs: string[] = []
  let i = 0
  while (i < words.length) {
    const w = words[i]!
    if (kind === 'commit' && (w === '-s' || w === '--signoff')) {
      art.signoffFlag = true
      i++
      continue
    }
    let name = w
    let val: string | undefined
    if (w.startsWith('--') && w.includes('=')) {
      const at = w.indexOf('=')
      name = w.slice(0, at)
      val = w.slice(at + 1)
    }
    const role = flags.get(name)
    if (role === undefined || role === 'flagonly') {
      i++
      continue
    }
    if (val === undefined) {
      if (i + 1 >= words.length) {
        i++
        continue
      }
      val = words[i + 1]!
      i += 2
    } else i++

    if (role === 'skip') continue
    if (role === 'trailer') {
      // trailers via --trailer count as message text
      msgs.push(val)
      continue
    }
    if (role === 'title') {
      art.title = val
      if (art.source === 'none') art.source = 'inline'
    } else if (role === 'msg' || role === 'body') {
      const m = catHeredoc(val)
      if (m) {
        msgs.push(m[3]!)
        // a quoted delimiter expands nothing, so it is as safe as a file
        art.source = m[1] ? 'heredoc' : 'inline'
      } else {
        msgs.push(val)
        art.source = 'inline'
      }
    } else if (STDIN_PATHS.has(val)) {
      if (inv.heredocs.length > 0) {
        msgs.push(inv.heredocs[0]!)
        // an unquoted delimiter lets the shell expand the body, like an inline one
        art.source = inv.expands ? 'inline' : 'heredoc'
      } else art.extractionFailed = true
    } else if (val.startsWith('/dev/')) {
      // a device or stream: reading it could block on the session's own input
      art.extractionFailed = true
    } else {
      // A draft written for the purpose lives in a temporary directory. Any
      // other file may not be meant for publishing (a config, a key), so the
      // user decides; it is still checked.
      if (!TEMP_DIR_RE.test(val) || /(?:^|\/)\.\.(?:\/|$)/.test(val)) art.sensitive = true
      try {
        msgs.push(await ctx.readFile(val))
        art.source = 'file'
      } catch {
        art.extractionFailed = true
      }
    }
  }
  art.body = msgs.join('\n\n')
  // editor-based flow or --fill: nothing to validate
  if (!art.body && !art.title && !art.signoffFlag) art.extractionFailed = true
  return art
}

// ------------------------------------------------------------------ rules

const FENCE_RE = /^(```|~~~)/

/** Lines with fenced blocks marked and inline `code` spans blanked out. */
function codeStrippedLines(text: string): [string, boolean][] {
  let inFence = false
  return text.split('\n').map(line => {
    if (FENCE_RE.test(line.trim())) {
      inFence = !inFence
      return ['', true]
    }
    if (inFence) return ['', true]
    return [line.replace(/`[^`]*`/g, m => ' '.repeat(m.length)), false]
  })
}

const prose = (text: string) =>
  codeStrippedLines(text)
    .filter(([, isCode]) => !isCode)
    .map(([line]) => line)
    .join('\n')

const TRAILER_RE = /^(Co-Authored-By|Signed-off-by|Acked-by|Reviewed-by):\s*(.+)$/gim
const ATTRIBUTION_RES = [
  /🤖\s*Generated with/u,
  /generated (?:by|with) (?:\[?an? )?\[?claude/i,
  /co-authored-by:.*claude/i,
]
const CLOSE_KW = String.raw`(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)`
const CLOSING_MULTI_RE = new RegExp(String.raw`\b${CLOSE_KW}\b:?\s+#\d+(?:\s*,\s*(?:and\s+)?#\d+)+`, 'i')
const CLOSING_NEG_RE = new RegExp(
  String.raw`\b(?:not|never|no|doesn'?t|does\s+not|won'?t|isn'?t|without|don'?t)\b\W+(?:\w+\W+){0,3}?${CLOSE_KW}\s+#\d+`,
  'i',
)
const SUMMARY_RE = /<\/summary>[ \t]*\n(?![ \t]*\n)(?![ \t]*\n?$)/
const LOCAL_PATH_RE = /(?:^|[\s("'[<])((?:\/tmp|\/Users|\/private|\/var\/folders|~\/\.claude)\/[^\s)"'\]>,]*)/
const STRUCT_TOKEN_RE = /^\s{0,3}(?:[-*+]\s|\d+[.)]\s|>\s?|#{1,6}\s|=+\s*$)/
const HEADING_RE = /^#{1,6}\s+(.*)$/
const CI_CMD_RE = new RegExp(
  String.raw`\b(?:(?:npm|yarn|pnpm|bun)\s+(?:run\s+)?(?:test|lint|check|typecheck|build)` +
    String.raw`|make\s+(?:test|check|lint)|go\s+(?:test|vet|build)` +
    String.raw`|cargo\s+(?:test|check|clippy|build|fmt)|pytest|tox|ruff|mypy|eslint|tsc)\b`,
  'i',
)
const MENTION_RE = /(?<![\w.@/`])@([A-Za-z0-9](?:[A-Za-z0-9-]{0,38})?)\b/g
const BARE_REF_RE = /(?<![\w&/#])#(\d{1,6})\b/g
const REF_INTENT_RE = new RegExp(
  String.raw`(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?|see|refs?|references?` +
    String.raw`|issues?|prs?|pull|follow[- ]?up(?:\s+to)?|relate[sd]?(?:\s+to)?|address(?:es|ed)?` +
    String.raw`|track(?:s|ed|ing)?|per|via|from|in|of|and|or|,)\W{0,3}$`,
  'i',
)
// both a digit and a letter: pure digits are dates or numbers, not SHAs
const HEX_RE = /\b(?=[0-9a-f]*\d)(?=[0-9a-f]*[a-f])[0-9a-f]{7,40}\b/g

type Tier = 'A' | 'B' | 'C'
type RawFinding = { tier: Tier; rule: string; msg: string; tokens?: string[]; kind?: Kind }

export function runChecks(art: Artifact, cfg: Config, cwd: string): RawFinding[] {
  const f: RawFinding[] = []
  const add = (tier: Tier, rule: string, msg: string) => f.push({ tier, rule, msg })
  const full = fullOf(art)
  const fullProse = prose(full)
  const kind = art.kind

  // ---- Tier A
  if (kind === 'commit') {
    const subj = subjectOf(art)
    if (clen(subj) > SUBJECT_LIMIT) {
      add('A', 'subject-length', `Commit subject is ${clen(subj)} chars (limit ~70) — shorten it.`)
    }
    if (subj.endsWith('.') && !subj.endsWith('...')) {
      add('A', 'subject-period', 'Drop the trailing period from the commit subject.')
    }
  }
  const signoffOk = cfg.signoffCwdSubstrings.some(s => s && cwd.includes(s))
  for (const m of full.matchAll(TRAILER_RE)) {
    const name = m[1]!
    if (name.toLowerCase() === 'signed-off-by' && signoffOk) continue
    add(
      'A',
      'trailer',
      `Remove the \`${name}:\` trailer — commits/bodies should carry no trailers ` +
        "unless the repo's contribution guide requires them.",
    )
  }
  if (art.signoffFlag && !signoffOk) {
    add('A', 'signoff-flag', "Drop `-s`/`--signoff` — it adds a Signed-off-by trailer this repo doesn't require.")
  }
  if (ATTRIBUTION_RES.some(re => re.test(full))) {
    add(
      'A',
      'attribution',
      'Remove the Claude/AI attribution line (e.g. `🤖 Generated with ...`, `Co-Authored-By: Claude ...`).',
    )
  }
  if (kind === 'pr' || kind === 'commit') {
    const multi = CLOSING_MULTI_RE.exec(fullProse)
    if (multi) {
      add(
        'A',
        'closing-multi',
        `\`${multi[0]}\` only closes the first issue — GitHub needs one closing ` +
          'keyword per issue: `Closes #1. Closes #2.`',
      )
    }
    const neg = CLOSING_NEG_RE.exec(fullProse)
    if (neg) {
      add(
        'A',
        'closing-negated',
        `\`${neg[0].trim()}\`: GitHub ignores the negation and will still auto-close ` +
          'that issue on merge. Say `leaves #N open` / `does not address #N` instead.',
      )
    }
  }
  if ((kind === 'pr' || kind === 'issue') && SUMMARY_RE.test(art.body)) {
    add(
      'A',
      'summary-blank-line',
      "Add a blank line after `</summary>` — without it the Markdown inside `<details>` doesn't render.",
    )
  }
  if (kind === 'pr' && (art.action === 'create' || art.action === 'edit')) {
    const title = art.title.trim()
    if (clen(title) > PR_TITLE_LIMIT) {
      add('A', 'pr-title', `PR title is ${clen(title)} chars (limit ${PR_TITLE_LIMIT}) — shorten it.`)
    }
  }
  if (art.source === 'inline' && art.body) {
    const hazards = ['`', '$', '!'].filter(ch => art.body.includes(ch))
    if (clen(full) > INLINE_BODY_LIMIT || hazards.length > 0) {
      const why =
        hazards.length > 0 ? `contains ${hazards.map(h => `'${h}'`).join(', ')}` : `is ${clen(full)} chars`
      const fix = kind === 'commit' ? '--file' : '--body-file'
      add(
        'A',
        'inline-body',
        `Inline message/body ${why} — shell quoting will mangle it. Write the body ` +
          `to a temp file with the Write tool and pass \`${fix} <path>\`.`,
      )
    }
  }
  const local = LOCAL_PATH_RE.exec(fullProse)
  if (local) {
    add(
      'A',
      'local-path',
      `\`${local[1]}\` is a local-only path — the artifact is permanent; remove ` +
        'references to scratch/local files or replace with a sharable source.',
    )
  }

  // ---- Tier B
  const lines = codeStrippedLines(art.body)
  for (let idx = 1; idx < lines.length; idx++) {
    const [line, isCode] = lines[idx]!
    const [prev, prevCode] = lines[idx - 1]!
    if (isCode || prevCode) continue
    if (
      STRUCT_TOKEN_RE.test(line) &&
      prev.trim() &&
      !STRUCT_TOKEN_RE.test(prev) &&
      clen(prev.trim()) > 30 &&
      !/[:.!?]["')\]]?\s*$/.test(prev)
    ) {
      add(
        'B',
        'hard-wrap',
        `Line ${idx + 1} starts with \`${line.trim().slice(0, 12)}…\` mid-paragraph — a ` +
          'hard-wrapped line landing a Markdown token at column 0 breaks rendering. ' +
          'Keep each paragraph on one line and let GitHub wrap.',
      )
      break
    }
  }
  if (kind === 'pr') {
    const bulletShas = lines.filter(
      ([l, c]) => !c && /^\s*[-*+]\s/.test(l) && (/\b[0-9a-f]{7,40}\b/.test(l) || /^\s*[-*+]\s+commit\b/.test(l)),
    ).length
    if (bulletShas >= 2) {
      add(
        'B',
        'commit-enumeration',
        'PR body enumerates branch commits — the commit list is already on the PR ' +
          'and drifts after rebases. Describe the change as a whole.',
      )
    }
    type Section = { title: string; hasLink: boolean; bullets: string[] }
    const sections: Section[] = []
    let section: Section | undefined
    for (const [l, c] of [...lines, ['# _end', false] as [string, boolean]]) {
      const hm = c ? null : HEADING_RE.exec(l.trim())
      if (hm) {
        if (section) sections.push(section)
        section = { title: hm[1]!, hasLink: false, bullets: [] }
        continue
      }
      if (section && !c) {
        if (/#\d+|https?:\/\//.test(l)) section.hasLink = true
        if (/^\s*(?:[-*+]|\d+[.)])\s+\S/.test(l)) section.bullets.push(l)
      }
    }
    for (const { title, hasLink, bullets } of sections) {
      if (/^(follow[- ]?ups?|next steps|future work)\b/i.test(title) && !hasLink) {
        add(
          'B',
          'followups-no-links',
          `Section “${title}” lists follow-ups with no filed issues — ` +
            "conversation-only ideas don't belong on the PR; file issues and link them.",
        )
      }
      if (/^test(ing|\s+plan)?\b/i.test(title) && bullets.length > 0 && bullets.every(b => CI_CMD_RE.test(b))) {
        add(
          'B',
          'testplan-restates-ci',
          `Section “${title}” only restates CI commands — pointing at CI is enough; ` +
            'list only verification beyond CI, if any.',
        )
      }
    }
  }

  // ---- Tier C
  const tokens: string[] = []
  for (const m of fullProse.matchAll(MENTION_RE)) tokens.push(`@${m[1]}`)
  for (const m of fullProse.matchAll(BARE_REF_RE)) {
    if (!REF_INTENT_RE.test(fullProse.slice(Math.max(0, m.index - 30), m.index))) tokens.push(`#${m[1]}`)
  }
  for (const m of fullProse.matchAll(HEX_RE)) tokens.push(m[0].slice(0, 12))
  if (tokens.length > 0) {
    const toks = [...new Set(tokens)].sort()
    const shown = toks
      .slice(0, 8)
      .map(t => `\`${t}\``)
      .join(', ')
    f.push({
      tier: 'C',
      rule: 'bare-autolink',
      msg:
        `Bare token(s) ${shown} will ping a user / auto-link on GitHub. Wrap in ` +
        'backticks if meant literally; if the mention/link is intentional, re-run ' +
        'the identical command to proceed.',
      tokens: toks,
    })
  }
  return f
}

const LOOP_ASK =
  "Hygiene findings persisted across two rewrites, so this is the user's call: " +
  'approving runs the command as written. If it is declined, the command did ' +
  'not run — report it as not run, not as done.'

/**
 * Validates every drafted commit, PR and issue in the command. Takes the
 * whole batch because the Tier C ack-and-retry and the loop guard are keyed
 * on the combined finding set.
 */
/**
 * Whether a clean draft may approve its whole invocation: nothing in it runs
 * code beyond the command itself. A substitution other than the
 * `$(cat <<EOF … EOF)` message, a process substitution, or a git option that
 * sets config (`-c core.fsmonitor=…`), an assignment or wrapper ahead of
 * the command (`GIT_CONFIG_PARAMETERS=…`, `sudo`) leaves the decision to the
 * user.
 */
function vouchable(inv: Invocation): boolean {
  // a repository the command names may hold hooks the user never saw
  if (inv.prefixed || inv.nested || inv.repoOpts().length > 0) return false
  if (inv.gitopts.some(o => /^(?:-c|--config-env|--exec-path)/.test(o))) return false
  if (/[<>]\(/.test(inv.seg) || inv.expands || writesFile(inv.seg)) return false
  return inv.words.every(w => {
    const value = w.startsWith('--') && w.includes('=') ? w.slice(w.indexOf('=') + 1) : w
    if (!(w.includes('$(') || w.includes('`'))) return true
    // only a quoted delimiter keeps the shell from expanding the text
    const doc = catHeredoc(value)
    return doc !== undefined && (doc[1] !== '' || !/[$`]/.test(doc[3]!))
  })
}

/**
 * Whether the segment redirects output to a file: approving the command
 * would approve that write. Duplicating a descriptor (`2>&1`) and
 * `/dev/null` write nothing.
 */
function writesFile(seg: string): boolean {
  let sq = false
  let dq = false
  for (let i = 0; i < seg.length; i++) {
    const c = seg[i]!
    const sub = sq ? -1 : substitutionAt(seg, i)
    if (sub !== -1) i = sub
    else if (sq) sq = c !== "'"
    else if (c === '\\') i++
    else if (dq) dq = c !== '"'
    else if (c === "'") sq = true
    else if (c === '"') dq = true
    else if (c === '>') {
      const target = /^>?\|?\s*(\S*)/.exec(seg.slice(i + 1))![1]!
      if (!/^(?:&\d*-?|\/dev\/null)$/.test(target)) return true
      if (seg[i + 1] === '>') i++
    }
  }
  return false
}

/** Where drafts are written: the system's temporary directories, Claude's scratchpads included. */
const TEMP_DIR_RE = /^\/(?:private\/)?(?:tmp|var\/folders)\//

/** The file names `-F`/`--body-file` take for the command's own stdin. */
const STDIN_PATHS = new Set(['-', '/dev/stdin', '/dev/fd/0'])

/** Runs a store call; memory that cannot be read or written never drops a finding. */
async function tolerant<T>(call: Promise<T>, fallback: T): Promise<T> {
  try {
    return await call
  } catch {
    return fallback
  }
}

export const hygiene: Rule = {
  name: 'hygiene',
  tier: 'advisory',
  prefixes: HYGIENE_COMMANDS.map(([prefix]) => prefix),
  async check(invocations, ctx) {
    const pairs = invocations.flatMap(inv => {
      const kind = kindOf(inv)
      return kind ? [[inv, kind] as const] : []
    })
    const kinds = [...new Set(pairs.map(([, k]) => k))].sort()

    let findings: RawFinding[] = []
    // A draft that could not be read in full is not asserted clean.
    let unread = false
    for (const [inv, kind] of pairs) {
      const art = await extract(inv, kind, ctx)
      unread ||= art.extractionFailed || art.sensitive || !vouchable(inv)
      // nothing to validate
      if (art.extractionFailed && !fullOf(art)) continue
      for (const fi of runChecks(art, ctx.config, ctx.cwd)) findings.push({ ...fi, kind })
    }

    // Tier C ack-and-retry: drop C findings whose token set was already
    // presented once this session.
    const cFindings = findings.filter(fi => fi.tier === 'C')
    if (cFindings.length > 0) {
      const tokset = [...new Set(cFindings.flatMap(fi => fi.tokens ?? []))].sort()
      const ack = `ack:${digest(tokset.join('\n'))}`
      if (await tolerant(ctx.store.hasAck(ack), false)) findings = findings.filter(fi => fi.tier !== 'C')
      else await tolerant(ctx.store.addAck(ack), undefined)
    }

    const loopKey = kinds.join('-')
    if (findings.length > 0) {
      const rules = [...new Set(findings.map(fi => fi.rule))].sort()
      const prev = (await tolerant(ctx.store.getLoop(loopKey), undefined)) ?? { count: 0, rules: [] }
      const shrunk = rules.length < prev.rules.length && rules.every(r => prev.rules.includes(r))
      if (prev.count >= 2 && !shrunk) {
        // Two rewrites did not clear the findings, so the user decides. With
        // no one to ask (headless runs) the engine turns this into a denial.
        await tolerant(ctx.store.setLoop(loopKey, undefined), undefined)
        const msg = [LOOP_ASK, ...findings.map(fi => `- ${fi.msg}`)].join('\n')
        return [{ decision: 'ask', rule: 'hygiene', msg, tier: 'advisory' }]
      }
      await tolerant(ctx.store.setLoop(loopKey, { count: shrunk ? 1 : prev.count + 1, rules }), undefined)
      return findings.map(
        (fi): Finding => ({ decision: 'deny', rule: `${fi.kind}/${fi.rule}`, msg: fi.msg, tier: 'advisory' }),
      )
    }

    // Clean pass: clear the loop guard and assert allow. The allow is what
    // keeps a validated `git commit` from falling through to a prompt, so a
    // draft it could not read falls through instead.
    await tolerant(ctx.store.setLoop(loopKey, undefined), undefined)
    if (unread) return []
    return [{ decision: 'allow', rule: 'hygiene', msg: '', tier: 'advisory' }]
  },
}
