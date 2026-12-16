// 뒤처진 로컬 마켓플레이스(directory 원본) 갱신을 본다. git 은 로컬 사본 하나를 흉내 내는 가짜가 답하고 자식 프로세스를 띄우지 않는다.
// fast-forward 자체와 실제 작업 트리 확인은 git 이 맡는다. 여기서는 어떤 상태에서 pull 을 부르고 결과를 어떻게 알리는지 본다.
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from '../../tests/helpers/lock-test.ts'
import { pruneWithoutSessions } from '../../tests/helpers/plugin-prune.ts'
import { updatePlugins as update } from './plugin-auto-update.ts'
import type { RunOptions, RunResult } from '../lib/proc.ts'

const updatePlugins = (options: Parameters<typeof update>[0]) => update({ ...options, prune: pruneWithoutSessions })

const ORIGIN_HEAD = 'b'.repeat(40)
const LOCAL_HEAD = 'a'.repeat(40)

for (const scenario of ['clean', 'dirty', 'other-branch', 'diverged'] as const) {
  test(`뒤처진 로컬 마켓플레이스 갱신 (${scenario})`, async (t) => {
    const root = mkdtempSync(join(tmpdir(), 'fb-ops-two-'))
    t.after(() => rmSync(root, { recursive: true, force: true }))
    const local = join(root, 'local')
    const manifest = join('.claude-plugin', 'plugin.json')
    mkdirSync(join(local, '.claude-plugin'), { recursive: true })
    writeFileSync(join(local, manifest), JSON.stringify({ version: '1.0.0' }))
    // 원격 main 은 1.1.0 이다. 로컬 사본은 1.0.0 에 머물러 있고, 시나리오마다 작업 트리 상태가 다르다
    const copy = { head: LOCAL_HEAD, branch: scenario === 'other-branch' ? 'topic' : 'main', dirty: scenario === 'dirty', diverged: scenario === 'diverged' }

    const home = join(root, 'home')
    const plugins = join(home, 'plugins')
    const installed = join(plugins, 'installed_plugins.json')
    const id = 'fos-skills@fos-skills'
    const entry = { scope: 'user', installPath: join(plugins, 'cache', 'fos-skills', 'fos-skills', '1.0.0'), version: '1.0.0' }
    const ok: RunResult = { code: 0, stdout: '', stderr: '', timedOut: false }
    const calls: string[] = []
    mkdirSync(plugins, { recursive: true })
    writeFileSync(installed, JSON.stringify({ plugins: { [id]: [entry] } }))
    writeFileSync(join(plugins, 'known_marketplaces.json'), JSON.stringify({ 'fos-skills': { source: { source: 'directory', path: local } } }))

    const localGit = (args: string[]): RunResult => {
      if (args[0] === 'rev-parse' && args[1] === '--show-prefix') return { ...ok, stdout: '\n' }
      if (args[0] === 'symbolic-ref') return { ...ok, stdout: `${copy.branch}\n` }
      if (args[0] === 'status') return { ...ok, stdout: copy.dirty ? '?? untracked\n' : '' }
      if (args[0] === 'pull') {
        calls.push('pull')
        assert.deepEqual(args, ['pull', '--ff-only', '--no-autostash'])
        if (copy.diverged) return { code: 128, stdout: '', stderr: "hint: Diverging branches can't be fast-forwarded\nfatal: Not possible to fast-forward, aborting.\n", timedOut: false }
        copy.head = ORIGIN_HEAD
        writeFileSync(join(local, manifest), JSON.stringify({ version: '1.1.0' }))
        return ok
      }
      throw new Error(`모르는 git 호출: ${args.join(' ')}`)
    }
    const exec = async (argv: string[], options?: RunOptions): Promise<RunResult> => {
      if (argv[1] === 'ls-remote') return { ...ok, stdout: `${ORIGIN_HEAD}\trefs/heads/main\n` }
      if (argv[0] === 'curl') return { ...ok, stdout: JSON.stringify({ version: '1.1.0' }) }
      if (argv[0] === 'git') {
        assert.equal(options?.cwd, local)
        return localGit(argv.slice(1))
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

    const report = await updatePlugins({ home, profiles: join(root, 'profiles'), stateDir: join(root, 'state'), exec })
    // 깨끗한 main 과 갈라진 main 은 pull 을 해 본다. 고친 파일이 있거나 다른 브랜치면 건드리지 않는다
    assert.deepEqual(calls, scenario === 'clean' || scenario === 'diverged' ? ['pull', 'marketplace', 'plugin'] : ['marketplace', 'plugin'])
    if (scenario === 'clean') {
      assert.equal(report?.results[0].result, 'success')
      assert.equal(copy.head, ORIGIN_HEAD)
    } else {
      assert.equal(report?.results[0].result, 'failed')
      assert.match(report?.results[0].reason ?? '', /마켓플레이스가 로컬 폴더/)
      assert.equal(copy.head, LOCAL_HEAD)
    }
    if (scenario === 'diverged') assert.match(report?.results[0].reason ?? '', /로컬 마켓플레이스를 받지 못했다: fatal: Not possible to fast-forward/)
  })
}
