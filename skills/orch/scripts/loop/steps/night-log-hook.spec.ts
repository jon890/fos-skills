// 아침 안내 훅(hooks/night-log-morning.ts), 상주 루프 단계(loop/steps/night-log.ts), doctor 줄, 정리 예외를 본다(스펙 REQ7, REQ10).
// 훅에는 Claude Code 가 주는 입력 JSON 을 stdin 으로 준다. 임시 git 저장소와 가짜 홈을 쓴다.

import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { nightDate, readProgress, recordPath, renderRecord } from '../../lib/records/night-log.ts'
import { nightLogLines } from '../../doctor/orch-doctor.ts'
import { nightLogTick } from './night-log.ts'
import { addCandidate } from '../../lib/records/knowledge.ts'

const HOOK = fileURLToPath(new URL('../../../hooks/night-log-morning.ts', import.meta.url))
const DAY = 86_400_000

let sandbox: string
let repo: string
let home: string
const saved = { ORCH_DIR: process.env.ORCH_DIR, ORCH_MACHINE_CONFIG: process.env.ORCH_MACHINE_CONFIG }

function git(cwd: string, ...args: string[]) {
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t.invalid', ...args], { cwd, stdio: 'pipe' })
}

beforeEach(() => {
  sandbox = realpathSync(mkdtempSync(join(tmpdir(), 'night-log-hook-')))
  repo = join(sandbox, 'repo')
  home = join(sandbox, 'home')
  mkdirSync(repo)
  mkdirSync(home)
  git(repo, 'init', '-q')
  git(repo, 'commit', '-q', '--allow-empty', '-m', 'init')
  delete process.env.ORCH_DIR
  process.env.ORCH_MACHINE_CONFIG = join(home, 'machine.json')
})
afterEach(() => {
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  rmSync(sandbox, { recursive: true, force: true })
})

function hook(input: Record<string, unknown>): string {
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: home, ORCH_MACHINE_CONFIG: join(home, 'machine.json') }
  delete env.ORCH_DIR
  const done = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', HOOK], { input: JSON.stringify(input), encoding: 'utf8', env })
  assert.equal(done.status, 0, done.stderr)
  if (!done.stdout.trim()) return ''
  const out = JSON.parse(done.stdout) as { hookSpecificOutput: { hookEventName: string; additionalContext: string } }
  assert.equal(out.hookSpecificOutput.hookEventName, input.hook_event_name)
  return out.hookSpecificOutput.additionalContext
}

const yesterday = () => nightDate(new Date(Date.now() - DAY))
const today = () => nightDate(new Date())

function writeRecord(date: string, ask: string[] = []) {
  const file = recordPath(repo, date)
  mkdirSync(join(file, '..'), { recursive: true })
  writeFileSync(file, renderRecord({ date, decided: [{ time: '23:00', text: '결정' }], handled: [], ask: ask.map((text) => ({ time: '02:00', text })) }))
  return file
}

function writeBroken(date: string) {
  const file = recordPath(repo, date)
  mkdirSync(join(file, '..'), { recursive: true })
  writeFileSync(file, '깨진 기록\n')
  return file
}

