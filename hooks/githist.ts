// Git history-safety rules: no unacknowledged rewrite of published history,
// no unsigned commits. CRITICAL: a bug in them denies rather than letting a
// force push through.
//
// A commit counts as unsigned only when it has no signature header at all
// (`gpgsig`, read from `--pretty=raw`): one whose signature cannot be verified
// locally is still signed, and nothing is verified, so no gpg or ssh call can
// eat the hook's time.
//
// A published-history rewrite is denied once rather than answered with `ask`:
// headless runs turn `ask` into a denial, which leaves an agent that must
// rebase its own pushed branch no way forward. The trade-off is that in an
// interactive session the agent's retry replaces the user's approval.

import { digest, type Context, type Finding, type Rule } from './policy'
import type { Invocation } from './shell'

const MAX_SCANNED_COMMITS = 100

const REWRITE_POLICY =
  'Rewrite published history only when the user asked for it or the task ' +
  'cannot be done without it, and state the reason; otherwise make a ' +
  'follow-up commit.'

const deny = (rule: string, msg: string): Finding => ({
  decision: 'deny',
  rule,
  msg,
  tier: 'critical',
})

/**
 * Denies the first attempt; an identical retry passes. Keyed on the agent (so
 * each subagent sees the reason itself), the command and HEAD (so a rewrite
 * after new commits is denied again). When the acknowledgement cannot be kept
 * the finding is `ask`: a deny would then repeat forever.
 */
async function denyOnce(ctx: Context, inv: Invocation, name: string, msg: string): Promise<Finding | undefined> {
  const head = (await ctx.git([...inv.repoOpts(), 'rev-parse', 'HEAD'])).stdout.trim()
  const key = `rewrite:${ctx.agentId ?? 'main'}:${digest([name, ctx.command, head].join('\0'))}`
  if (await ctx.store.hasAck(key)) return undefined
  try {
    await ctx.store.addAck(key)
  } catch {
    return { decision: 'ask', rule: name, msg, tier: 'critical' }
  }
  return deny(name, `${msg} If that holds, re-run the identical command to proceed.`)
}

async function headPublished(ctx: Context, inv: Invocation, verb: string): Promise<Finding | undefined> {
  // HEAD is published when no commit of it is outside the remote-tracking
  // refs: one walk, however many remote branches there are
  const r = await ctx.git([...inv.repoOpts(), 'rev-list', '-n1', 'HEAD', '--not', '--remotes', '--'])
  if (r.exitCode !== 0 || r.stdout.trim()) return undefined
  // with no remote refs at all the walk is empty too: nothing is published
  const remotes = await ctx.git([...inv.repoOpts(), 'for-each-ref', '--count=1', '--format=%(refname)', 'refs/remotes'])
  if (remotes.exitCode !== 0 || !remotes.stdout.trim()) return undefined
  return denyOnce(
    ctx,
    inv,
    'git-published-rewrite',
    `HEAD is already on a remote branch; ${verb} would rewrite published history. ${REWRITE_POLICY}`,
  )
}

/** `--force`, or `f` in a bundle of short flags (`-f`, `-uf`). */
function isForceFlag(t: string): boolean {
  return t === '--force' || /^-[A-Za-z]*f[A-Za-z]*$/.test(t)
}

// git's own commands: git ignores an alias with one of these names
const GIT_BUILTINS = new Set(
  (
    'add am annotate apply archive bisect blame branch bundle cat-file check-attr check-ignore check-ref-format ' +
    'checkout cherry cherry-pick clean clone commit commit-tree config count-objects credential describe diff ' +
    'diff-files diff-index diff-tree difftool fetch filter-branch for-each-ref format-patch fsck gc grep ' +
    'hash-object help init interpret-trailers log ls-files ls-remote ls-tree maintenance merge merge-base ' +
    'merge-tree mergetool mktag mktree mv name-rev notes pull push range-diff read-tree rebase reflog remote ' +
    'repack replace rerere reset restore rev-list rev-parse revert rm shortlog show show-branch show-ref ' +
    'sparse-checkout stash status stripspace submodule switch symbolic-ref tag update-index update-ref var ' +
    'verify-commit verify-pack verify-tag version whatchanged worktree write-tree'
  ).split(' '),
)

/** Refuses a git alias in the user's config whose expansion pushes, commits or rebases. */
export const storedAlias: Rule = {
  name: 'git-stored-alias',
  tier: 'critical',
  prefixes: [['git']],
  selects: inv => inv.path[1] !== undefined && !GIT_BUILTINS.has(inv.path[1]),
  async check(invocations, ctx) {
    for (const inv of invocations) {
      const r = await ctx.git([...inv.repoOpts(), 'config', '--get', `alias.${inv.path[1]}`])
      const expansion = r.stdout.trim()
      if (r.exitCode === 0 && /\b(?:push|commit|rebase)\b/.test(expansion)) {
        return [
          deny(
            'git-stored-alias',
            `\`git ${inv.path[1]}\` is an alias for \`${expansion}\`, which the history-safety rules cannot check. Run the git command it stands for directly.`,
          ),
        ]
      }
    }
    return []
  },
}

