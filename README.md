# good-citizen

Opinionated rules that make Claude a considerate collaborator: its commits, PRs
and issues are checked before they reach GitHub, and shared history stays
intact.

Rules in `CLAUDE.md` are advice: they get skipped, or compacted away in long
sessions. This plugin checks the drafted artifact instead. Before a
`git commit`, `git push`, `gh pr …` or `gh issue …` runs, it reads the command,
the message and the repository, and refuses with the exact fix when a rule is
broken. The rules themselves reach Claude as primers in the system prompt, so
the first draft is usually right.

It is a Claude Code mod: a TypeScript hooks module (`hooks/register.ts`), with
no runtime dependencies.

## Installation

```
/plugin marketplace add stefanobaghino/claude-plugins
/plugin install good-citizen@stefanobaghino
```

or, against a working copy:

```sh
claude --plugin-dir /path/to/good-citizen
```

Tested on Claude Code 2.1.349.

If you ran an earlier version or loose hooks wired into `~/.claude/settings.json`
(`hygiene-dispatch.py`, `git-history-guard.py`, `bash-policy.py`,
`session-primer.py`), remove those entries in the same change: both would check
every command and report every finding twice.

To verify, ask Claude to commit with a message ending in a period: the commit
should be refused with the fix.

## What it does

### Primers

Every `hygiene/primer-*.md` (about 3k characters on commit, PR, issue and
comment style) is added as the last section of the system prompt, so it holds
through compaction and never falls behind in the context. Subagents get the
same text when they start. `--bare` sessions get nothing.

### Claude Code's own attribution

The plugin blanks the `Co-Authored-By` trailer and PR line Claude Code would
add, so there is no `"attribution"` setting to remember. Attribution the model
writes itself is caught by the hygiene rules below.

### The Bash policy

One hook on `Bash` does its own quote- and heredoc-aware parsing, then matches
watched commands only at the start of a top-level command segment: the same
text inside a string, a heredoc or `$(…)` never matches. Rules match on a
command path with git's global options skipped, so `git -C /elsewhere commit`
is checked too. Anything unwatched gets no answer at all: normal permission
flow, never a blanket `allow`.

Each finding comes with its fix, and one denial lists every rule that fired.
Decisions fold `deny` > `ask` > `allow`, and a deny or ask from your own
settings hooks always stands.

| Tier | Rules | On a rule's own error |
|---|---|---|
| critical | git history safety, commit signing | **deny** (fail closed) |
| advisory | artifact hygiene, comments, worktree naming | skipped (fail open) |

If the command cannot be parsed at all, it is denied only when it looks like a
`git push`, `commit` or `rebase`.

#### Git history safety (critical)

| Command | Decision | Why |
|---|---|---|
| `git push --force` / `-f` / `+refspec` / `--mirror` | **deny** | can discard commits pushed by others |
| `git push --force-with-lease` | **deny once** | still rewrites published history; hints `--force-if-includes` when missing |
| `git push` with an unsigned outgoing commit | **deny** | would break CI |
| `git <alias>` where a configured alias expands to a push, commit or rebase | **deny** | the rules cannot see what it runs |
| `git commit --no-gpg-sign` | **deny** | unsigned by request |
| `git commit` with signing not configured or disabled | **deny** | would be unsigned |
| `git commit --amend` / `git rebase` when HEAD is on a remote | **deny once** | rewrites published history; the default is a follow-up commit |

The rules also find the command in a group or subshell, after `if`/`while`,
across line continuations, called by its path (`/usr/bin/git`), behind `env`,
`nice`, `timeout`, `nohup`, `time` or `command`, and inside a `$(…)`
substitution. A command they cannot parse is refused when it mentions a git
push, commit or rebase. The hook's own git calls take only the command's
location options (`-C`, `--git-dir`, `--work-tree`), never its config.

The hook is a guardrail against honest mistakes, not a sandbox: a command
written to hide what it runs (`bash -c`, `eval`, a script piped to a shell, an
alias set inline or written to git config) is not followed.

**Deny once** means the first attempt is refused with the reason and an
identical retry passes. `ask` would be the natural answer, but headless runs
turn it into a denial, leaving an agent that must rebase its own pushed branch
no way forward. The acknowledgement is kept in the session and keyed on the
subagent, the command text and HEAD, so each subagent sees the reason and a
rewrite after new commits is refused again. If it cannot be stored the answer
falls back to `ask`. The trade-off: in an interactive session the agent's retry
replaces your approval. `primer-shared.md` carries the matching guidance:
rewrite only when asked or when the task needs it, and say why.

Signature checking is one `git log --pretty=raw` over at most 100 outgoing
commits of what each push sends: its refspecs' sources, every branch for
`--all`, else HEAD (also for a refspec computed at run time). A commit counts as
unsigned only when it has no signature at all; nothing is verified, so a
signature without a local key still counts and no gpg or ssh call slows the
hook. git runs in the calling agent's working directory (a subagent's own
worktree included, and wherever an earlier `cd` left it), follows the command's
own `cd` to literal or `~` paths as far as it lasts (a subshell's move ends
with it; a move counts only when `&&` or `|| exit` makes what follows depend on
it), and honours its `-C`. A command that moves in a way the hook can't follow
(a computed path, `cd -`, `cd x; git push`, `pushd`/`popd`) is refused if a rule
needs its repository. All git inspection for
one command shares a 20-second budget.

