// link-claude-profile.ts 와 lib/accounts/claude-profile.ts 를 임시 프로필 폴더로 본다. 실제 Orca 프로필에는 닿지 않는다.
// 프로세스를 띄우지 않는다. 스크립트의 main 을 이 프로세스에서 부른다(tests/helpers/in-process.ts). 프로필 폴더는 ORCA_CLAUDE_PROFILES 로 준다.
// 진입점(bin/orch.ts)이 `orch worker link-profile` 을 link-claude-profile.ts 로 푸는지 함수로 본다.

import assert from 'node:assert/strict'
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, test } from 'node:test'
import { main as orch } from '../../bin/orch.ts'
import { throughEntry } from '../../tests/helpers/entry-start.ts'
import { inProcess } from '../../tests/helpers/in-process.ts'
import { COPY_FILES, missingItems, pickSource, selectedProfile, selectedReadiness, stamp } from '../lib/accounts/claude-profile.ts'

import { main as linkProfile } from './link-claude-profile.ts'

let tmp: string
let root: string
let config: string

// 설정 폴더(config)를 가리키는 링크와 설정 파일을 갖춘 기준 프로필 src, 빈 plugins 폴더만 있는 대상 프로필 dst 를 만든다
beforeEach(() => {
  tmp = realpathSync(mkdtempSync(join(tmpdir(), 'link-claude-profile-')))
  root = join(tmp, 'profiles')
  config = join(tmp, 'config')
  for (const name of ['plugins', 'skills', 'projects']) mkdirSync(join(config, name), { recursive: true })
  mkdirSync(join(tmp, 'elsewhere'))
  const src = join(root, 'src', 'home')
  mkdirSync(src, { recursive: true })
  for (const name of ['plugins', 'skills', 'projects']) symlinkSync(join(config, name), join(src, name))
  symlinkSync(join(tmp, 'elsewhere'), join(src, 'outside'))
  writeFileSync(join(src, 'settings.json'), '{"a":1}')
  writeFileSync(join(src, 'CLAUDE.md'), '# 지침\n')
  writeFileSync(join(src, '.claude.json'), '{"login":"src"}')
  const dst = join(root, 'dst', 'home')
  mkdirSync(join(dst, 'plugins'), { recursive: true })
  mkdirSync(join(dst, 'projects'))
  writeFileSync(join(root, 'selected-host'), `${dst}\n`)
})

afterEach(() => rmSync(tmp, { recursive: true, force: true }))

function home(id: string): string {
  return join(root, id, 'home')
}

async function link(args: string[], output?: string): Promise<{ code: number; stdout: string; stderr: string }> {
  const r = await inProcess(() => linkProfile(args), { env: { ORCA_CLAUDE_PROFILES: root, ORCH_OUTPUT: output } })
  assert.deepEqual(r.spawned, [])
  return r
}

describe('판정', () => {
  test('plugins 링크와 settings.json 이 있으면 준비됐고, 없으면 빠진 것을 낸다', () => {
    assert.deepEqual(missingItems(home('src')), [])
    assert.deepEqual(missingItems(home('dst')), ['plugins 링크', 'settings.json'])
  })

  test('selected-host 의 home 경로나 id 로 선택된 프로필을 찾는다', () => {
    assert.equal(selectedProfile(root), 'dst')
    assert.deepEqual(selectedReadiness(root), { id: 'dst', missing: ['plugins 링크', 'settings.json'] })
    writeFileSync(join(root, 'selected-host'), 'src')
    assert.deepEqual(selectedReadiness(root), { id: 'src', missing: [] })
  })

  test('Orca 가 없거나 선택된 home 이 프로필 폴더 밖이면 판정하지 않는다', () => {
    assert.equal(selectedReadiness(join(tmp, 'none')), null)
    writeFileSync(join(root, 'selected-host'), join(tmp, 'config'))
    assert.equal(selectedReadiness(root), null)
  })

  test('기준 프로필은 갖춰진 프로필 가운데 settings.json 을 가장 최근에 고친 것이다', () => {
    const newer = join(root, 'newer', 'home')
    mkdirSync(newer, { recursive: true })
    symlinkSync(join(config, 'plugins'), join(newer, 'plugins'))
    writeFileSync(join(newer, 'settings.json'), '{}')
    utimesSync(join(home('src'), 'settings.json'), new Date(2000, 0, 1), new Date(2000, 0, 1))
    assert.equal(pickSource(root, 'dst'), 'newer')
    assert.equal(pickSource(root, 'newer'), 'src')
  })
})

