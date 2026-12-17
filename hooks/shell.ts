// Shell command parsing shared by every policy rule.
//
// Quote- and heredoc-aware: a heredoc body is data, not a command. Ambiguity
// resolves toward fewer segments: false negatives are acceptable here, false
// positives are not.

const GIT_OPTS_WITH_VALUE = new Set([
  '-C', '-c', '--git-dir', '--work-tree', '--namespace', '--config-env', '--attr-source', '--super-prefix', '--list-cmds',
])

/** The git options that only say where the repository is. */
const GIT_LOCATION_OPTS = new Set(['-C', '--git-dir', '--work-tree', '--namespace'])

/** The command could not be parsed well enough to police it. */
export class ParseError extends Error {}

/**
 * One top-level command and its heredoc bodies. `expands`: a body under an
 * unquoted delimiter holds `$` or a backtick, which the shell expands.
 */
export type Segment = { text: string; heredocs: string[]; expands: boolean; op: string }

type Pending = { delim: string; stripTabs: boolean; quoted: boolean; into: Segment }

/**
 * Splits a command into top-level segments. Tracks quotes, backslash escapes,
 * substitutions and heredocs; a heredoc body is attached to the segment whose
 * redirection introduced it. A `$(…)` or backtick substitution is copied
 * whole, as the shell reads it: its quotes, heredocs and parens are its own.
 */