describe('아침 안내 훅', () => {
  test('주 checkout 의 세션 시작에 처리할 기록이 있으면 orch night morning 안내를 넣고, 이어 연 같은 세션에도 다시 넣는다', () => {
    writeRecord(yesterday())
    const start = hook({ hook_event_name: 'SessionStart', source: 'startup', cwd: repo, session_id: 's1' })
    assert.match(start, /orch night morning 을 먼저 돌리고 skills\/orch\/references\/night-log\.md 대로 보고한다/)
    assert.match(start, new RegExp(yesterday()))
    assert.match(hook({ hook_event_name: 'SessionStart', source: 'resume', cwd: repo, session_id: 's1' }), /orch night morning/)
  })

  test('입력 안내는 세션 id 와 날짜마다 한 번이고, 다른 세션은 따로 받는다', () => {
    writeRecord(yesterday())
    assert.match(hook({ hook_event_name: 'UserPromptSubmit', cwd: repo, session_id: 's1' }), /orch night morning/)
    assert.equal(hook({ hook_event_name: 'UserPromptSubmit', cwd: repo, session_id: 's1' }), '')
    assert.match(hook({ hook_event_name: 'UserPromptSubmit', cwd: repo, session_id: 's2' }), /orch night morning/)
    assert.ok(existsSync(join(repo, '.orch', 'state', 'night-log-hook', 's1')))
  })

  test('세션 시작에서 안내받은 세션은 같은 날 첫 입력에서 다시 안내받지 않는다', () => {
    writeRecord(yesterday())
    assert.match(hook({ hook_event_name: 'SessionStart', source: 'startup', cwd: repo, session_id: 's1' }), /orch night morning/)
    assert.equal(hook({ hook_event_name: 'UserPromptSubmit', cwd: repo, session_id: 's1' }), '')
  })

  test('저녁에 입력을 받은 세션도 06시가 지난 뒤 첫 입력에서 다시 안내받는다', () => {
    writeRecord(yesterday())
    const marker = join(repo, '.orch', 'state', 'night-log-hook', 's1')
    mkdirSync(join(marker, '..'), { recursive: true })
    writeFileSync(marker, '')
    // 표시를 어제 날짜(06시 기준)에 남긴 것으로 옮긴다
    const evening = new Date(Date.now() - DAY)
    utimesSync(marker, evening, evening)
    assert.match(hook({ hook_event_name: 'UserPromptSubmit', cwd: repo, session_id: 's1' }), /orch night morning/)
    assert.equal(hook({ hook_event_name: 'UserPromptSubmit', cwd: repo, session_id: 's1' }), '')
  })

  test('git 밖이나 orch 폴더가 없는 저장소에서는 조용히 끝난다', () => {
    const plain = join(sandbox, 'plain')
    mkdirSync(plain)
    assert.equal(hook({ hook_event_name: 'UserPromptSubmit', cwd: plain, session_id: 's1' }), '')
    assert.equal(hook({ hook_event_name: 'SessionStart', cwd: repo, session_id: 's1' }), '')
    assert.equal(existsSync(join(repo, '.orch')), false)
  })

  test('처리할 기록이 없거나 오늘 날짜의 기록만 있으면 아무것도 넣지 않는다', () => {
    assert.equal(hook({ hook_event_name: 'SessionStart', cwd: repo, session_id: 's1' }), '')
    writeRecord(today())
    assert.equal(hook({ hook_event_name: 'SessionStart', cwd: repo, session_id: 's1' }), '')
    assert.equal(hook({ hook_event_name: 'UserPromptSubmit', cwd: repo, session_id: 's1' }), '')
  })

  test('워크트리에서 도는 worker 세션과 사람 없는 원격 인스턴스에는 아무것도 넣지 않는다', () => {
    writeRecord(yesterday())
    const tree = join(sandbox, 'tree')
    git(repo, 'worktree', 'add', '-q', '-b', 'w', tree)
    assert.equal(hook({ hook_event_name: 'SessionStart', cwd: tree, session_id: 's1' }), '')
    assert.equal(hook({ hook_event_name: 'UserPromptSubmit', cwd: tree, session_id: 's1' }), '')
    writeFileSync(join(home, 'machine.json'), JSON.stringify({ machine: { unattended: true } }))
    assert.equal(hook({ hook_event_name: 'SessionStart', cwd: repo, session_id: 's1' }), '')
  })

  test('깨진 기록만 남았으면 경로와 이유를 하루 한 번만 알린다', () => {
    const file = writeBroken(yesterday())
    const first = hook({ hook_event_name: 'SessionStart', cwd: repo, session_id: 's1' })
    assert.match(first, /읽지 못한 밤사이 기록이 있다/)
    assert.ok(first.includes(file), first)
    assert.equal(hook({ hook_event_name: 'SessionStart', cwd: repo, session_id: 's2' }), '')
    assert.equal(hook({ hook_event_name: 'UserPromptSubmit', cwd: repo, session_id: 's3' }), '')
    process.env.ORCH_DIR = join(repo, '.orch')
    assert.equal(readProgress(repo).notifiedOn, today())
  })
})

describe('상주 루프 알림', () => {
  test('처리할 기록이 있으면 주 Run 에 NIGHT-LOG 를 날짜마다 한 번 보낸다', () => {
    process.env.ORCH_DIR = join(repo, '.orch')
    const sent: Array<{ run: string; text: string }> = []
    const send = (run: string, text: string) => {
      sent.push({ run, text })
      return { ok: true as const }
    }
    assert.deepEqual(nightLogTick(repo, 'R', new Date(), send), { sent: false })
    writeRecord(yesterday(), ['질문'])
    assert.deepEqual(nightLogTick(repo, 'R', new Date(), send), { sent: true })
    assert.deepEqual(nightLogTick(repo, 'R', new Date(), send), { sent: false })
    assert.equal(sent.length, 1)
    assert.equal(sent[0].run, 'R')
    assert.match(sent[0].text, /orch night morning/)
    assert.equal(readProgress(repo).loopNotifiedOn, today())
    assert.deepEqual(nightLogTick(repo, 'R', new Date(Date.now() + DAY), send), { sent: true })
  })

  test('보내지 못하면 날짜를 적지 않아 다음 틱이 다시 보낸다', () => {
    process.env.ORCH_DIR = join(repo, '.orch')
    writeRecord(yesterday())
    const failed = nightLogTick(repo, 'R', new Date(), () => ({ ok: false as const, error: '보내기 실패' }))
    assert.deepEqual(failed, { sent: false, error: '보내기 실패' })
    assert.equal(readProgress(repo).loopNotifiedOn, null)
  })

  test('사람 없는 원격 인스턴스에서는 보내지 않는다', () => {
    process.env.ORCH_DIR = join(repo, '.orch')
    writeFileSync(join(home, 'machine.json'), JSON.stringify({ machine: { unattended: true } }))
    writeRecord(yesterday())
    assert.deepEqual(
      nightLogTick(repo, 'R', new Date(), () => {
        throw new Error('보내면 안 된다')
      }),
      { sent: false },
    )
  })
})