#### Artifact hygiene (advisory)

| Tier | Meaning | Examples |
|---|---|---|
| **A**: always deny | Mechanically decidable | PR title > 70 chars; commit subject > 70 chars or trailing period; `Co-Authored-By`/`Signed-off-by`/`Acked-by`/`Reviewed-by` trailers; `-s`/`--signoff`; AI-attribution lines; multi-issue or negated closing keywords; missing blank line after `</summary>`; inline `-m`/`--body` with shell-hazard chars or > 200 chars; local-only paths (`/tmp`, `/Users`, …) |
| **B**: high-confidence heuristics | Deny, tuned for near-zero false positives | hard-wrapped paragraphs landing a Markdown token at column 0; PR bodies enumerating branch commits; "Follow-ups" sections with no linked issues; test-plan sections that only restate CI commands |
| **C**: intent-dependent | Deny once, identical retry passes | bare `@mentions`; bare `#N` with no referencing intent nearby; ambiguous hex tokens that auto-link as commit SHAs |

Code blocks and inline code spans are excluded from prose checks. The message is
read from `-m`/`--body`/`--title`, from `--file`/`--body-file` (relative to the
working directory, `~` expanded), from `-F -` heredocs and from the `--message
"$(cat <<'EOF' … EOF)"` pattern. A clean commit or PR is allowed without a
permission prompt only when the command does nothing else: another segment, a
substitution, a heredoc the shell expands, a redirection, a `git -c` option, a
repository named with `-C`, `--git-dir` or `--work-tree`, a command run by path
(`./git`), an assignment or wrapper ahead of the command, or a body file outside
the temporary directories (where drafts are written: `/tmp`, `/private/tmp`,
`/var/folders`) leaves the decision to your permission settings.

**Loop guard.** After two denials for the same command family whose findings
don't shrink, the third attempt answers `ask`: you see the findings and decide.
The reason says a declined command did not run, because a subagent has been
seen reporting a blocked command as done. With no one to ask (`claude -p`,
subagents there) the harness turns `ask` into a denial and the count starts
over.

**Known limitation.** A watched command inside command substitution, such as
`URL=$(gh issue create …)`, is not checked. Run it at the top level to have it
checked.

#### Comments (advisory, never blocks)

On `git commit`, the staged diff (`git diff --cached -U0`, or `git diff HEAD`
under `-a`) is scanned for runs of added comment lines. If there are any, a
one-line reminder naming the files reaches Claude with the command's result,
pointing at the comment guide in its primers. It never judges a comment and
never blocks. Machine-written trees (`generated`, `node_modules`, `build`,
`vendor`, `dist`, `target`, `out`) and files with no known comment syntax are
skipped.

#### Worktree naming (advisory)

| Command | Decision | Why |
|---|---|---|
| `git worktree add` whose path or `-b` name holds `+` | **deny** | `+` interferes with Gradle |

An operand holding `$` or a backtick is passed unjudged: what it expands to is
unknown until the shell runs it. Branch-name conventions are per repository, so
they belong in that repository's `CLAUDE.local.md`.

## Configuration

For repos whose contribution guide requires `Signed-off-by` (DCO projects), set
the plugin's **Sign-off directories** option (`signoff_cwd_substrings`) to
path fragments such as `/src/linux`. Under a working directory
containing one, the sign-off trailer and `-s` are allowed.

## Development

```
.claude-plugin/plugin.json   manifest, options
hooks/hooks.json             names the module
hooks/register.ts            the hooks: Bash policy, primers, attribution
hooks/shell.ts               command splitting and tokenizing
hooks/policy.ts              rule tiers, decision fold, rendering
hooks/bash.ts                the rule list and the unparseable-command fallback
hooks/githist.ts             git history safety (critical)
hooks/hygiene.ts             commit, PR and issue hygiene (advisory)
hooks/comments.ts            comment reminder (advisory, never blocks)
hooks/naming.ts              worktree naming (advisory)
hygiene/primer-*.md          the primers
types/index.d.ts             the session state's contract
tests/                       unit tests and the live check
```

Adding a rule means one `Rule` (`name`, `tier`, `prefixes`, `check`) in the list
in `hooks/bash.ts`. A rule that matches but finds nothing returns no finding,
not an `allow`: matching a command must never approve it, or folding in the
history rules would auto-approve every `git push`.

```sh
claude plugin validate .
claude plugin test .
```

The tests run with no process, file system or network: a fake repository
answers the rules' git calls. `tests/policy.test.ts` covers the rules and
`tests/mod.test.ts` the hooks as a session raises them.

After a Claude Code upgrade, `tests/verify-live.sh` drives one short headless
Haiku session with only this plugin loaded and checks its transcript: no
denial on the negative controls, a denial on a bad commit subject, the comment
reminder on a commit that adds comments, and the primers in the system prompt.

```sh
./tests/verify-live.sh
```