/** The hard denials are string inspection alone, so they hold without a repo. */
export const forcePush: Rule = {
  name: 'git-force-push',
  tier: 'critical',
  prefixes: [['git', 'push']],
  readsNothing: true,
  async check(invocations, ctx) {
    const findings: Finding[] = []
    for (const inv of invocations) {
      const rest = inv.opts(1)
      if (rest.includes('--mirror')) {
        findings.push(
          deny(
            'git-force-push',
            'git push --mirror is not allowed: it force-updates and deletes remote ' +
              'refs, discarding what others pushed. Push the branches you mean by name.',
          ),
        )
      }
      if (rest.some(isForceFlag)) {
        findings.push(
          deny(
            'git-force-push',
            'git push --force is not allowed: it can discard commits pushed by ' +
              'others. If rewriting published history is genuinely required, use ' +
              '--force-with-lease --force-if-includes and state the reason.',
          ),
        )
      }
      if (pushOperands(inv).specs.some(t => t.startsWith('+'))) {
        findings.push(
          deny(
            'git-force-push',
            "A '+refspec' is a force push and is not allowed. If rewriting " +
              'published history is genuinely required, use --force-with-lease ' +
              '--force-if-includes and state the reason.',
          ),
        )
      }
      if (rest.some(t => t === '--force-with-lease' || t.startsWith('--force-with-lease='))) {
        const hint = rest.includes('--force-if-includes')
          ? ''
          : ' Add --force-if-includes so a stale remote-tracking ref cannot be clobbered.'
        const f = await denyOnce(
          ctx,
          inv,
          'git-force-push-lease',
          'This is a force push (--force-with-lease), which rewrites published ' +
            `history.${hint} ${REWRITE_POLICY}`,
        )
        if (f) findings.push(f)
      }
    }
    return findings
  },
}

/** The first commit in `git log --pretty=raw` output with no signature header. */
function unsignedCommit(raw: string): string | undefined {
  let sha: string | undefined
  let signed = false
  let inHeaders = false
  for (const line of raw.split('\n')) {
    const start = /^commit ([0-9a-f]{40,64})\b/.exec(line)
    if (start) {
      if (sha !== undefined && !signed) return sha
      sha = start[1]
      signed = false
      inHeaders = true
    } else if (inHeaders && line === '') inHeaders = false
    else if (inHeaders && /^gpgsig(?:-sha256)? /.test(line)) signed = true
  }
  return sha !== undefined && !signed ? sha : undefined
}

/** Refuses to push commits with no signature at all. */
export const unsignedPush: Rule = {
  name: 'git-unsigned-push',
  tier: 'critical',
  prefixes: [['git', 'push']],
  async check(invocations, ctx) {
    for (const inv of invocations) {
      // `--` ends the revisions, so a branch named like a path is still a branch
      const log = (revs: string[]) =>
        ctx.git([
          ...inv.repoOpts(),
          'log',
          `--max-count=${MAX_SCANNED_COMMITS}`,
          '--pretty=raw',
          // raw output runs to a few KB a commit; the 4 MiB read cap is far off,
      // and a cut answer fails closed in ctx.git
      // the user's config must not color the headers or verify signatures
          '--no-color',
          '--no-show-signature',
          ...revs,
          '--not',
          '--remotes',
          '--',
        ])
      const revs = pushedRevs(inv)
      if (revs.length === 0) continue
      let r = await log(revs)
      // a refspec git log cannot read: check what HEAD would send rather than nothing
      if (r.exitCode !== 0 && !(revs.length === 1 && revs[0] === 'HEAD')) r = await log(['HEAD'])
      // unborn HEAD, not a repo, no remotes configured, a ref that does not
      // exist (and so cannot be pushed either)
      if (r.exitCode !== 0) continue
      const sha = unsignedCommit(r.stdout)
      if (sha !== undefined) {
        return [
          deny(
            'git-unsigned-push',
            `Refusing to push: commit ${sha.slice(0, 12)} is unsigned and would ` +
              'break CI. Re-create it signed (git config commit.gpgsign true, or ' +
              'commit -S) before pushing.',
          ),
        ]
      }
    }
    return []
  },
}

const PUSH_VALUED = new Set(['--repo', '-o', '--push-option', '--receive-pack', '--exec'])

/**
 * What a push sends, as `git log` revisions: the sources of its refspecs,
 * every branch for `--all`/`--mirror`, the tags for `--tags`, else HEAD
 * (also for a refspec computed at run time).
 */