describe('doctor 줄', () => {
  test('처리할 기록은 NIGHT-LOG, 깨진 기록은 NIGHT-BROKEN 으로 내고 사람 없는 원격 인스턴스는 내지 않는다', () => {
    process.env.ORCH_DIR = join(repo, '.orch')
    assert.deepEqual(nightLogLines(repo), [])
    writeRecord(yesterday())
    const broken = writeBroken(nightDate(new Date(Date.now() - 2 * DAY)))
    const lines = nightLogLines(repo)
    assert.equal(lines[0], `NIGHT-LOG ${yesterday()}`)
    // orch 실행기가 PATH 에 없으면(CI) 진입점 경로로 쓴다
    assert.match(lines[1], /^  \S.* night morning$/)
    assert.ok(
      lines.some((l) => l.startsWith(`NIGHT-BROKEN ${broken} `)),
      lines.join('\n'),
    )
    writeFileSync(join(home, 'machine.json'), JSON.stringify({ machine: { unattended: true } }))
    assert.deepEqual(nightLogLines(repo), [])
  })
})

describe('지식 묶음 할 일', () => {
  function addKnowledge() {
    addCandidate(repo, { layer: 'team', topic: '배포 절차', fact: '사실', source: '실측 2026-12-12, 가짜 명령', kind: '새 사실', from: '코디네이터' })
  }

  test('밤사이 기록이 없어도 묶을 지식 후보가 있으면 훅이 세션 시작에 orch night morning 을 안내한다', () => {
    assert.equal(hook({ hook_event_name: 'SessionStart', cwd: repo, session_id: 's1' }), '')
    addKnowledge()
    const text = hook({ hook_event_name: 'SessionStart', cwd: repo, session_id: 's1' })
    assert.match(text, /아침 지식 묶음 할 일이 있다\. orch night morning/)
    assert.doesNotMatch(text, /밤사이 기록이 있다/)
  })

  test('보류 후보만 있으면 훅도 루프도 doctor 도 알리지 않는다', () => {
    process.env.ORCH_DIR = join(repo, '.orch')
    addCandidate(repo, { layer: 'team', topic: '출처 없음', fact: '사실', source: '', kind: '새 사실', from: '코디네이터' })
    assert.equal(hook({ hook_event_name: 'SessionStart', cwd: repo, session_id: 's1' }), '')
    assert.deepEqual(
      nightLogTick(repo, 'R', new Date(), () => assert.fail('보내면 안 된다')),
      { sent: false },
    )
    assert.deepEqual(nightLogLines(repo), [])
  })

  test('상주 루프는 지식 묶음 할 일만 있어도 날짜마다 한 번 알리고, doctor 는 NIGHT-LOG 지식묶음 줄을 낸다', () => {
    process.env.ORCH_DIR = join(repo, '.orch')
    addKnowledge()
    const sent: string[] = []
    const send = (_run: string, text: string) => {
      sent.push(text)
      return { ok: true as const }
    }
    assert.deepEqual(nightLogTick(repo, 'R', new Date(), send), { sent: true })
    assert.deepEqual(nightLogTick(repo, 'R', new Date(), send), { sent: false })
    assert.match(sent[0], /^아침 지식 묶음 할 일이 있다/)
    const lines = nightLogLines(repo)
    assert.equal(lines[0], 'NIGHT-LOG 지식묶음')
    assert.match(lines[1], /night morning$/)
  })
})

describe('정리', () => {
  test('orch cleanup handoff 는 기한이 지난 다른 폴더는 옮겨도 night-log 폴더의 기록은 후보로 내지 않는다', () => {
    const file = writeRecord(nightDate(new Date(Date.now() - 30 * DAY)))
    const other = join(repo, '.orch', 'other')
    mkdirSync(other)
    writeFileSync(join(other, 'a.md'), 'x')
    const old = new Date(Date.now() - 30 * DAY)
    for (const target of [file, join(repo, '.orch', 'night-log'), join(other, 'a.md'), other]) utimesSync(target, old, old)
    const script = fileURLToPath(new URL('../../cleanup/handoff-cleanup.ts', import.meta.url))
    const env: NodeJS.ProcessEnv = { ...process.env, HOME: home, ORCH_TRASH_ROOT: join(sandbox, 'trash') }
    delete env.ORCH_DIR
    const done = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', script, '--repo', repo, '--apply', '--folder-days', '0'], { cwd: repo, encoding: 'utf8', env })
    assert.equal(done.status, 0, done.stderr)
    assert.match(done.stdout, /옮김 \.orch\/other/)
    assert.ok(!done.stdout.includes('.orch/night-log'), done.stdout)
    assert.ok(existsSync(file))
  })
})
