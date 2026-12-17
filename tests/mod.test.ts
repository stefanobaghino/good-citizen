// The hooks as a session raises them: what reaches the model and the
// permission decision.

import { expect, mock, test } from 'claude-code/testing'
import type { On, ToolCheckResult } from 'claude-code'

import { REPO_DIR, git, repo, type Repo } from './fake'

/** Stands for the host: the repository, the files and the tool itself. */
function host(on: On, r: Repo, files: Record<string, string> = {}) {
  const verdicts: ToolCheckResult[] = []
  let ran = 0
  mock.clock(on)
  on('session.cwd', () => ({ value: REPO_DIR }))
  on('process.run', (_, e) => {
    const [cmd, ...args] = e.argv
    const out = cmd === 'git' ? git(r, args) : { exitCode: 0, stdout: '/home/someone\n' }
    return { value: { ...out, stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }
  })
  on('fs.read', (_, e) => (e.path in files ? { value: files[e.path]! } : { deny: `no such file: ${e.path}` }))
  on('tool.check', async ($, e, next) => {
    const verdict = await next(e)
    verdicts.push(verdict)
    return verdict
  })
  on('tool.call', () => {
    ran++
    return { result: { stdout: '', stderr: '', interrupted: false } }
  })
  return { verdicts, ran: () => ran }
}

test('a denial refuses the call before it runs', async ($, on) => {
  const h = host(on, repo())
  const r = await $.tool.call({ tool: 'Bash', command: 'git push --force' })
  expect(r.deny).toContain('--force is not allowed')
  expect(h.ran()).toBe(0)
})

test('a clean commit is allowed without a prompt, a plain command left alone', async ($, on) => {
  const h = host(on, repo())
  await $.tool.call({ tool: 'Bash', command: 'git commit -m "Add the thing"' })
  await $.tool.call({ tool: 'Bash', command: 'ls' })
  expect(h.verdicts).toEqual([{ decision: 'allow', hook: 'PreToolUse' }, { decision: 'allow' }])
  expect(h.ran()).toBe(2)
})

test('a git call that runs out of time refuses a push, whatever it exits with', async ($, on) => {
  const clock = mock.clock(on)
  let ran = 0
  on('session.cwd', () => ({ value: REPO_DIR }))
  on('process.run', async (_, e) => {
    // the run outlasts its whole budget and comes back as an ordinary failure
    await clock.advance(e.init?.timeoutMs ?? 0)
    return { value: { exitCode: 1, stdout: '', stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }
  })
  on('tool.call', () => {
    ran++
    return { result: { stdout: '', stderr: '', interrupted: false } }
  })
  const r = await $.tool.call({ tool: 'Bash', command: 'git push origin main' })
  expect(r.deny).toContain('could not be evaluated')
  expect(ran).toBe(0)
})

test('the loop guard asks', async ($, on) => {
  const h = host(on, repo())
  const results = []
  for (let i = 0; i < 3; i++) results.push(await $.tool.call({ tool: 'Bash', command: 'git commit -m "Add it."' }))
  expect(results[0]!.deny).toContain('trailing period')
  expect(h.verdicts.at(-1)?.decision).toBe('ask')
  expect(h.verdicts.at(-1)?.reason).toContain("this is the user's call")
  expect(h.ran()).toBe(0)
})

test('the session remembers a deny-once acknowledgement', async ($, on) => {
  const h = host(on, repo({ published: true }))
  const first = await $.tool.call({ tool: 'Bash', command: 'git rebase origin/main' })
  expect(first.deny).toContain('already on a remote')
  await $.tool.call({ tool: 'Bash', command: 'git rebase origin/main' })
  expect(h.ran()).toBe(1)
  // A subagent sees the reason itself.
  const sub = await $.tool.call({ tool: 'Bash', command: 'git rebase origin/main', agentId: 'a1' })
  expect(sub.deny).toContain('already on a remote')
})

test('the comment reminder reaches the model after the result', async ($, on) => {
  host(on, repo({ staged: '+++ b/src/Foo.java\n@@ -0,0 +1,1 @@\n+// Why.\n' }))
  const r = await $.tool.call({ tool: 'Bash', command: 'git commit -m "Add the thing"' })
  expect(r.context?.join('\n')).toContain('1 comment block in `Foo.java`')
})

test('a message file is read from the working directory and from home', async ($, on) => {
  host(on, repo(), {
    [`${REPO_DIR}/msg.txt`]: 'Add the thing.\n',
    '/home/someone/msg.txt': 'Add the thing.\n',
  })
  for (const path of ['msg.txt', '~/msg.txt']) {
    const r = await $.tool.call({ tool: 'Bash', command: `git commit -F ${path}` })
    expect(r.deny, path).toContain('trailing period')
  }
})

test('sign-off directories come from the options', { options: { signoff_cwd_substrings: ['/work/'] } }, async ($, on) => {
  const h = host(on, repo())
  await $.tool.call({ tool: 'Bash', command: 'git commit -s -m "Add the thing"' })
  expect(h.ran()).toBe(1)
})

const PRIMERS = Object.fromEntries(
  ['shared', 'commit', 'pr', 'issue', 'comments'].map(cat => [`primer-${cat}.md`, `${cat} rules\n`]),
)

function primerFiles(on: On) {
  on('fs.read', (_, e) => {
    const name = e.path.slice(e.path.lastIndexOf('/') + 1)
    return name in PRIMERS && e.path.endsWith(`/hygiene/${name}`)
      ? { value: PRIMERS[name]! }
      : { deny: `no such file: ${e.path}` }
  })
}

const COMPOSE = {
  model: 'claude-opus-5-5',
  promptModel: 'claude-opus-5-5',
  surfaces: [],
  tools: [],
  outputStyle: null,
}

test('the primers close the system prompt', async ($, on) => {
  primerFiles(on)
  on('prompt.compose', () => ({ sections: [{ id: 'intro', text: 'engine', scope: 'shared' as const }] }))
  const { sections } = await $.prompt.compose({ ...COMPOSE, traits: [] })
  expect(sections.map(s => s.id)).toEqual(['intro', 'good-citizen:primers'])
  const text = sections[1]!.text
  expect(text).toContain("The user's standing preferences")
  for (const cat of ['shared', 'commit', 'pr', 'issue', 'comments']) expect(text).toContain(`${cat} rules`)
  expect(sections[1]!.scope).toBe('session')

  const bare = await $.prompt.compose({ ...COMPOSE, traits: ['bare'] })
  expect(bare.sections.map(s => s.id)).toEqual(['intro'])
})

test('a subagent gets the primers at its start', async ($, on) => {
  primerFiles(on)
  on('classic.SubagentStart', () => ({}))
  const r = await $.classic.SubagentStart({ agent_id: 'a1', agent_type: 'general-purpose' })
  expect(r.additionalContext?.join('\n')).toContain('commit rules')
})

test("Claude Code's own attribution is left out", async $ => {
  for (const kind of ['commit', 'pr'] as const) {
    expect((await $.attribution.text({ kind, text: 'Co-Authored-By: Claude' })).text).toBe('')
  }
})
