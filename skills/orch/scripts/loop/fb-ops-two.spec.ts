import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { git, gitEnv } from '../../../modules/testkit/git.ts'
import { updatePlugins } from '../scripts/loop/plugin-auto-update.ts'
import { run } from '../scripts/lib/proc.ts'
import type { RunOptions } from '../scripts/lib/proc.ts'

for (const scenario of ['clean', 'dirty', 'other-branch', 'diverged'] as const) {
  test(`뒤처진 로컬 마켓플레이스 갱신 (${scenario})`, async t => {
    const root = mkdtempSync(join(tmpdir(), 'fb-ops-two-'))
    t.after(() => rmSync(root, { recursive: true, force: true }))
    const origin = join(root, 'origin')
    const local = join(root, 'local')
    const manifest = join('.claude-plugin', 'plugin.json')
    git(root, ['init', '-q', '-b', 'main', origin])
    mkdirSync(join(origin, '.claude-plugin'))
    function publish(version: string): void {
      writeFileSync(join(origin, manifest), JSON.stringify({ version }))
      git(origin, ['add', manifest])
      git(origin, ['commit', '-qm', version])
    }
    publish('1.0.0')
    git(root, ['clone', '-q', origin, local])
    publish('1.1.0')
    if (scenario === 'dirty') writeFileSync(join(local, 'untracked'), 'local changes')
    if (scenario === 'other-branch') git(local, ['switch', '-qc', 'topic'])
    if (scenario === 'diverged') git(local, ['commit', '-qm', 'local commit', '--allow-empty'])

    const home = join(root, 'home')
    const plugins = join(home, 'plugins')
    const installed = join(plugins, 'installed_plugins.json')
    const id = 'fos-skills@fos-skills'
    const entry = { scope: 'user', installPath: join(plugins, 'cache', 'fos-skills', 'fos-skills', '1.0.0'), version: '1.0.0' }
    const ok = { code: 0, stdout: '', stderr: '', timedOut: false }
    const calls: string[] = []
    mkdirSync(plugins, { recursive: true })
    writeFileSync(installed, JSON.stringify({ plugins: { [id]: [entry] } }))
    writeFileSync(join(plugins, 'known_marketplaces.json'), JSON.stringify({ 'fos-skills': { source: { source: 'directory', path: local } } }))

    const exec = async (argv: string[], options?: RunOptions) => {
      if (argv[1] === 'ls-remote') return { ...ok, stdout: `${git(origin, ['rev-parse', 'HEAD'])}\trefs/heads/main\n` }
      if (argv[0] === 'curl') return { ...ok, stdout: readFileSync(join(origin, manifest), 'utf8') }
      if (argv[0] === 'git') {
        assert.equal(options?.cwd, local)
        if (argv[1] === 'pull') calls.push('pull')
        return run(argv, { ...options, env: gitEnv() })
      }
      if (argv[2] === 'marketplace') {
        calls.push('marketplace')
        return ok
      }
      assert.deepEqual(argv.slice(0, 4), ['claude', 'plugin', 'update', id])
      calls.push('plugin')
      entry.version = JSON.parse(readFileSync(join(local, manifest), 'utf8')).version
      writeFileSync(installed, JSON.stringify({ plugins: { [id]: [entry] } }))
      return ok
    }

    const headBefore = git(local, ['rev-parse', 'HEAD'])
    const report = await updatePlugins({ home, profiles: join(root, 'profiles'), stateDir: join(root, 'state'), exec })
    assert.deepEqual(calls, scenario === 'clean' || scenario === 'diverged' ? ['pull', 'marketplace', 'plugin'] : ['marketplace', 'plugin'])
    if (scenario === 'clean') {
      assert.equal(report?.results[0].result, 'success')
      assert.equal(git(local, ['rev-parse', 'HEAD']), git(origin, ['rev-parse', 'HEAD']))
    } else {
      assert.equal(report?.results[0].result, 'failed')
      assert.match(report?.results[0].reason ?? '', /마켓플레이스가 로컬 폴더/)
      assert.equal(git(local, ['rev-parse', 'HEAD']), headBefore)
    }
    if (scenario === 'diverged') assert.match(report?.results[0].reason ?? '', /로컬 마켓플레이스를 받지 못했다/)
  })
}