export function splitTopLevel(cmd: string): Segment[] {
  const segs: Segment[] = []
  let cur = ''
  // the segment being read; its heredoc bodies arrive after its line ends
  let seg: Segment = { text: '', heredocs: [], expands: false, op: '' }
  const pending: Pending[] = []
  const n = cmd.length
  let i = 0
  let inSq = false
  let inDq = false

  // `op`: the operator that ends the segment, '' at the end of the command
  const flush = (op: string) => {
    seg.text = cur.trim()
    seg.op = op
    if (seg.text) segs.push(seg)
    cur = ''
    seg = { text: '', heredocs: [], expands: false, op: '' }
  }

  while (i < n) {
    const c = cmd[i]!
    if (inSq) {
      cur += c
      if (c === "'") inSq = false
      i++
      continue
    }
    if (c === '\\' && i + 1 < n) {
      cur += c + cmd[i + 1]!
      i += 2
      continue
    }
    const sub = substitutionAt(cmd, i)
    if (sub !== -1) {
      cur += cmd.slice(i, sub + 1)
      i = sub + 1
      continue
    }
    if (inDq) {
      cur += c
      if (c === '"') inDq = false
      i++
      continue
    }
    if (c === "'" || c === '"') {
      if (c === "'") inSq = true
      else inDq = true
      cur += c
      i++
      continue
    }
    if (c === '#' && (cur === '' || /\s$/.test(cur))) {
      // a comment, to the end of the line: its quotes are not quotes
      const nl = cmd.indexOf('\n', i)
      i = nl === -1 ? n : nl
      continue
    }
    if (cmd.startsWith('<<<', i)) {
      // a here-string: its `<<` is no heredoc
      cur += '<<<'
      i += 3
      continue
    }
    const doc = heredocAt(cmd, i)
    if (doc) {
      pending.push({ ...doc, into: seg })
      cur += cmd.slice(i, doc.end)
      i = doc.end
      continue
    }
    if (c === '\n' && pending.length > 0) {
      // heredoc bodies are not command segments
      cur += c
      i++
      for (const { delim, stripTabs, quoted, into } of pending.splice(0)) {
        const read = readBody(cmd, i, delim, stripTabs)
        i = read.end
        into.heredocs.push(read.body)
        if (!quoted && /[$`]/.test(read.body)) into.expands = true
      }
      // the line after the bodies is a command of its own
      flush('\n')
      continue
    }
    if (c === '\n' || c === ';') {
      flush(c)
      i++
      continue
    }
    const two = cmd.slice(i, i + 2)
    if (two === '&&' || two === '||') {
      flush(two)
      i += 2
      continue
    }
    // `>&2`, `&>file` and `<&0` are redirections, not background jobs
    const redirect = c === '&' && (/[<>]$/.test(cur) || cmd[i + 1] === '>')
    if (c === '|' || (c === '&' && !redirect)) {
      flush(c)
      i++
      continue
    }
    cur += c
    i++
  }
  if (inSq || inDq) throw new Error('unterminated quote')
  flush('')
  return segs
}

/** Where the `$(…)` substitution starting at `i` ends (its `)`), or -1 when none starts there. */
export function substitutionAt(cmd: string, i: number): number {
  return cmd.startsWith('$(', i) ? closeOf(cmd, i + 2) : -1
}

/**
 * The index of the `)` that closes a substitution whose text starts at `j`,
 * reading it as the shell does: quotes, escapes, nested substitutions,
 * subshell parens, comments and heredoc bodies. Throws when it never closes.
 */
function closeOf(cmd: string, j: number): number {
  let parens = 0
  const pending: { delim: string; stripTabs: boolean }[] = []
  while (j < cmd.length) {
    const c = cmd[j]!
    if (c === '\\') {
      j += 2
      continue
    }
    if (c === ')' && parens === 0) return j
    if (c === "'") {
      const e = cmd.indexOf("'", j + 1)
      if (e === -1) break
      j = e + 1
      continue
    }
    if (c === '"') {
      j = dqEnd(cmd, j + 1)
      continue
    }
    const sub = substitutionAt(cmd, j)
    if (sub !== -1) {
      j = sub + 1
      continue
    }
    if (c === '(') parens++
    else if (c === ')') parens--
    else if (c === '#' && (j === 0 || /\s/.test(cmd[j - 1]!))) {
      const nl = cmd.indexOf('\n', j)
      j = nl === -1 ? cmd.length : nl
      continue
    } else if (cmd.startsWith('<<<', j)) {
      j += 3
      continue
    } else if (c === '<') {
      const doc = heredocAt(cmd, j)
      if (doc) {
        pending.push(doc)
        j = doc.end
        continue
      }
    } else if (c === '\n' && pending.length > 0) {
      j++
      for (const { delim, stripTabs } of pending.splice(0)) j = readBody(cmd, j, delim, stripTabs).end
      continue
    }
    j++
  }
  throw new Error('unterminated substitution')
}

/** The index just past the `"` that closes a double-quoted string whose text starts at `j`. */
function dqEnd(cmd: string, j: number): number {
  while (j < cmd.length) {
    const c = cmd[j]!
    if (c === '\\') j += 2
    else if (c === '"') return j + 1
    else {
      const sub = substitutionAt(cmd, j)
      j = sub === -1 ? j + 1 : sub + 1
    }
  }
  throw new Error('unterminated quote')
}

/** A heredoc redirection (`<<EOF`, `<<-'EOF'`) at `i`: its delimiter and where it ends. */
function heredocAt(cmd: string, i: number) {
  if (!cmd.startsWith('<<', i) || cmd.startsWith('<<<', i)) return undefined
  let j = i + 2
  let stripTabs = false
  if (cmd[j] === '-') {
    stripTabs = true
    j++
  }
  while (j < cmd.length && (cmd[j] === ' ' || cmd[j] === '\t')) j++
  // 'EOF', "END-MSG" or a bare word: quoting stops expansion of the body
  const m = /^(['"]?)([A-Za-z0-9_][A-Za-z0-9_.-]*)\1/.exec(cmd.slice(j))
  if (!m) return undefined
  return { delim: m[2]!, stripTabs, quoted: m[1] !== '', end: j + m[0].length }
}

/** Reads a heredoc body from `i` to its delimiter line: the body, and the index after that line. */
function readBody(cmd: string, i: number, delim: string, stripTabs: boolean) {
  const body: string[] = []
  while (i < cmd.length) {
    const nl = cmd.indexOf('\n', i)
    const line = nl === -1 ? cmd.slice(i) : cmd.slice(i, nl)
    i = nl === -1 ? cmd.length : nl + 1
    if ((stripTabs ? line.replace(/^\t+/, '') : line) === delim) break
    body.push(line)
  }
  return { body: body.join('\n'), end: i }
}

/**
 * Drops leading `VAR=value` prefixes, so `GIT_DIR=x git push` is still a
 * push. A value ends at the first unquoted blank, its quotes and
 * substitutions read whole.
 */
export function stripAssignments(seg: string): string {
  for (;;) {
    const name = /^[A-Za-z_][A-Za-z0-9_]*\+?=/.exec(seg)
    if (!name) return seg
    let i = name[0].length
    while (i < seg.length && !/\s/.test(seg[i]!)) {
      const c = seg[i]!
      const sub = substitutionAt(seg, i)
      if (sub !== -1) i = sub + 1
      else if (c === '\\') i += 2
      else if (c === "'") {
        const e = seg.indexOf("'", i + 1)
        i = e === -1 ? seg.length : e + 1
      } else if (c === '"') i = dqEnd(seg, i + 1)
      else i++
    }
    // an assignment alone is not a command
    if (i >= seg.length) return ''
    seg = seg.slice(i).trimStart()
  }
}

/**
 * Best-effort word split honouring quotes; unquoted values. A substitution
 * is kept verbatim, quotes and all, inside its word.
 */
export function tokenize(seg: string): string[] {
  return tokenizeMarked(seg).words
}

/**
 * tokenize, and for each word how many of its last characters were written
 * bare (unquoted, unescaped): only those can close a group.
 */
function tokenizeMarked(seg: string): { words: string[]; bare: number[] } {
  const words: string[] = []
  const bare: number[] = []
  let tail = 0
  let cur = ''
  let started = false
  const n = seg.length
  let i = 0
  let inSq = false
  let inDq = false
  while (i < n) {
    const c = seg[i]!
    if (inSq) {
      if (c === "'") inSq = false
      else {
        tail = 0
        cur += c
      }
      i++
      continue
    }
    if (c === '\\' && seg[i + 1] === '\n') {
      // a line continuation joins the lines: it is no character at all
      i += 2
      continue
    }
    if (c === '\\' && i + 1 < n) {
      tail = 0
      cur += seg[i + 1]!
      started = true
      i += 2
      continue
    }
    const sub = substitutionAt(seg, i)
    if (sub !== -1) {
      tail = 0
      cur += seg.slice(i, sub + 1)
      started = true
      i = sub + 1
      continue
    }
    if (inDq) {
      if (c === '"') inDq = false
      else {
        tail = 0
        cur += c
      }
      i++
      continue
    }
    if (c === "'" || c === '"') {
      if (c === "'") inSq = true
      else inDq = true
      started = true
      i++
      continue
    }
    if (c === ' ' || c === '\t' || c === '\n') {
      if (started || cur) {
        words.push(cur)
        bare.push(tail)
      }
      tail = 0
      cur = ''
      started = false
      i++
      continue
    }
    cur += c
    tail++
    started = true
    i++
  }
  if (started || cur) {
    words.push(cur)
    bare.push(tail)
  }
  return { words, bare }
}

/**
 * One top-level command segment, parsed once and shared by all rules.
 *
 * `path` is the (tool, subcommand, ...) prefix rules match on. git's global
 * options are skipped first, so `git -C /x commit` has path `git commit` and
 * gitopts `-C /x`, and a rule declared against `git commit` catches both.
 */
export class Invocation {
  readonly words: string[]
  readonly gitopts: string[] = []
  readonly path: string[] = []
  readonly argv: string[] = []
  /** Subshells the segment opens ahead of its command and closes after it. */
  readonly opens: number
  readonly closes: number
  /** `VAR=…` assignments or a wrapper (`env`, `timeout`, …) come before the command. */
  readonly prefixed: boolean
  /** Runs inside a `$(…)` substitution of another command. */
  nested = false

  constructor(
    readonly seg: string,
    readonly heredocs: string[],
    /** A heredoc body the shell expands holds `$` or a backtick. */
    readonly expands = false,
    /** The operator after the segment: `&&`, `|`, `;`, … or '' at the end. */
    readonly op = '',
  ) {
    const head = ungroupHead(seg.trimStart())
    const bare = stripAssignments(head.rest)
    const marked = tokenizeMarked(bare)
    const tail = ungroup(marked.words, marked.bare)
    const inner = unwrap(tail.words)
    this.words = inner.words
    this.prefixed = bare !== head.rest || inner.words.length !== tail.words.length || inner.pathed
    this.opens = head.opens
    this.closes = tail.closes
    const tool = this.words[0]
    if (tool === undefined) return
    let i = 1
    if (tool === 'git') {
      while (i < this.words.length) {
        const tok = this.words[i]!
        if (GIT_OPTS_WITH_VALUE.has(tok)) {
          this.gitopts.push(...this.words.slice(i, i + 2))
          i += 2
        } else if (tok.startsWith('-')) {
          this.gitopts.push(tok)
          i++
        } else break
      }
    }
    const subs: string[] = []
    for (let j = i; j < this.words.length && subs.length < 2; j++) {
      const tok = this.words[j]!
      if (tok.startsWith('-')) break
      subs.push(tok)
    }
    this.path = [tool, ...subs]
    this.argv = this.words.slice(i)
  }

  /**
   * The command's git options the hook may pass to its own git calls: only
   * where the repository is. Config (`-c diff.external=…`) could run code
   * before the user approves anything.
   */
  repoOpts(): string[] {
    const out: string[] = []
    for (let k = 0; k < this.gitopts.length; k++) {
      const o = this.gitopts[k]!
      const name = o.includes('=') ? o.slice(0, o.indexOf('=')) : o
      if (GIT_LOCATION_OPTS.has(o)) out.push(o, this.gitopts[++k] ?? '')
      else if (GIT_LOCATION_OPTS.has(name)) out.push(o)
      else if (GIT_OPTS_WITH_VALUE.has(o)) k++
    }
    return out
  }

  /** True when this invocation starts with `prefix`, e.g. `['git', 'push']`. */
  matches(prefix: readonly string[]): boolean {
    return prefix.every((word, k) => this.path[k] === word)
  }

  /** argv without its leading subcommand words: the flags and positionals. */
  opts(subcommandWords: number): string[] {
    return this.argv.slice(subcommandWords)
  }
}

/** Words that open a segment without being its command. */
const LEADING_KEYWORDS = new Set(['{', '!', 'if', 'elif', 'then', 'else', 'while', 'until', 'do'])

/**
 * Drops the subshell parens and keywords ahead of a segment's command;
 * `opens` counts the subshells it opens (a `{ …; }` group shares the shell).
 */
function ungroupHead(seg: string): { rest: string; opens: number } {
  let opens = 0
  for (;;) {
    const paren = /^\(+\s*/.exec(seg)
    const s = paren ? seg.slice(paren[0].length) : seg
    opens += paren ? paren[0].split('(').length - 1 : 0
    const word = /^(\S+)\s+/.exec(s)
    seg = word && LEADING_KEYWORDS.has(word[1]!) ? s.slice(word[0].length) : s
    if (seg === s) return { rest: s, opens }
  }
}

/**
 * Commands that run the command after their own options: for each, the
 * options that take a value, and how many operands come before the command.
 */
const WRAPPERS: Record<string, { valued: string[]; operands?: number }> = {
  env: { valued: ['-u', '--unset'] },
  timeout: { valued: ['-s', '--signal', '-k', '--kill-after'], operands: 1 },
  nice: { valued: ['-n', '--adjustment'] },
  nohup: { valued: [] },
  time: { valued: [] },
  command: { valued: [] },
}

/** A command's name without its directory, as in `/usr/bin/git`. */
function base(word: string): string {
  return word.slice(word.lastIndexOf('/') + 1)
}

/** Drops wrapper commands, as in `env X=1 timeout 60 git push`, ahead of the command they run. */
function unwrap(words: string[]): { words: string[]; pathed: boolean } {
  let i = 0
  for (;;) {
    const wrapper = base(words[i] ?? '')
    const spec = WRAPPERS[wrapper]
    if (spec === undefined) {
      const rest = words.slice(i)
      // `./git` matches the deny rules as git, but is not the git on PATH
      const pathed = rest.length > 0 && rest[0]!.includes('/')
      if (rest.length > 0) rest[0] = base(rest[0]!)
      return { words: rest, pathed }
    }
    i++
    let operands = spec.operands ?? 0
    while (i < words.length) {
      const w = words[i]!
      if (w === '--') {
        i++
        break
      }
      if (w.startsWith('-') && w.length > 1) i += spec.valued.includes(w) ? 2 : 1
      else if (wrapper === 'env' && /^[A-Za-z_][A-Za-z0-9_]*=/.test(w)) i++
      else if (operands > 0) {
        operands--
        i++
      } else break
    }
  }
}

/**
 * Drops the `)` and `}` that close a group from a segment's last words. A
 * word holding a substitution keeps its parens: a quoted `$(cat <<EOF … )`
 * message may hold any number of them.
 */
function ungroup(words: string[], bare: number[]): { words: string[]; closes: number } {
  // redirections after the group, as in `(…) 2>&1 >/dev/null`, stay last
  let start = -1
  for (let k = 0; k < words.length; ) {
    const w = words[k]!
    const redirect = /^(?:\d*|&)(?:>>?|<|>&|<&|&>>?)/.exec(w)
    if (redirect) {
      if (start === -1) start = k
      // the operator alone takes the next word as its target
      k += w === redirect[0] ? 2 : 1
    } else {
      start = -1
      k++
    }
  }
  const end = start === -1 ? words.length : start
  const out = words.slice(0, end)
  const after = words.slice(end)
  const left = bare.slice(0, end)
  let dropped = 0
  // a `}` or `)` that closes a group is written bare: `-m "Fix a)"` closes nothing
  while (out.length > 0 && (left[out.length - 1] ?? 0) > 0) {
    const k = out.length - 1
    const last = out[k]!
    if (last === '}') {
      out.pop()
      left.pop()
    } else if (closesGroup(last)) {
      dropped++
      out[k] = last.slice(0, -1)
      left[k] = left[k]! - 1
      if (!out[k]) {
        out.pop()
        left.pop()
      }
    } else break
  }
  return { words: [...out, ...after], closes: dropped }
}

/**
 * Whether a word ends with a `)` that closes a group: one outside every
 * substitution in it, with more closes than opens outside them.
 */
function closesGroup(word: string): boolean {
  if (!word.endsWith(')')) return false
  let opens = 0
  let closes = 0
  let i = 0
  while (i < word.length) {
    let end = -1
    try {
      end = substitutionAt(word, i)
    } catch {
      return false
    }
    if (end !== -1) {
      if (end === word.length - 1) return false
      i = end + 1
      continue
    }
    if (word[i] === '(') opens++
    else if (word[i] === ')') closes++
    i++
  }
  return closes > opens
}

/** Parses a full command into Invocations; throws ParseError. */
export function parse(cmd: string): Invocation[] {
  try {
    return expand(splitTopLevel(cmd).map(s => new Invocation(s.text, s.heredocs, s.expands, s.op)), 0)
  } catch (err) {
    throw new ParseError(err instanceof Error ? err.message : String(err))
  }
}

/** Adds the commands each `$(…)` substitution runs after the invocation that holds it, so the rules see them too. */
function expand(invocations: Invocation[], level: number): Invocation[] {
  if (level > 3) throw new Error('substitutions nested too deep')
  return invocations.flatMap(inv => {
    const found = substitutions(inv.seg).flatMap(text =>
      splitTopLevel(text).map(s => new Invocation(s.text, s.heredocs, s.expands, s.op)),
    )
    const subs = expand(found, level + 1)
    for (const n of subs) n.nested = true
    return [inv, ...subs]
  })
}

/**
 * The commands of each `$(…)` substitution in a segment. A
 * `$(cat <<'EOF' … EOF)` message runs only `cat`, as does one with an
 * unquoted delimiter and nothing to expand.
 */
function substitutions(seg: string): string[] {
  const out: string[] = []
  let inSq = false
  let inDq = false
  for (let i = 0; i < seg.length; i++) {
    const c = seg[i]!
    if (inSq) inSq = c !== "'"
    else if (c === '\\') i++
    else if (c === '"') inDq = !inDq
    else if (c === "'" && !inDq) inSq = true
    else if (seg.startsWith('$(', i)) {
      const end = substitutionAt(seg, i)
      const body = seg.slice(i + 2, end)
      // a message read by cat: nothing else runs unless the shell expands it
      // or a command follows the delimiter line
      const msg = /^\s*cat\s+<<-?\s*(['"]?)([A-Za-z0-9_][A-Za-z0-9_.-]*)\1\n/.exec(body)
      const lines = msg ? body.slice(msg[0].length).split('\n') : []
      const close = lines.findIndex(line => line.replace(/^\t+/, '') === msg?.[2])
      const plain =
        msg !== null &&
        close !== -1 &&
        lines.slice(close + 1).join('').trim() === '' &&
        (msg[1] !== '' || !/[$`]/.test(lines.slice(0, close).join('\n')))
      if (!plain) out.push(body)
      i = end
    }
  }
  return out
}
