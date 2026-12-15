"""Worktree naming (ADVISORY): `+` anywhere in a worktree path or in the
branch `git worktree add -b` creates interferes with Gradle.

The rule cannot be settled from the command string alone. `git worktree
add "$WT"` reaches the hook as the literal four characters `$WT`, and no
shell expands that without also running whatever command substitutions
the string holds — `bash -n` and `zsh -n` expand nothing, a DEBUG trap
reports the command still unexpanded, and `set -x` prints the expanded
form only after executing the substitution. So the rule judges what is
literally spelled out and stays silent on the rest, the way the signing
rule does for a `-C` it cannot resolve.

A name behind an expansion is therefore an accepted false negative, the
same trade the matcher already makes for a watched command wrapped in
`$(...)`.
"""

from .policy import ADVISORY, Finding, rule

WORKTREE_VALUE_FLAGS = ("-b", "-B", "--reason")


def _unresolved(tok):
    """True when the shell would rewrite this token before git sees it.
    Such a token is never judged: see the module docstring."""
    return "$" in tok or "`" in tok


def _flag_value(toks, flags):
    """The value of the first of `flags` present, as `--flag=value` or
    `--flag value`, or None when the flag is absent or has no value."""
    for i, tok in enumerate(toks):
        for f in flags:
            if tok == f:
                return toks[i + 1] if i + 1 < len(toks) else None
            if f.startswith("--") and tok.startswith(f + "="):
                return tok[len(f) + 1:]
    return None


def _positionals(toks, value_flags):
    out = []
    skip = False
    for tok in toks:
        if skip:
            skip = False
            continue
        if tok.startswith("-"):
            skip = tok in value_flags
            continue
        out.append(tok)
    return out


def worktree_names(inv):
    """Every name `git worktree add` would create: the path, and the
    branch when `-b`/`-B` names one."""
    toks = inv.opts(2)
    names = _positionals(toks, WORKTREE_VALUE_FLAGS)[:1]
    branch = _flag_value(toks, ("-b", "-B"))
    return names + ([branch] if branch else [])


@rule("worktree-name", ADVISORY, [("git", "worktree", "add")])
def check_worktree_name(invocations, _ctx):
    findings = []
    for inv in invocations:
        for name in worktree_names(inv):
            if _unresolved(name) or "+" not in name:
                continue
            findings.append(Finding(
                "deny", "worktree-name",
                msg=(f"`{name}` carries a `+`, which interferes with Gradle. "
                     "Choose a worktree path and branch without one."),
            ))
            break
    return findings
