// A stand-in for a git repository and the session's memory, so the rules run
// with no process or file system under the test kit.

import { checkCommand } from '../hooks/bash'
import type { Config, Context, GitResult, LoopState, Rule, Store, Verdict } from '../hooks/policy'

export type Repo = {
  /** commit.gpgsign: unset when undefined. */
  gpgsign?: 'true' | 'false'
  /** HEAD is on a remote branch, so nothing is outgoing. */
  published?: boolean
  head: string
  /** `git diff --cached` */
  staged?: string
  /** `git diff HEAD` */
  worktree?: string
  /** Files by absolute path. */
  files?: Record<string, string>
  /** A filter driver configured, as `filter.lfs.clean`. */
  filters?: boolean
  aliases?: Record<string, string>
  /** Records every git call the rules make, when given. */
  calls?: string[][]
  /** Local branches with an unsigned commit not on any remote. */
  unsignedBranches?: string[]
}

export const REPO_DIR = '/work/repo'
export const HOME_DIR = '/home/me'

export function repo(init: Partial<Repo> = {}): Repo {
  return { gpgsign: 'true', published: false, head: 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678', ...init }
}

const ok = (stdout = ''): GitResult => ({ exitCode: 0, stdout })

/** Answers the git calls the rules make, as git would for `r`, run in `cwd`. */
export function git(r: Repo, args: readonly string[], cwd = REPO_DIR): GitResult {
  r.calls?.push([...args])
  // outside the work tree: not a repository
  if (cwd !== REPO_DIR && !cwd.startsWith(`${REPO_DIR}/`)) return { exitCode: 128, stdout: '' }
  let i = 0
  while (i < args.length && args[i]!.startsWith('-')) {
    // a gitopt that names a path the shell never expanded: git cannot start
    if (args[i] === '-C' && args[i + 1]?.includes('$')) return { exitCode: 128, stdout: '' }
    i += args[i] === '-C' || args[i] === '-c' ? 2 : 1
  }
  const [verb, ...rest] = args.slice(i)
  switch (verb) {
    case 'rev-parse':
      return ok(`${r.head}\n`)
    case 'rev-list':
      // HEAD's commits outside the remote-tracking refs
      return ok(r.published ? '' : `${r.head}\n`)
    case 'for-each-ref':
      return ok(r.published ? 'refs/remotes/origin/main\n' : '')
    case 'log': {
      const revs = rest.slice(0, rest.indexOf('--not')).filter(a => !a.startsWith('--') || a === '--branches')
      // like git: a revision it cannot resolve is fatal
      const known = ['HEAD', 'main', '--branches', ...(r.unsignedBranches ?? [])]
      if (revs.some(rev => !known.includes(rev))) return { exitCode: 128, stdout: '' }
      const unsigned = revs.some(rev =>
        rev === 'HEAD' || rev === 'main' ? !r.published : rev === '--branches' ? !r.published || !!r.unsignedBranches?.length : !!r.unsignedBranches?.includes(rev),
      )
      // what `git log --pretty=raw` prints: a signed commit carries a gpgsig header
      const commit = (signed: boolean) =>
        `commit ${r.head}\ntree ${r.head}\nauthor A <a@x> 0 +0000\n` +
        (signed ? 'gpgsig -----BEGIN SSH SIGNATURE-----\n U1NIU0lH\n -----END SSH SIGNATURE-----\n' : '') +
        '\n    Add it\n'
      // a signed outgoing commit first, so the scan must read past it
      return ok(commit(true) + (unsigned ? commit(false) : ''))
    }
    case 'config':
      // no filter drivers configured
      if (rest[0] === '--get' && rest[1]?.startsWith('alias.')) {
        const value = r.aliases?.[rest[1].slice('alias.'.length)]
        return value === undefined ? { exitCode: 1, stdout: '' } : ok(`${value}\n`)
      }
      if (rest[0] === '--get-regexp') return r.filters ? ok('filter.x.clean touch RAN\n') : { exitCode: 1, stdout: '' }
      return r.gpgsign === undefined ? { exitCode: 1, stdout: '' } : ok(`${r.gpgsign}\n`)
    case 'diff':
      return ok((rest.includes('HEAD') ? r.worktree : r.staged) ?? '')
    default:
      return { exitCode: 1, stdout: '' }
  }
}

export class MemoryStore implements Store {
  acks = new Set<string>()
  loops = new Map<string, LoopState>()
  constructor(private readonly writable = true) {}
  async hasAck(key: string) {
    return this.acks.has(key)
  }
  async addAck(key: string) {
    if (!this.writable) throw new Error('state is read-only')
    this.acks.add(key)
  }
  async getLoop(key: string) {
    return this.loops.get(key)
  }
  async setLoop(key: string, value: LoopState | undefined) {
    if (value) this.loops.set(key, value)
    else this.loops.delete(key)
  }
}

export type Session = { store: Store; config: Config }

export function session(init: { store?: Store; signoff?: string[] } = {}): Session {
  return { store: init.store ?? new MemoryStore(), config: { signoffCwdSubstrings: init.signoff ?? [] } }
}

/** Runs the policy on `command` as a call in `r`, from `agentId` if given. */
export function run(
  command: string,
  r: Repo = repo(),
  s: Session = session(),
  agentId?: string,
  rules?: readonly Rule[],
): Promise<Verdict> {
  const ctx: Context = {
    command,
    cwd: REPO_DIR,
    ...(agentId ? { agentId } : {}),
    config: s.config,
    store: s.store,
    async git(args) {
      return git(r, args, this.cwd)
    },
    home: async () => HOME_DIR,
    async readFile(path) {
      if (path === '~' || path.startsWith('~/')) path = HOME_DIR + path.slice(1)
      const abs = path.startsWith('/') ? path : `${this.cwd}/${path}`
      const text = r.files?.[abs]
      if (text === undefined) throw new Error(`no such file: ${abs}`)
      return text
    },
  }
  return checkCommand(command, ctx, rules)
}