function pushedRevs(inv: Invocation): string[] {
  const args = inv.opts(1)
  // a delete sends no commits
  if (args.some(a => a === '--delete' || a === '-d')) return []
  const { specs: operands, revs } = pushOperands(inv)
  // `tag v1` pushes refs/tags/v1
  const specs = operands.flatMap((spec, k) =>
    spec === 'tag' ? [] : operands[k - 1] === 'tag' ? [`refs/tags/${spec}`] : [spec],
  )
  // only deletions (`:branch`): nothing is sent
  if (specs.length > 0 && specs.every(spec => /^\+?:./.test(spec))) return []
  for (const spec of specs) {
    // computed, as in "$(git branch --show-current)": most likely the
    // current branch, which HEAD covers
    if (/[$`]/.test(spec)) continue
    const src = spec.replace(/^\+/, '').split(':')[0]!
    // a glob, or a bare `:` (matching branches), pushes branches
    if (/[*?[]/.test(src) || /^\+?:$/.test(spec)) revs.push('--branches')
    // never hand git log an option the command made up (`+--output=…`)
    else if (src && !src.startsWith('-')) revs.push(src)
  }
  // with no refspec and no --tags or --branches, what HEAD's branch would send
  return revs.length > 0 ? revs : ['HEAD']
}

/**
 * A push's refspecs, as git reads its operands (the remote first, unless
 * `--repo` names it), and the revisions its options push.
 */
function pushOperands(inv: Invocation): { specs: string[]; revs: string[] } {
  const args = inv.opts(1)
  const positional: string[] = []
  const revs: string[] = []
  // `--repo` names the remote, so every operand is a refspec
  const repoFlag = args.some(a => a === '--repo' || a.startsWith('--repo='))
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!
    if (a === '--') {
      positional.push(...args.slice(i + 1))
      break
    }
    if (/^\d*(?:[<>]|&>)/.test(a)) {
      // a redirection, with its target when that is the next word
      if (/^\d*(?:[<>]{1,2}|&>{1,2}|[<>]&)$/.test(a)) i++
    } else if (!a.startsWith('-')) positional.push(a)
    else if (a === '--all' || a === '--mirror' || a === '--branches') revs.push('--branches')
    // --follow-tags adds only annotated tags reachable from what is pushed
    else if (a === '--tags') revs.push('--tags')
    else if (PUSH_VALUED.has(a)) i++
  }
  return { specs: repoFlag ? positional : positional.slice(1), revs }
}

export const commitSigning: Rule = {
  name: 'git-commit-signing',
  tier: 'critical',
  prefixes: [['git', 'commit']],
  async check(invocations, ctx) {
    const findings: Finding[] = []
    for (const inv of invocations) {
      const rest = inv.opts(1)
      if (rest.includes('--no-gpg-sign')) {
        findings.push(
          deny(
            'git-commit-signing',
            'Unsigned commits are not allowed (--no-gpg-sign). Commit without ' +
              'that flag so the commit is signed.',
          ),
        )
        continue
      }
      const signedFlag = rest.some(
        t =>
          t === '--gpg-sign' ||
          t.startsWith('--gpg-sign=') ||
          (t.startsWith('-S') && !t.startsWith('-S-')),
      )
      if (signedFlag) continue
      // only the command's own say on signing, never config that could run code
      const signing = inv.gitopts.flatMap((o, k) =>
        o === '-c' && /^commit\.gpgsign=/i.test(inv.gitopts[k + 1] ?? '') ? ['-c', inv.gitopts[k + 1]!] : [],
      )
      const r = await ctx.git([...inv.repoOpts(), ...signing, 'config', '--get', 'commit.gpgsign'])
      if (r.exitCode === 0 && r.stdout.trim().toLowerCase() === 'false') {
        findings.push(
          deny(
            'git-commit-signing',
            'commit.gpgsign is disabled in this repo, so this commit would be ' +
              'unsigned. Enable signing or pass -S explicitly.',
          ),
        )
      } else if (r.exitCode === 1) {
        // `config --get` exits 1 only for an unset key. Any other status means
        // git never answered, as for a gitopt the parser cannot resolve such
        // as `-C "$REPO"`; denying then would block a correctly signed commit.
        findings.push(
          deny(
            'git-commit-signing',
            'commit.gpgsign is not configured, so this commit would be unsigned. ' +
              'Enable signing (git config commit.gpgsign true) or pass -S explicitly.',
          ),
        )
      }
    }
    return findings
  },
}

export const publishedRewrite: Rule = {
  name: 'git-published-rewrite',
  tier: 'critical',
  prefixes: [
    ['git', 'commit'],
    ['git', 'rebase'],
  ],
  async check(invocations, ctx) {
    for (const inv of invocations) {
      let verb: string
      if (inv.matches(['git', 'commit'])) {
        if (!inv.opts(1).includes('--amend')) continue
        verb = '--amend'
      } else verb = 'rebase'
      const f = await headPublished(ctx, inv, verb)
      if (f) return [f]
    }
    return []
  },
}