describe('연결', () => {
  test('dry-run 은 목록만 내고 바꾸지 않는다. 세션 상태와 설정 폴더 밖 링크, 로그인 정보는 옮기지 않는다', async () => {
    const r = await link([])
    assert.equal(r.code, 0, r.stderr)
    assert.match(r.stdout, /^기준 src → 대상 dst: 4건$/m)
    assert.match(r.stdout, /링크 plugins ← .*\/config\/plugins \(있던 것은 백업\)/)
    assert.match(r.stdout, /링크 skills ← /)
    assert.match(r.stdout, /복사 settings\.json ← /)
    assert.match(r.stdout, /복사 CLAUDE\.md ← /)
    assert.match(r.stdout, /건너뜀 projects: 세션 상태가 있다/)
    assert.doesNotMatch(r.stdout, /outside|\.claude\.json/)
    assert.match(r.stdout, /dry-run 이다/)
    assert.equal(lstatSync(join(home('dst'), 'plugins')).isSymbolicLink(), false)
    assert.equal(existsSync(join(home('dst'), 'settings.json')), false)
  })

  test('짧은 출력의 dry-run 은 항목마다 판정 줄과 PROFILE 끝 줄이다', async () => {
    const r = await link([], 'short')
    assert.equal(r.code, 0, r.stderr)
    const out = r.stdout.trim().split('\n')
    assert.ok(out.includes('WOULD-LINK plugins'), r.stdout)
    assert.ok(out.includes('WOULD-COPY settings.json'), r.stdout)
    assert.ok(out.includes('SKIPPED projects state'), r.stdout)
    assert.equal(out.at(-1), 'PROFILE dst 4 dry-run')
    assert.ok(
      out.every((l) => /^[A-Z]/.test(l)),
      r.stdout,
    )
  })

  test('--apply 는 있던 것을 백업 이름으로 옮기고 맞춘다. 다시 돌리면 바꿀 것이 없다', async () => {
    const r = await link(['dst', '--apply'])
    assert.equal(r.code, 0, r.stderr)
    const dst = home('dst')
    assert.equal(readlinkSync(join(dst, 'plugins')), join(config, 'plugins'))
    assert.equal(readlinkSync(join(dst, 'skills')), join(config, 'skills'))
    assert.equal(readFileSync(join(dst, 'settings.json'), 'utf8'), '{"a":1}')
    assert.equal(lstatSync(join(dst, 'projects')).isDirectory(), true)
    assert.equal(existsSync(join(dst, '.claude.json')), false)
    const backups = readdirSync(dst).filter((name) => name.includes('.bak-'))
    assert.equal(backups.length, 1)
    assert.match(backups[0], /^plugins\.bak-\d{14}$/)
    assert.deepEqual(missingItems(dst), [])

    const again = await link(['dst', '--apply'])
    assert.equal(again.code, 0, again.stderr)
    assert.match(again.stdout, /^기준 src → 대상 dst: 0건$/m)
    assert.equal(readdirSync(dst).filter((name) => name.includes('.bak-')).length, 1)
  })

  test('--include-state 면 세션 상태도 백업하고 링크한다', async () => {
    const r = await link(['--from', 'src', '--include-state', '--apply'])
    assert.equal(r.code, 0, r.stderr)
    assert.equal(readlinkSync(join(home('dst'), 'projects')), join(config, 'projects'))
    assert.ok(readdirSync(home('dst')).some((name) => /^projects\.bak-\d{14}$/.test(name)))
  })

  test('기준으로 쓸 프로필이 없거나 대상이 없으면 1 이다', async () => {
    rmSync(join(root, 'src'), { recursive: true })
    assert.equal((await link([])).code, 1)
    assert.equal((await link(['nope'])).code, 1)
  })

  test('백업 이름의 시각은 YYYYMMDDHHMMSS 다', () => {
    assert.equal(stamp(new Date(2026, 9, 30, 7, 5, 9)), '20261030070509')
  })
  test('실제 홈을 읽는 browser.config.json 과 machine-cleanup 오버레이는 프로필로 복사하지 않는다', () => {
    for (const name of ['browser.config.json', 'machine-cleanup.md', 'mac-cleanup-overlay.md', 'mac-cleanup.md']) assert.ok(!COPY_FILES.includes(name), name)
  })
})

describe('진입점', () => {
  test('orch worker link-profile 은 link-claude-profile.ts 를 인자 그대로 짧은 출력으로 부른다', async () => {
    const r = await throughEntry((start) => orch(['worker', 'link-profile', 'dst', '--apply'], start), tmp)
    assert.equal(r.code, 0, r.stderr)
    assert.deepEqual(
      r.started.map((s) => [s.script, s.args, s.env.ORCH_OUTPUT]),
      [['worker/link-claude-profile.ts', ['dst', '--apply'], 'short']],
    )
  })
})
