// merge-with-finish.ts 가 PR 인자를 해석하고, 마무리를 PR 마다 한 번만 걸고, 머지 큐에 `!` 를 뗀 인자를 넘기는지 본다.
//
// 머지 큐와 마무리는 대개 인자를 기록하는 가짜 스크립트(queue.sh, finish.py)로 바꾼다. 확장자대로 bash 와 python3 로 돈다.
// 옛 칸이 머지 큐의 이벤트로 이어지는지는 MERGE_QUEUE 를 바꾸지 않고 진짜 merge_queue.ts 를 가짜 gh, git 으로 돌려 본다
// (tests/fixtures/merge-queue-fakes.ts). GitHub 와 Orca 에는 닿지 않는다.

import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import type { ChildProcess } from 'node:child_process'
import { once } from 'node:events'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { after, before, describe, test } from 'node:test'
import type { TestContext } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { QUEUE_VALUE_OPTIONS } from '../core/queue-options.ts'
import { main as mergeWithFinish, withLaunch } from './merge-with-finish.ts'
import { FAKE_GIT, HAS_TOOLS, spawnDone, writeNodeBin } from '../../tests/fixtures/merge-queue-fakes.ts'
import type { Done } from '../../tests/fixtures/merge-queue-fakes.ts'

const SCRIPT = fileURLToPath(new URL('./merge-with-finish.ts', import.meta.url))
const NODE = [process.execPath, '--disable-warning=ExperimentalWarning', SCRIPT]
const HAS_BASH = spawnSync('sh', ['-c', 'command -v bash']).status === 0

const FAKE_QUEUE_SH = `echo "queue $*" >> "$FAKE_LOG"
exit "\${FAKE_QUEUE_EXIT:-0}"
`
const FAKE_FINISH = `import os, sys, time
pid = sys.argv[sys.argv.index("--pid-file") + 1]
open(pid, "w").write(str(os.getpid()))
open(os.environ["FAKE_LOG"], "a").write("finish " + " ".join(sys.argv[1:]) + "\\n")
time.sleep(float(os.environ.get("FAKE_FINISH_SLEEP", "0")))
`

type Json = Record<string, unknown>
type Ctx = {
  tmp: string
  logs: string
  logFile: string
  env: NodeJS.ProcessEnv
  wrap: (args: string[], env?: Record<string, string>, opts?: { logDir?: boolean }) => Promise<Done>
  lines: (prefix: string, count?: number) => Promise<string[]>
  finishes: (count: number) => Promise<Record<string, string>>
  writeConfig: (body: Json) => void
  writeBoard: (items: unknown[], name?: string) => void
  reset: () => void
}

function setup(t: TestContext): Ctx {
  const tmp = realpathSync(mkdtempSync(join(tmpdir(), 'merge-with-finish-')))
  // 백그라운드로 띄운 가짜 마무리가 지우는 사이에 pid 파일을 쓸 수 있어 ENOTEMPTY 면 다시 지운다
  t.after(() => rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }))
  // --repo 는 git 작업 트리여야 한다(lib/git.ts 의 repoArgProblem). 실제 저장소처럼 임시 폴더를 저장소로 만든다
  assert.equal(spawnSync('git', ['init', '-q', tmp]).status, 0)
  writeFileSync(join(tmp, 'queue.sh'), FAKE_QUEUE_SH)
  writeFileSync(join(tmp, 'finish.py'), FAKE_FINISH)
  const logFile = join(tmp, 'log.txt')
  const logs = join(tmp, 'logs')
  const env: NodeJS.ProcessEnv = { ...process.env, MERGE_QUEUE: join(tmp, 'queue.sh'), FINISH_PR: join(tmp, 'finish.py'), FAKE_LOG: logFile }
  // 설정과 핸들러는 --repo 의 .orch 에 둔다. 바깥 환경의 ORCH_DIR 이 그 위치를 바꾸지 않게 한다
  delete env.ORCH_DIR
  const read = () =>
    existsSync(logFile)
      ? readFileSync(logFile, 'utf8')
          .split('\n')
          .filter((line) => line)
      : []
  // 마무리는 백그라운드로 돌아 명령이 끝난 뒤에 적을 수 있다. count 줄이 모이거나 5초가 지날 때까지 다시 본다
  const lines = async (prefix: string, count = 1) => {
    const deadline = Date.now() + 5000
    let found = read().filter((line) => line.startsWith(prefix))
    while (found.length < count && Date.now() < deadline) {
      await sleep(50)
      found = read().filter((line) => line.startsWith(prefix))
    }
    return found
  }
  return {
    tmp,
    logs,
    logFile,
    env,
    wrap: (args, extra = {}, opts = {}) => spawnDone([...NODE, ...(opts.logDir === false ? [] : ['--finish-log-dir', logs]), ...args], { cwd: tmp, env: { ...env, ...extra } }),
    lines,
    finishes: async (count) => Object.fromEntries((await lines('finish ', count)).map((line) => [line.split(' ')[1], line])),
    writeConfig: (body) => {
      mkdirSync(join(tmp, '.orch'), { recursive: true })
      writeFileSync(join(tmp, '.orch', 'config.json'), JSON.stringify(body))
    },
    writeBoard: (items, name = '.omc/board.json') => {
      const target = join(tmp, name)
      mkdirSync(dirname(target), { recursive: true })
      writeFileSync(target, JSON.stringify({ items }))
    },
    reset: () => {
      rmSync(logFile, { force: true })
      rmSync(logs, { recursive: true, force: true })
    },
  }
}

function both(r: Done): string {
  return `종료 코드 ${r.code}\n--- stdout\n${r.stdout}\n--- stderr\n${r.stderr}`
}

function has(text: string, part: string, detail = text): void {
  assert.ok(text.includes(part), `${JSON.stringify(part)} 가 없다:\n${detail}`)
}

function lacks(text: string, part: string, detail = text): void {
  assert.ok(!text.includes(part), `${JSON.stringify(part)} 가 있으면 안 된다:\n${detail}`)
}

function count(text: string, part: string): number {
  return text.split(part).length - 1
}

function hook(tmp: string, event: string, body = 'process.exit(0)\n'): void {
  mkdirSync(join(tmp, '.orch', 'hooks'), { recursive: true })
  writeFileSync(join(tmp, '.orch', 'hooks', `${event}.ts`), body)
}

test('미반영 지적 옵션의 값을 PR 인자로 읽지 않고 머지 큐에 넘긴다', { skip: !HAS_BASH }, async (t) => {
  const c = setup(t)
  const value = '1:PRRT_finding:run_decision:msg_question'
  const result = await c.wrap(['--no-finish', '--no-sweep', '1', '--declined-bot', value])
  assert.equal(result.code, 0, both(result))
  assert.deepEqual(await c.lines('queue '), [`queue --no-sweep 1 --declined-bot ${value}`])
})

test('큐 시작 거절은 새 마무리만 끝내고 이미 돌던 마무리는 남긴다', { skip: !HAS_BASH }, async (t) => {
  const c = setup(t)
  const first = await c.wrap(['--no-sweep', '1'], { FAKE_FINISH_SLEEP: '300' })
  assert.equal(first.code, 0, both(first))
  await c.finishes(1)
  const oldPid = Number(readFileSync(join(c.logs, 'finish-1.pid'), 'utf8'))
  t.after(() => {
    try {
      process.kill(-oldPid, 'SIGKILL')
    } catch {}
  })
  const rejected = join(c.tmp, 'reject.ts')
  const freshPidFile = join(c.logs, 'finish-2.pid')
  const recorded = join(c.tmp, 'new-pid')
  writeFileSync(
    rejected,
    `import fs from 'node:fs'; import {setTimeout as sleep} from 'node:timers/promises'; const deadline=Date.now()+10000; while(!fs.existsSync(${JSON.stringify(freshPidFile)})&&Date.now()<deadline) await sleep(20); fs.writeFileSync(${JSON.stringify(recorded)},fs.readFileSync(${JSON.stringify(freshPidFile)})); console.error('QUEUE-BUSY'); process.exit(2)`,
  )
  const result = await c.wrap(['--no-sweep', '1', '2'], { MERGE_QUEUE: rejected, FAKE_FINISH_SLEEP: '300' })
  assert.equal(result.code, 2, both(result))
  const freshPid = Number(readFileSync(recorded, 'utf8'))
  assert.throws(() => process.kill(freshPid, 0), /ESRCH/)
  // 끝낸 마무리의 pid 파일은 지우지 않는다. 죽은 pid 라 돌지 않는 것으로 읽힌다
  assert.equal(readFileSync(freshPidFile, 'utf8'), String(freshPid))
  assert.doesNotThrow(() => process.kill(oldPid, 0))
})

test('이미 시작한 큐가 코드 2 로 멈추면 머지된 PR 을 마무리할 프로세스를 남긴다', { skip: !HAS_BASH }, async (t) => {
  const c = setup(t)
  const accepted = join(c.tmp, 'accepted.ts')
  writeFileSync(accepted, "import fs from 'node:fs'; fs.writeFileSync(process.env.MERGE_QUEUE_ACCEPTED_FILE!, '1'); process.exit(2)")
  const result = await c.wrap(['--no-sweep', '1'], { MERGE_QUEUE: accepted, FAKE_FINISH_SLEEP: '300' })
  assert.equal(result.code, 2, both(result))
  await c.finishes(1)
  const pid = Number(readFileSync(join(c.logs, 'finish-1.pid'), 'utf8'))
  t.after(() => {
    try {
      process.kill(-pid, 'SIGKILL')
    } catch {}
  })
  assert.doesNotThrow(() => process.kill(pid, 0))
})

describe('merge-with-finish PR 인자 해석', { skip: !HAS_BASH && 'bash 가 필요하다', concurrency: 4 }, () => {
  test('PR, PR!, PR:명령, PR!:명령 을 나눠 머지 큐에는 ! 를 뗀 인자를, 마무리에는 --complete 를 넘긴다', async (t) => {
    const c = setup(t)
    const r = await c.wrap(['--no-sweep', '449', '450!', '102:./bin/backup.sh a:b', '446!:./backup.sh "pre-446"'])
    assert.equal(r.code, 0, both(r))
    assert.deepEqual(await c.lines('queue'), ['queue --last-of-task 450 --last-of-task 446 --no-sweep 449 450 102:./bin/backup.sh a:b 446:./backup.sh "pre-446"'])
    const by = await c.finishes(4)
    assert.deepEqual(Object.keys(by).sort(), ['102', '446', '449', '450'])
    lacks(by['449'], '--complete')
    has(by['450'], '--complete')
    lacks(by['102'], '--complete')
    has(by['446'], '--complete')
  })

  test('~ 는 마무리에 --intermediate 를 넘기고, 표시가 없으면 둘 다 넘기지 않아 마무리가 판정한다', async (t) => {
    const c = setup(t)
    const r = await c.wrap(['--no-sweep', '449', '450~', '451~:./backup.sh', '452!'])
    assert.equal(r.code, 0, both(r))
    assert.deepEqual(await c.lines('queue'), ['queue --last-of-task 452 --no-sweep 449 450 451:./backup.sh 452'])
    const by = await c.finishes(4)
    for (const flag of ['--complete', '--intermediate']) lacks(by['449'], flag)
    has(by['450'], '--intermediate')
    lacks(by['450'], '--complete')
    has(by['451'], '--intermediate')
    has(by['452'], '--complete')
    lacks(by['452'], '--intermediate')
    has(r.stdout, `마무리 시작: PR 449 (마지막 PR 인지는 배포 뒤 판정) -> ${c.logs}/finish-449.out`)
    has(r.stdout, `마무리 시작: PR 450 (중간 PR) -> ${c.logs}/finish-450.out`)
  })

  test('PR 번호가 아닌 인자는 사용법 오류이고 아무것도 걸지 않는다', async (t) => {
    const c = setup(t)
    for (const arg of ['abc', '12a', '!449', '449!!', '449!~', '449~!', '449~~', '']) {
      const r = await c.wrap([arg])
      assert.equal(r.code, 2, `${JSON.stringify(arg)}: ${both(r)}`)
      has(r.stderr, 'PR 번호가 아니다')
    }
    assert.equal(existsSync(c.logFile), false)
  })

  test('래퍼 옵션과 머지 큐 옵션을 구분한다', async (t) => {
    const c = setup(t)
    const r = await c.wrap(['--repo', c.tmp, '--check-timeout', '30', '--finish-arg=--run', '--finish-arg', 'run_1', '--require-up-to-date', '--finish-config', '/nowhere/c.json', '101', '102!'])
    assert.equal(r.code, 0, both(r))
    assert.deepEqual(await c.lines('queue'), [`queue --last-of-task 102 --sweep-arg --run --sweep-arg run_1 --repo ${c.tmp} --check-timeout 30 --require-up-to-date 101 102`])
    const by = await c.finishes(2)
    for (const n of ['101', '102']) {
      has(by[n], `--repo ${c.tmp}`)
      has(by[n], `--pid-file ${c.logs}/finish-${n}.pid`)
      has(by[n], '--config /nowhere/c.json')
      has(by[n], '--run run_1')
    }
  })

  test('449! 면 머지 큐가 --last-of-task 449 와 449 를 받는다', async (t) => {
    const c = setup(t)
    const r = await c.wrap(['--no-finish', '--no-sweep', '449!'])
    assert.equal(r.code, 0, both(r))
    assert.deepEqual(await c.lines('queue'), ['queue --last-of-task 449 --no-sweep 449'])
  })

  test('값을 받는 머지 큐 옵션의 숫자 값은 PR 로 읽지 않고 그대로 넘긴다', async (t) => {
    const c = setup(t)
    // --repo 5 는 작업 트리 안의 폴더여야 한다(lib/git.ts 의 repoArgProblem)
    mkdirSync(join(c.tmp, '5'))
    for (const option of QUEUE_VALUE_OPTIONS) {
      c.reset()
      const r = await c.wrap(['--no-finish', '--no-sweep', option, '5', '7'])
      assert.equal(r.code, 0, `${option}: ${both(r)}`)
      assert.deepEqual(await c.lines('queue'), [`queue --no-sweep ${option} 5 7`], option)
    }
  })

  test('래퍼 옵션의 값이 없거나 형식이 틀리면 사용법 오류다', async (t) => {
    const c = setup(t)
    for (const argv of [['--repo'], ['--finish-arg'], ['--board-item', 'x'], ['--board-item', '5='], ['--board-item'], ['--run'], ['--run=', '449']]) {
      const r = await c.wrap(argv)
      assert.equal(r.code, 2, `${argv.join(' ')}: ${both(r)}`)
    }
    assert.equal(existsSync(c.logFile), false)
  })

  test('--repo 가 git 작업 트리가 아니면 아무것도 만들거나 걸지 않고 2 다. owner/name 모양이면 로컬 경로라고 알린다', async (t) => {
    const c = setup(t)
    const gh = await c.wrap(['--repo', 'jon890/fos-assistant', '449'])
    assert.equal(gh.code, 2, both(gh))
    has(gh.stderr, '--repo 는 로컬 경로다')
    assert.equal(existsSync(join(c.tmp, 'jon890')), false, '잘못된 경로 아래에 폴더를 만들었다')
    const plain = join(c.tmp, 'plain')
    mkdirSync(plain)
    const notRepo = await c.wrap(['--repo', plain, '449'], { GIT_CEILING_DIRECTORIES: c.tmp })
    assert.equal(notRepo.code, 2, both(notRepo))
    has(notRepo.stderr, 'git 작업 트리가 아니다')
    assert.equal(existsSync(c.logFile), false, '머지 큐나 마무리를 걸었다')
    assert.equal(existsSync(c.logs), false, '마무리 로그 폴더를 만들었다')
  })

  test('PR 이 없으면 사용법을 찍고 2 로 끝난다', async (t) => {
    const c = setup(t)
    const r = await c.wrap([])
    assert.equal(r.code, 2, both(r))
    has(r.stdout, '사용법:')
    assert.equal(existsSync(c.logFile), false)
  })
})

describe('merge-with-finish 마무리', { skip: !HAS_BASH && 'bash 가 필요하다', concurrency: 4 }, () => {
  test('PR 마다 마무리를 걸고 출력 파일을 알린다', async (t) => {
    const c = setup(t)
    const r = await c.wrap(['--repo', c.tmp, '--required', 'ci', '449!', '450'])
    assert.equal(r.code, 0, both(r))
    assert.deepEqual(await c.lines('queue'), [`queue --last-of-task 449 --repo ${c.tmp} --required ci 449 450`])
    const by = await c.finishes(2)
    has(by['449'], '--complete')
    lacks(by['450'], '--complete')
    has(by['449'], `--repo ${c.tmp}`)
    has(by['449'], `--pid-file ${c.logs}/finish-449.pid`)
    has(r.stdout, `마무리 시작: PR 449 (업무의 마지막 PR) -> ${c.logs}/finish-449.out`)
  })

  test('--board-item 은 그 PR 의 마무리에만 넘어간다', async (t) => {
    const c = setup(t)
    await c.wrap(['--board-item', '449=item-1', '--board-item=450=item-2', '449', '450', '451'])
    const by = await c.finishes(3)
    has(by['449'], '--board-id item-1')
    has(by['450'], '--board-id item-2')
    lacks(by['451'], '--board-id')
  })

  test('돌고 있는 마무리는 다시 걸지 않는다', async (t) => {
    const c = setup(t)
    await c.wrap(['449'], { FAKE_FINISH_SLEEP: '30' })
    assert.equal((await c.lines('finish ')).length, 1)
    const pidFile = join(c.logs, 'finish-449.pid')
    const deadline = Date.now() + 5000
    while (!existsSync(pidFile) && Date.now() < deadline) await sleep(50)
    const pid = Number(readFileSync(pidFile, 'utf8'))
    try {
      const r = await c.wrap(['449'])
      assert.equal(r.code, 0, both(r))
      has(r.stdout, '이미 돌고 있다')
      await sleep(300)
      assert.equal((await c.lines('finish ')).length, 1)
    } finally {
      process.kill(pid, 'SIGTERM')
    }
  })

  test('신호를 보낼 권한이 없는(EPERM) pid 의 마무리는 살아 있는 것으로 보고 다시 걸지 않는다', async (t) => {
    const c = setup(t)
    mkdirSync(c.logs)
    // pid 1 은 늘 살아 있고, root 가 아니면 신호를 보낼 권한이 없어 EPERM 이다. root 면 신호가 닿아 살아 있다
    writeFileSync(join(c.logs, 'finish-449.pid'), '1')
    const r = await c.wrap(['449'])
    assert.equal(r.code, 0, both(r))
    has(r.stdout, '마무리는 이미 돌고 있다: PR 449')
    await sleep(300)
    assert.deepEqual(await c.lines('finish ', 0), [])
  })

  test('죽은 pid 가 든 pid 파일은 새 마무리를 막지 않는다', async (t) => {
    const c = setup(t)
    mkdirSync(c.logs)
    writeFileSync(join(c.logs, 'finish-449.pid'), '999999')
    await c.wrap(['449'])
    assert.equal((await c.lines('finish ')).length, 1)
  })

  test('--no-finish 는 머지 큐만 돌린다', async (t) => {
    const c = setup(t)
    const r = await c.wrap(['--no-finish', '449!'])
    assert.equal(r.code, 0, both(r))
    assert.deepEqual(await c.lines('queue'), ['queue --last-of-task 449 449'])
    await sleep(300)
    assert.deepEqual(
      readFileSync(c.logFile, 'utf8')
        .split('\n')
        .filter((line) => line),
      ['queue --last-of-task 449 449'],
    )
  })

  test('머지 큐의 종료 코드로 끝난다', async (t) => {
    const c = setup(t)
    assert.equal((await c.wrap(['449'], { FAKE_QUEUE_EXIT: '1' })).code, 1)
  })

  test('마무리 스크립트가 없거나 띄우지 못하면 마무리 시작 줄 없이 머지 큐를 걸지 않고 1 로 끝난다', async (t) => {
    const c = setup(t)
    const missing = join(c.tmp, 'no-such-finish.py')
    let r = await c.wrap(['449'], { FINISH_PR: missing })
    assert.equal(r.code, 1, both(r))
    has(r.stderr, `마무리를 띄우지 못했다: PR 449: 마무리 스크립트가 없다: ${missing}`)
    lacks(r.stdout, '마무리 시작')
    // 인터프리터(python3)를 PATH 에서 찾지 못하면 띄우기가 실패한다. 스크립트 파일은 있다.
    // --repo 검사가 git 을 부르므로 PATH 에는 git 과 ps 만 둔다
    const onlyGit = join(c.tmp, 'only-git')
    mkdirSync(onlyGit)
    // 실행권을 잡을 때 ps 로 이 프로세스의 시작 시각을 읽는다
    for (const tool of ['git', 'ps']) symlinkSync(spawnSync('sh', ['-c', `command -v ${tool}`], { encoding: 'utf8' }).stdout.trim(), join(onlyGit, tool))
    r = await c.wrap(['449'], { PATH: onlyGit })
    assert.equal(r.code, 1, both(r))
    has(r.stderr, '마무리를 띄우지 못했다: PR 449: python3 를 실행하지 못했다')
    lacks(r.stdout, '마무리 시작')
    await sleep(300)
    assert.equal(existsSync(c.logFile), false, '머지 큐도 마무리도 돌면 안 된다')
  })
})

describe('merge-with-finish 바꿔 넣는 자리(withLaunch)', () => {
  test('withLaunch 로 바꾼 마무리 띄우기와 머지 큐 실행을 거쳐 PR 을 넘기고 머지 큐의 종료 코드로 끝난다', async (t) => {
    const c = setup(t)
    const previous = { ORCH_DIR: process.env.ORCH_DIR, FINISH_PR: process.env.FINISH_PR }
    delete process.env.ORCH_DIR
    process.env.FINISH_PR = join(c.tmp, 'finish.py')
    t.after(() => {
      for (const [key, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[key]
        else process.env[key] = value
      }
    })
    const launched: string[][] = []
    const queued: string[][] = []
    const code = await withLaunch(
      {
        // 자식을 띄우지 않고 시작한 것으로 답한다. 머지 큐가 0 이라 마무리는 남기고 끄지 않는다
        launch: async (cmd) => {
          launched.push(cmd)
          return {} as ChildProcess
        },
        runInherit: async (argv) => {
          queued.push(argv)
          return { code: 3, timedOut: false }
        },
      },
      () => mergeWithFinish(['--finish-log-dir', c.logs, '--repo', c.tmp, '449!']),
    )
    assert.equal(code, 3)
    assert.equal(launched.length, 1)
    has(launched[0].join(' '), `449 --repo ${c.tmp} --pid-file ${c.logs}/finish-449.pid --complete`)
    assert.equal(queued.length, 1)
    has(queued[0].join(' '), `--last-of-task 449 --repo ${c.tmp}`)
    assert.equal(queued[0].at(-1), '449')
  })
})

describe('merge-with-finish MERGE_QUEUE 인터프리터', { skip: !HAS_BASH && 'bash 가 필요하다', concurrency: 4 }, () => {
  test('MERGE_QUEUE 는 .ts 를 node, .py 를 python3, 그 밖을 bash 로 띄운다', async (t) => {
    const c = setup(t)
    // 각 가짜는 자기 언어로만 읽히는 문법으로 FAKE_LOG 에 적는다. 다른 인터프리터로 띄우면 문법 오류로 적지 못한다
    const ts = join(c.tmp, 'queue.ts')
    writeFileSync(ts, "import { appendFileSync } from 'node:fs'\nconst who: string = 'ts'\nappendFileSync(process.env.FAKE_LOG as string, `queue ${who} ${process.argv.slice(2).join(' ')}\\n`)\n")
    const py = join(c.tmp, 'queue.py')
    writeFileSync(py, 'import os, sys\nopen(os.environ["FAKE_LOG"], "a").write("queue py " + " ".join(sys.argv[1:]) + "\\n")\n')
    const sh = join(c.tmp, 'queue-old')
    writeFileSync(sh, 'echo "queue sh $*" >> "$FAKE_LOG"\n')
    for (const [script, label] of [
      [ts, 'ts'],
      [py, 'py'],
      [sh, 'sh'],
    ]) {
      c.reset()
      const r = await c.wrap(['--no-finish', '449'], { MERGE_QUEUE: script })
      assert.equal(r.code, 0, `${script}\n${both(r)}`)
      assert.deepEqual(await c.lines('queue'), [`queue ${label} 449`], script)
    }
  })
})

describe('merge-with-finish queue 절', { skip: !HAS_BASH && 'bash 가 필요하다', concurrency: 4 }, () => {
  test('queue 절이 명령줄에 없는 머지 큐 옵션을 채운다', async (t) => {
    const c = setup(t)
    c.writeConfig({
      finish: {},
      queue: { required: ['ci', 'lint'], verify_merged_when: 'code', docs_glob: ['docs/*', '*.md'], method: 'squash' },
    })
    const r = await c.wrap(['--repo', c.tmp, '--no-finish', '449'])
    assert.equal(r.code, 0, both(r))
    const [line] = await c.lines('queue')
    for (const part of ['--required-check ci --required-check lint', '--verify-merged-when code', '--docs-glob docs/*,*.md', '--method squash']) {
      has(line, part)
    }
    assert.ok(line.endsWith(`--repo ${c.tmp} 449`), line)
  })

  test('옛 skipped_is_missing 설정을 머지 큐에 넘기지 않는다', async (t) => {
    const c = setup(t)
    c.writeConfig({ queue: { skipped_is_missing: true } })
    const r = await c.wrap(['--repo', c.tmp, '--no-finish', '449'])
    assert.equal(r.code, 0, both(r))
    const [line] = await c.lines('queue')
    lacks(line, '--skipped-is-missing')
  })

  test('명령줄이 queue 절보다 우선한다', async (t) => {
    const c = setup(t)
    c.writeConfig({ queue: { required: 'ci', method: 'squash' } })
    await c.wrap(['--repo', c.tmp, '--no-finish', '--method', 'merge', '449'])
    const [line] = await c.lines('queue')
    has(line, '--required ci')
    lacks(line, 'squash')
  })

  test('update_docs_on_overlap 를 켜고 끈다', async (t) => {
    const c = setup(t)
    c.writeConfig({ queue: { required: 'ci', docs_glob: ['docs/*', '*.md'], update_docs_on_overlap: true } })
    const r = await c.wrap(['--repo', c.tmp, '--no-finish', '449'])
    assert.equal(r.code, 0, both(r))
    has((await c.lines('queue'))[0], '--update-docs-on-overlap')
    c.reset()
    c.writeConfig({ queue: { update_docs_on_overlap: false } })
    await c.wrap(['--repo', c.tmp, '--no-finish', '449'])
    lacks((await c.lines('queue'))[0], '--update-docs-on-overlap')
  })

  test('겹침 판정 옵션을 넘긴다', async (t) => {
    const c = setup(t)
    c.writeConfig({ queue: { require_up_to_date: true, up_to_date_when: 'overlap', unit_prefix: 'apps/', shared_paths: ['^apps/common/', '^build\\.gradle$'], required: 'ci' } })
    const r = await c.wrap(['--repo', c.tmp, '--no-finish', '449'])
    assert.equal(r.code, 0, both(r))
    let [line] = await c.lines('queue')
    for (const part of ['--require-up-to-date', '--up-to-date-when overlap', '--unit-prefix apps/', '--shared-paths ^apps/common/|^build\\.gradle$']) has(line, part)
    c.reset()
    c.writeConfig({ queue: { shared_paths: '^lib/', require_up_to_date: false } })
    await c.wrap(['--repo', c.tmp, '--no-finish', '449'])
    ;[line] = await c.lines('queue')
    has(line, '--shared-paths ^lib/')
    lacks(line, '--require-up-to-date')
  })

  test('unit_groups 는 묶음마다 --unit-group 이 되고 명령줄의 --unit-group 이 대신한다', async (t) => {
    const c = setup(t)
    c.writeConfig({
      queue: {
        unit_groups: [
          ['web', 'bff'],
          ['a', 'b', 'c'],
        ],
      },
    })
    await c.wrap(['--repo', c.tmp, '--no-finish', '449'])
    has((await c.lines('queue'))[0], '--unit-group web,bff --unit-group a,b,c')
    c.reset()
    await c.wrap(['--repo', c.tmp, '--no-finish', '--unit-group', 'x,y', '449'])
    const [line] = await c.lines('queue')
    has(line, '--unit-group x,y')
    lacks(line, 'web')
  })

  test('체크 확인 간격의 수는 같은 이름의 옵션이 되고 명령줄 값이 우선한다', async (t) => {
    const c = setup(t)
    c.writeConfig({ queue: { poll_min_sec: 30, poll_max_sec: 120, ci_expected_sec: 600 } })
    await c.wrap(['--repo', c.tmp, '--no-finish', '449'])
    has((await c.lines('queue'))[0], '--poll-min-sec 30 --poll-max-sec 120 --ci-expected-sec 600')
    c.reset()
    await c.wrap(['--repo', c.tmp, '--no-finish', '--poll-min-sec', '45', '449'])
    const [line] = await c.lines('queue')
    has(line, '--poll-min-sec 45')
    lacks(line, '--poll-min-sec 30')
  })

  test('명령줄 겹침 옵션이 queue 절보다 우선한다', async (t) => {
    const c = setup(t)
    c.writeConfig({ queue: { up_to_date_when: 'overlap', unit_prefix: 'apps/' } })
    await c.wrap(['--repo', c.tmp, '--no-finish', '--up-to-date-when', 'always', '449'])
    const [line] = await c.lines('queue')
    has(line, '--up-to-date-when always')
    lacks(line, 'overlap')
    has(line, '--unit-prefix apps/')
  })

  test('sweep_args 는 항목마다 --sweep-arg 가 되고 명령줄의 --sweep-arg 가 대신한다', async (t) => {
    const c = setup(t)
    c.writeConfig({ queue: { sweep_args: ['--run', 'run_x', '--specs-dir', '.orch/specs'] } })
    await c.wrap(['--repo', c.tmp, '--no-finish', '449'])
    has((await c.lines('queue'))[0], '--sweep-arg --run --sweep-arg run_x --sweep-arg --specs-dir --sweep-arg .orch/specs')
    c.reset()
    c.writeConfig({ queue: { sweep_args: ['--run', 'run_x'] } })
    await c.wrap(['--repo', c.tmp, '--no-finish', '--sweep-arg', '--kill-holders', '449'])
    const [line] = await c.lines('queue')
    has(line, '--sweep-arg --kill-holders')
    lacks(line, 'run_x')
  })

  test('queue 절의 값이 틀리면 아무것도 걸기 전에 사용법 오류다', async (t) => {
    const c = setup(t)
    const bad: unknown[] = [
      { sweep_args: '--run' },
      { sweep_args: [1] },
      { sweep_args: [''] },
      { up_to_date_when: '' },
      { shared_paths: [] },
      { require_up_to_date: 'yes' },
      { unit_groups: [] },
      { poll_min_sec: '30' },
      { poll_max_sec: 0 },
      { ci_expected_sec: 1.5 },
      { unit_groups: ['web,bff'] },
      { unit_groups: [['web']] },
      { unit_groups: [['a,b', 'c']] },
      { verify: 'x' },
      { method: 3 },
      { required: '' },
      [],
    ]
    for (const queue of bad) {
      c.writeConfig({ queue } as Json)
      const r = await c.wrap(['--repo', c.tmp, '449'])
      assert.equal(r.code, 2, `${JSON.stringify(queue)}: ${both(r)}`)
      assert.equal(existsSync(c.logFile), false, JSON.stringify(queue))
    }
  })

  test('--finish-config 가 읽을 파일을 정한다', async (t) => {
    const c = setup(t)
    const other = join(c.tmp, 'other.json')
    writeFileSync(other, JSON.stringify({ queue: { method: 'rebase' } }))
    c.writeConfig({ queue: { method: 'squash' } })
    await c.wrap(['--repo', c.tmp, '--no-finish', '--finish-config', other, '449'])
    has((await c.lines('queue'))[0], '--method rebase')
  })

  test('.omc 가 없는 저장소는 .orch/config.json 을 읽고 마무리 출력을 .orch/queue 에 둔다', async (t) => {
    const c = setup(t)
    const repo = join(c.tmp, 'repo')
    assert.equal(spawnSync('git', ['init', '-q', repo]).status, 0)
    mkdirSync(join(repo, '.orch'))
    writeFileSync(join(repo, '.orch', 'config.json'), JSON.stringify({ queue: { required: ['ci'] } }))
    const r = await c.wrap(['--repo', repo, '449!'], {}, { logDir: false })
    assert.equal(r.code, 0, both(r))
    const [line] = await c.lines('queue')
    has(line, '--required-check ci')
    assert.equal(existsSync(join(repo, '.orch', 'queue', 'finish-449.out')), true)
    assert.ok(
      readFileSync(join(repo, '.git', 'info', 'exclude'), 'utf8')
        .split('\n')
        .includes('/.orch/'),
    )
    assert.equal(existsSync(join(repo, '.omc')), false)
  })

  test('옛 구조가 남아 있으면 --finish-config 를 주지 않는 한 머지 큐를 걸지 않는다', async (t) => {
    const c = setup(t)
    mkdirSync(join(c.tmp, '.claude'))
    const old = join(c.tmp, '.claude', 'orch-finish.json')
    writeFileSync(old, JSON.stringify({ queue: { before: './backup.sh' } }))
    let r = await c.wrap(['--repo', c.tmp, '449'])
    assert.equal(r.code, 2, both(r))
    has(r.stderr, 'doctor migrate')
    assert.equal(existsSync(c.logFile), false)
    r = await c.wrap(['--repo', c.tmp, '--finish-config', old, '--no-finish', '449'])
    assert.equal(r.code, 2, both(r))
    has(r.stderr, 'queue.before')
    has(r.stderr, 'doctor migrate')
  })

  test('삭제한 finish.complete_cmd 가 있으면 마무리도 머지 큐도 걸지 않고 2 로 끝난다', async (t) => {
    const c = setup(t)
    c.writeConfig({ finish: { complete_cmd: 'task-cli complete {number}', task_pattern: '(PROJ-[0-9]+)' } })
    const r = await c.wrap(['--repo', c.tmp, '449!'])
    assert.equal(r.code, 2, both(r))
    has(r.stderr, 'finish.complete_cmd')
    has(r.stderr, 'doctor migrate')
    await sleep(300)
    assert.equal(existsSync(c.logFile), false)
    assert.equal(existsSync(c.logs), false)
  })

  test('--no-finish 이어도 삭제한 finish.complete_cmd 가 있으면 머지 큐를 걸지 않는다', async (t) => {
    const c = setup(t)
    hook(c.tmp, 'after-deploy')
    c.writeConfig({ finish: { complete_cmd: 'task-cli complete {number}', task_pattern: '(PROJ-[0-9]+)' } })
    const r = await c.wrap(['--repo', c.tmp, '--no-finish', '449!'])
    assert.equal(r.code, 2, both(r))
    has(r.stderr, 'finish.complete_cmd')
    has(r.stderr, 'doctor migrate')
    await sleep(300)
    assert.deepEqual(await c.lines('finish ', 0), [])
  })

  test('hooks.timeouts.after-deploy 가 틀리면 마무리도 머지 큐도 걸지 않고 2 로 끝난다', async (t) => {
    const c = setup(t)
    hook(c.tmp, 'after-deploy')
    c.writeConfig({ hooks: { timeouts: { 'after-deploy': 'long' } } })
    const r = await c.wrap(['--repo', c.tmp, '449!'])
    assert.equal(r.code, 2, both(r))
    has(r.stderr, 'hooks.timeouts.after-deploy 는 양수(초)여야 한다')
    lacks(r.stdout, '마무리 시작')
    await sleep(300)
    assert.equal(existsSync(c.logFile), false, '머지 큐도 마무리도 돌면 안 된다')
  })

  test('삭제한 --complete-cmd 를 --finish-arg 로 넘기면 사용법 오류다', async (t) => {
    const c = setup(t)
    for (const given of [['--finish-arg=--complete-cmd', '--finish-arg', 'task-cli complete {number}'], ['--finish-arg=--complete-cmd=task-cli complete {number}']]) {
      const r = await c.wrap(['--repo', c.tmp, ...given, '449!'])
      assert.equal(r.code, 2, `${given.join(' ')}\n${both(r)}`)
      has(r.stderr, '--complete-cmd')
    }
    await sleep(300)
    assert.equal(existsSync(c.logFile), false, '사용법 오류에서는 머지 큐도 마무리도 돌면 안 된다')
  })

  test('삭제한 큐 옵션은 마무리와 머지 큐를 시작하기 전에 거부한다', async (t) => {
    const c = setup(t)
    for (const option of ['--before', '--verify-merged', '--after-merged']) {
      const r = await c.wrap(['--repo', c.tmp, option, 'true', '449!'])
      assert.equal(r.code, 2, `${option}\n${both(r)}`)
      has(r.stderr, option)
      has(r.stderr, 'hooks/')
      lacks(r.stdout, '마무리 시작')
      assert.equal(existsSync(c.logFile), false, `${option}: 머지 큐나 마무리를 실행하면 안 된다`)
    }
  })
})

describe('merge-with-finish 보드 항목', { skip: !HAS_BASH && 'bash 가 필요하다', concurrency: 4 }, () => {
  test('보드 항목은 마무리가 찾으므로 --board-item 이 없으면 --board-id 를 넘기지 않는다', async (t) => {
    const c = setup(t)
    c.writeBoard([{ id: 'task-a', pr: '492' }])
    const r = await c.wrap(['--repo', c.tmp, '492!', '493'])
    assert.equal(r.code, 0, both(r))
    const by = await c.finishes(2)
    lacks(by['492'], '--board-id')
    lacks(by['493'], '--board-id')
  })

  test('--board-item 은 표시와 상관없이 그 PR 의 마무리에 --board-id 로 넘긴다', async (t) => {
    const c = setup(t)
    c.writeBoard([{ id: 'found', pr: '492' }])
    await c.wrap(['--repo', c.tmp, '--board-item', '492=explicit', '492', '493'])
    const by = await c.finishes(2)
    has(by['492'], '--board-id explicit')
    lacks(by['493'], '--board-id')
  })
})

describe('merge-with-finish --run', { skip: !HAS_BASH && 'bash 가 필요하다', concurrency: 4 }, () => {
  test('--run 은 마무리와 머지 큐의 정리 단계에 간다', async (t) => {
    const c = setup(t)
    const r = await c.wrap(['--run', 'run_x', '--repo', c.tmp, '449'])
    assert.equal(r.code, 0, both(r))
    has((await c.lines('queue'))[0], '--sweep-arg --run --sweep-arg run_x')
    has((await c.finishes(1))['449'], '--run run_x')
    lacks(r.stderr, '정리 단계가 Run 으로 한정되지 않는다')
  })

  test('--run=값 도 같은 옵션이다', async (t) => {
    const c = setup(t)
    await c.wrap(['--run=run_z', '--no-finish', '449'])
    has((await c.lines('queue'))[0], '--sweep-arg --run --sweep-arg run_z')
  })

  test('정리 인자에 이미 --run 이 있으면 두 번 넘기지 않는다', async (t) => {
    const c = setup(t)
    await c.wrap(['--run', 'run_x', '--no-finish', '--sweep-arg', '--run', '--sweep-arg', 'run_x', '449'])
    const [line] = await c.lines('queue')
    assert.equal(count(line, '--sweep-arg --run'), 1, line)
    c.reset()
    c.writeConfig({ queue: { sweep_args: ['--run', 'run_x'] } })
    await c.wrap(['--run', 'run_x', '--no-finish', '449'])
    assert.equal(count((await c.lines('queue'))[0], '--sweep-arg --run'), 1)
  })

  test('--finish-arg 로만 준 --run 도 정리 단계에 간다', async (t) => {
    const c = setup(t)
    const r = await c.wrap(['--finish-arg=--run', '--finish-arg', 'run_1', '--repo', c.tmp, '449'])
    assert.equal(r.code, 0, both(r))
    const [line] = await c.lines('queue')
    has(line, '--sweep-arg --run --sweep-arg run_1')
    assert.equal(count(line, '--sweep-arg --run'), 1)
    lacks(r.stderr, '정리 단계가 Run 으로 한정되지 않는다')
    assert.equal(count((await c.finishes(1))['449'], '--run run_1'), 1)
  })

  test('Run 이 없으면 머지 큐 인자는 그대로이고 경고 한 줄을 낸다', async (t) => {
    const c = setup(t)
    const r = await c.wrap(['--repo', c.tmp, '--no-finish', '449'])
    assert.equal(r.code, 0, both(r))
    assert.deepEqual(await c.lines('queue'), [`queue --repo ${c.tmp} 449`])
    assert.equal(count(r.stderr, '경고: 정리 단계가 Run 으로 한정되지 않는다'), 1, both(r))
  })

  test('명령줄에 Run 이 없으면 finish.run 을 정리 단계와 마무리 명령줄에 넘긴다', async (t) => {
    const c = setup(t)
    c.writeConfig({ finish: { run: 'run_cfg' }, queue: { sweep_args: ['--close-own-taken-over'] } })
    const r = await c.wrap(['--repo', c.tmp, '449'])
    assert.equal(r.code, 0, both(r))
    const [line] = await c.lines('queue')
    has(line, '--sweep-arg --run --sweep-arg run_cfg')
    has(line, '--sweep-arg --close-own-taken-over')
    lacks(r.stderr, '경고:')
    assert.equal(count((await c.finishes(1))['449'], '--run run_cfg'), 1)
  })

  test('명령줄의 Run 이 finish.run 보다 우선하고 마무리 명령줄에는 한 번만 간다', async (t) => {
    const c = setup(t)
    c.writeConfig({ finish: { run: 'run_cfg' } })
    const r = await c.wrap(['--run', 'run_cli', '--repo', c.tmp, '449'])
    assert.equal(r.code, 0, both(r))
    const [line] = await c.lines('queue')
    has(line, '--sweep-arg --run --sweep-arg run_cli')
    lacks(line, 'run_cfg')
    const finish = (await c.finishes(1))['449']
    assert.equal(count(finish, '--run '), 1, finish)
    has(finish, '--run run_cli')
  })

  test('--run=값 꼴로 준 마무리 인자나 정리 인자의 Run 이 있으면 finish.run 을 마무리 명령줄에 더하지 않는다', async (t) => {
    const c = setup(t)
    c.writeConfig({ finish: { run: 'run_cfg' } })
    const r = await c.wrap(['--repo', c.tmp, '--no-sweep', '--finish-arg=--run=run_cli', '449'])
    assert.equal(r.code, 0, both(r))
    const finish = (await c.finishes(1))['449']
    has(finish, '--run=run_cli')
    lacks(finish, 'run_cfg')
    c.reset()
    c.writeConfig({ finish: { run: 'run_cfg' } })
    const swept = await c.wrap(['--repo', c.tmp, '--sweep-arg', '--run=run_sweep', '449'])
    assert.equal(swept.code, 0, both(swept))
    lacks((await c.finishes(1))['449'], 'run_cfg')
  })

  // 정리 인자의 Run 을 마무리에 넘기면 마무리가 스스로 읽는 finish.run 과 다른 Run 을 쓰게 되는 동작 변경이다
  test('정리 인자로만 준 Run 은 finish.run 이 있어도 마무리 명령줄에 넘기지 않는다', async (t) => {
    const c = setup(t)
    c.writeConfig({ finish: { run: 'run_cfg' } })
    const r = await c.wrap(['--repo', c.tmp, '--sweep-arg', '--run', '--sweep-arg', 'run_sweep', '449'])
    assert.equal(r.code, 0, both(r))
    const [line] = await c.lines('queue')
    assert.equal(count(line, '--sweep-arg --run'), 1, line)
    has(line, '--sweep-arg --run --sweep-arg run_sweep')
    lacks((await c.finishes(1))['449'], '--run')
  })

  // 2026-11-02: queue.sweep_args 에 --close-own-taken-over 만 둔 저장소에서 --run 없이 건 큐의 정리가 사용법 오류로 끝났다
  test('Run 을 어디서도 모르면 Run 이 있어야 하는 정리 옵션을 빼고 경고한다', async (t) => {
    const c = setup(t)
    c.writeConfig({ queue: { sweep_args: ['--close-own-taken-over', '--kill-holders'] } })
    const r = await c.wrap(['--repo', c.tmp, '--no-finish', '449'])
    assert.equal(r.code, 0, both(r))
    assert.deepEqual(await c.lines('queue'), [`queue --sweep-arg --kill-holders --repo ${c.tmp} 449`])
    assert.equal(count(r.stderr, '경고: Run 을 몰라 정리 단계에서 --close-own-taken-over 를 뺀다'), 1, both(r))
  })

  test('finish.run 이 문자열이 아니면 아무것도 걸기 전에 사용법 오류다', async (t) => {
    const c = setup(t)
    c.writeConfig({ finish: { run: 3 } })
    const r = await c.wrap(['--repo', c.tmp, '449'])
    assert.equal(r.code, 2, both(r))
    has(r.stderr, '설정 파일의 finish.run 는 문자열이어야 한다')
    assert.equal(existsSync(c.logFile), false)
  })

  test('--no-sweep 이면 경고하지 않는다', async (t) => {
    const c = setup(t)
    const r = await c.wrap(['--no-sweep', '--no-finish', '449'])
    assert.equal(r.code, 0, both(r))
    lacks(r.stderr, '한정되지 않는다')
  })

  test('Run 값이 서로 다르면 사용법 오류다', async (t) => {
    const c = setup(t)
    for (const argv of [
      ['--run', 'a', '--finish-arg=--run', '--finish-arg', 'b', '449'],
      ['--run', 'a', '--sweep-arg', '--run', '--sweep-arg', 'b', '449'],
      ['--finish-arg=--run', '--finish-arg', 'a', '--sweep-arg', '--run', '--sweep-arg', 'b', '449'],
    ]) {
      const r = await c.wrap(['--repo', c.tmp, ...argv])
      assert.equal(r.code, 2, `${argv.join(' ')}: ${both(r)}`)
      assert.equal(existsSync(c.logFile), false)
    }
  })
})

// 진짜 merge_queue.ts 를 가짜 git 으로 돌린다. 옛 칸이 머지 큐의 이벤트로 이어지는지 본다. 설정 오류로 GitHub 에 닿기 전에 끝나 gh 는 두지 않는다
describe('merge-with-finish 와 머지 큐 이벤트', { skip: !HAS_TOOLS && 'bash 가 필요하다', concurrency: 4 }, () => {
  let bindir = ''
  before(() => {
    bindir = mkdtempSync(join(tmpdir(), 'merge-with-finish-bin-'))
    writeNodeBin(bindir, 'git', FAKE_GIT)
  })
  after(() => rmSync(bindir, { recursive: true, force: true }))

  function realQueue(c: Ctx): NodeJS.ProcessEnv {
    const sweep = join(c.tmp, 'sweep.py')
    writeFileSync(sweep, 'pass\n')
    const pr = {
      state: 'OPEN',
      statusCheckRollup: [{ status: 'COMPLETED', conclusion: 'SUCCESS' }],
      mergeable: 'MERGEABLE',
      url: 'https://git.example.com/owner/repo/pull/1',
      headRefName: 'feat',
      baseRefName: 'main',
      headRefOid: 'abc',
      isCrossRepository: false,
    }
    writeFileSync(join(c.tmp, 'state.json'), JSON.stringify({ '1': pr }))
    const env: NodeJS.ProcessEnv = {
      ...c.env,
      PATH: `${bindir}:${process.env.PATH}`,
      FAKE_STATE: join(c.tmp, 'state.json'),
      FAKE_REMOTE_HEAD: 'abc',
      MERGE_QUEUE_SLEEP_SCALE: '0',
      CLEANUP_SWEEP: sweep,
    }
    delete env.MERGE_QUEUE
    delete env.GH
    return env
  }

  test('삭제한 queue.before 가 있으면 2 로 끝나고 머지하지 않는다', async (t) => {
    const c = setup(t)
    const env = realQueue(c)
    c.writeConfig({ queue: { before: 'true' } })
    hook(c.tmp, 'before-merge')
    const r = await spawnDone([...NODE, '--repo', c.tmp, '--no-finish', '--threads-cmd', 'echo 0', '1'], { cwd: c.tmp, env })
    assert.equal(r.code, 2, both(r))
    has(r.stderr, 'queue.before')
    has(r.stderr, 'doctor migrate')
    lacks(readFileSync(c.logFile, 'utf8'), 'pr merge')
  })

  test('삭제한 queue.after_merged 가 있으면 머지 큐를 걸지 않는다', async (t) => {
    const c = setup(t)
    const env = realQueue(c)
    const seen = join(c.tmp, 'after.txt')
    c.writeConfig({ queue: { after_merged: `echo "$MERGED_PRS" > ${seen}` } })
    const r = await spawnDone([...NODE, '--repo', c.tmp, '--no-finish', '--threads-cmd', 'echo 0', '1'], { cwd: c.tmp, env })
    assert.equal(r.code, 2, both(r))
    has(r.stderr, 'queue.after_merged')
    has(r.stderr, 'doctor migrate')
    assert.equal(existsSync(seen), false)
    lacks(readFileSync(c.logFile, 'utf8'), 'pr merge 1')
  })
})

describe('짧은 출력', () => {
  test('FINISH-STARTED 와 머지 큐의 줄만 내고, 머지 큐에만 신호를 넘기고 마무리에는 넘기지 않는다', async (t) => {
    const c = setup(t)
    writeFileSync(join(c.tmp, 'queue.sh'), 'echo "queue out=${ORCH_OUTPUT:-}" >> "$FAKE_LOG"\necho QUEUE-DONE\n')
    writeFileSync(join(c.tmp, 'finish.py'), FAKE_FINISH + 'open(os.environ["FAKE_LOG"], "a").write("finish-out=" + os.environ.get("ORCH_OUTPUT", "") + "\\n")\n')
    const r = await c.wrap(['--repo', c.tmp, '12'], { ORCH_OUTPUT: 'short' })
    assert.equal(r.code, 0, both(r))
    assert.deepEqual(r.stdout.trim().split('\n'), [`FINISH-STARTED 12 ${join(c.logs, 'finish-12.out')}`, 'QUEUE-DONE'])
    assert.deepEqual(await c.lines('queue out='), ['queue out=short'])
    assert.deepEqual(await c.lines('finish-out='), ['finish-out='])
  })

  test('신호가 없으면 마무리 시작 줄이고 머지 큐에도 신호가 없다', async (t) => {
    const c = setup(t)
    writeFileSync(join(c.tmp, 'queue.sh'), 'echo "queue out=${ORCH_OUTPUT:-}" >> "$FAKE_LOG"\n')
    const r = await c.wrap(['--repo', c.tmp, '12'])
    assert.match(r.stdout, /^마무리 시작: PR 12 /m)
    assert.deepEqual(await c.lines('queue out='), ['queue out='])
  })
})

// 같은 PR 의 머지 큐는 실행권을 쥔 한 곳만 돈다(lib/queue/pr-claim.ts, docs/features/queue-dedupe/design.md).
// 가짜 머지 큐(slow-queue.ts)는 인자를 적고 FAKE_QUEUE_GATE 파일이 생길 때까지 돈다. 앞 큐가 도는 동안의 두 번째 호출을 본다
const SLOW_QUEUE = `import fs from 'node:fs'
import { setTimeout as sleep } from 'node:timers/promises'
fs.appendFileSync(process.env.FAKE_LOG!, 'queue ' + process.argv.slice(2).join(' ') + '\\n')
const deadline = Date.now() + 30000
while (!fs.existsSync(process.env.FAKE_QUEUE_GATE!) && Date.now() < deadline) await sleep(20)
console.log('QUEUE-DONE')
`
const MERGE_QUEUE = fileURLToPath(new URL('./merge_queue.ts', import.meta.url))
const CLAIM_HOLDER = fileURLToPath(new URL('../../tests/fixtures/claim-holder.ts', import.meta.url))

describe('같은 PR 의 머지 큐 중복 막기', { skip: !HAS_BASH && 'bash 가 필요하다' }, () => {
  type Slow = Ctx & { gate: string; slowEnv: Record<string, string>; claims: string; open: () => void; start: (args: string[]) => { child: ChildProcess; done: Promise<Done> } }

  function slow(t: TestContext): Slow {
    const c = setup(t)
    const queue = join(c.tmp, 'slow-queue.ts')
    writeFileSync(queue, SLOW_QUEUE)
    const gate = join(c.tmp, 'gate')
    const slowEnv = { MERGE_QUEUE: queue, FAKE_QUEUE_GATE: gate }
    // 끝날 때도 한 번 부른다. 임시 폴더를 먼저 지웠으면 가짜 큐는 이미 죽인 뒤다
    const open = () => {
      try {
        writeFileSync(gate, '')
      } catch {
        /* 폴더를 지웠다 */
      }
    }
    t.after(open)
    return {
      ...c,
      gate,
      slowEnv,
      claims: join(c.tmp, '.orch', 'state', 'pr-claims'),
      open,
      // pid 가 필요한 호출(신호, 죽이기)은 자식 핸들을 함께 낸다
      start: (args) => {
        const child = spawn(NODE[0], [...NODE.slice(1), '--finish-log-dir', c.logs, ...args], { cwd: c.tmp, env: { ...c.env, ...slowEnv }, stdio: ['ignore', 'pipe', 'pipe'] })
        t.after(() => child.kill('SIGKILL'))
        let stdout = ''
        let stderr = ''
        child.stdout!.on('data', (chunk) => {
          stdout += chunk
        })
        child.stderr!.on('data', (chunk) => {
          stderr += chunk
        })
        return { child, done: once(child, 'close').then(([code]) => ({ code: code as number | null, stdout, stderr })) }
      },
    }
  }

  // 2026-11-20 의 순서: 상주 루프의 자동 머지가 건 큐가 도는 동안 코디네이터가 같은 PR 을 다시 걸었다
  test('앞 큐가 도는 동안 같은 PR 을 다시 걸면 QUEUE-DUP 과 진행 중인 쪽을 알리고 4 로 끝난다. 마무리도 머지 큐도 걸지 않는다', async (t) => {
    const c = slow(t)
    const first = c.start(['--run', 'run_loop', '1'])
    assert.equal((await c.lines('queue ')).length, 1)
    await c.finishes(1)
    const second = await c.wrap(['--run', 'run_me', '1'], c.slowEnv)
    assert.equal(second.code, 4, both(second))
    assert.match(second.stdout, new RegExp(`^QUEUE-DUP 1 이미 진행 중이다: pid ${first.child.pid} \\S+ queue merge run=run_loop$`, 'm'))
    lacks(second.stdout, '마무리')
    c.open()
    assert.equal((await first.done).code, 0)
    assert.equal((await c.lines('queue ')).length, 1)
    assert.equal((await c.lines('finish ')).length, 1)
    // 앞 큐가 끝나면 실행권을 놓아 다시 걸 수 있다
    assert.deepEqual(
      readdirSync(c.claims).filter((name) => !name.includes('.dead-')),
      [],
    )
    const third = await c.wrap(['--no-finish', '1'], c.slowEnv)
    assert.equal(third.code, 0, both(third))
  })

  test('짧은 출력(orch queue merge)에서도 QUEUE-DUP 줄이 나온다', async (t) => {
    const c = slow(t)
    c.start(['1'])
    await c.lines('queue ')
    const second = await c.wrap(['1'], { ...c.slowEnv, ORCH_OUTPUT: 'short' })
    assert.equal(second.code, 4, both(second))
    assert.match(second.stdout, /^QUEUE-DUP 1 이미 진행 중이다: pid \d+ /m)
  })

  // PR 558 리뷰: 두 호출이 겹치면 둘 다 기록이 없는 것을 보고 각자 마무리를 띄웠다.
  // 인자 순서가 달라도 낮은 번호부터 잡으므로 하나씩 잡고 둘 다 물러나지 않는다
  test('같은 PR 을 동시에 걸면 한쪽만 마무리와 머지 큐를 걸고 다른 쪽은 QUEUE-DUP 으로 끝난다', async (t) => {
    const c = slow(t)
    const both2 = [c.start(['1', '2']), c.start(['2', '1'])]
    const loser = await Promise.race(both2.map((one) => one.done))
    assert.equal(loser.code, 4, both(loser))
    assert.match(loser.stdout, /^QUEUE-DUP [12] 이미 진행 중이다/m)
    lacks(loser.stdout, '마무리 시작')
    c.open()
    const codes = (await Promise.all(both2.map((one) => one.done))).map((r) => r.code).sort()
    assert.deepEqual(codes, [0, 4])
    assert.equal((await c.lines('queue ')).length, 1)
    assert.equal((await c.lines('finish ', 2)).length, 2)
  })

  test('인자의 PR 가운데 하나만 다른 큐가 맡았어도 아무것도 걸지 않고, 잡았던 실행권을 놓는다', async (t) => {
    const c = slow(t)
    c.start(['2'])
    await c.lines('queue ')
    const refused = await c.wrap(['1', '2', '3'], c.slowEnv)
    assert.equal(refused.code, 4, both(refused))
    assert.equal(count(refused.stdout, 'QUEUE-DUP'), 1)
    has(refused.stdout, 'QUEUE-DUP 2 ')
    assert.deepEqual(
      readdirSync(c.claims).filter((name) => !name.includes('.dead-')),
      ['queue-2'],
    )
    assert.equal((await c.lines('finish ')).length, 1)
  })

  // PR 558 리뷰: 맡은 PR 을 확인하지 못했는데 그대로 큐를 걸었다
  test('쥔 쪽이 살아 있는지 읽지 못하면 QUEUE-CLAIM-FAIL 과 1 로 끝나고 아무것도 걸지 않는다', async (t) => {
    const c = slow(t)
    const first = c.start(['1'])
    await c.lines('queue ')
    await c.finishes(1)
    const ps = join(c.tmp, 'ps')
    writeFileSync(ps, '#!/bin/sh\nfor a in "$@"; do [ "$a" = "$FAIL_PID" ] && exit 1; done\nexec ps "$@"\n')
    chmodSync(ps, 0o755)
    const r = await c.wrap(['1'], { ...c.slowEnv, PS: ps, FAIL_PID: String(first.child.pid) })
    assert.equal(r.code, 1, both(r))
    has(r.stdout, 'QUEUE-CLAIM-FAIL ')
    lacks(r.stdout, '마무리')
    assert.equal((await c.lines('queue ')).length, 1)
    assert.equal(JSON.parse(readFileSync(join(c.claims, 'queue-1', 'owner'), 'utf8')).pid, first.child.pid)
  })

  // PR 558 리뷰: 잠금을 쥔 프로세스가 도중에 종료된 상태를 다음 호출이 회수하지 못했다
  test('큐를 건 프로세스가 죽으면 남은 실행권을 다음 호출이 회수해 건다', async (t) => {
    const c = slow(t)
    const first = c.start(['--no-finish', '1'])
    await c.lines('queue ')
    // 자식 머지 큐가 출력을 물려받아 살아 있으므로 close 가 아니라 exit 를 기다린다
    const exited = once(first.child, 'exit')
    first.child.kill('SIGKILL')
    await exited
    assert.deepEqual(readdirSync(c.claims), ['queue-1'])
    c.open()
    const r = await c.wrap(['--no-finish', '1'], c.slowEnv)
    assert.equal(r.code, 0, both(r))
    assert.equal((await c.lines('queue ', 2)).length, 2)
    // 회수한 죽은 실행권의 묘비만 남는다
    assert.deepEqual(
      readdirSync(c.claims).filter((name) => !name.includes('.dead-')),
      [],
    )
  })

  test('SIGTERM 을 받으면 자식 머지 큐를 끝낸 뒤 실행권을 놓고 끝난다', async (t) => {
    const c = slow(t)
    const first = c.start(['--no-finish', '1'])
    await c.lines('queue ')
    first.child.kill('SIGTERM')
    const ended = await first.done
    assert.equal(ended.code, 143, both(ended))
    lacks(ended.stdout, 'QUEUE-DONE')
    assert.deepEqual(
      readdirSync(c.claims).filter((name) => !name.includes('.dead-')),
      [],
    )
  })

  test('직접 부른 머지 큐(orch queue run)도 다른 큐가 맡은 PR 은 QUEUE-DUP 과 4 로 끝난다. 부모가 넘긴 실행권은 제 것으로 읽고, 보류로 뺀 PR 의 실행권은 놓는다', async (t) => {
    const c = setup(t)
    const holder = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', CLAIM_HOLDER, 'take', join(c.tmp, '.orch', 'state', 'pr-claims', 'queue-7'), 'queue merge run=run_a'], {
      stdio: ['pipe', 'pipe', 'inherit'],
    })
    t.after(() => holder.kill('SIGKILL'))
    let text = ''
    for await (const chunk of holder.stdout!) {
      text += chunk
      if (text.includes('\n')) break
    }
    const held = JSON.parse(text) as { pid: number; kind: string; claim: { token: string } }
    assert.equal(held.kind, 'taken', text)
    const env = { ...c.env, GH: '/usr/bin/false', MERGE_QUEUE_SLEEP_SCALE: '0', MERGE_QUEUE_GH_RETRIES: '1', MERGE_QUEUE_GH_RETRY_SECONDS: '0' }
    const queue = [process.execPath, '--disable-warning=ExperimentalWarning', MERGE_QUEUE, '--repo', c.tmp, '--no-sweep', '7']
    const refused = await spawnDone(queue, { cwd: c.tmp, env })
    assert.equal(refused.code, 4, both(refused))
    assert.match(refused.stdout, new RegExp(`^QUEUE-DUP 7 이미 진행 중이다: pid ${held.pid} \\S+ queue merge run=run_a$`, 'm'))
    const inherited = await spawnDone(queue, { cwd: c.tmp, env: { ...env, ORCH_QUEUE_CLAIM_TOKEN: held.claim.token } })
    lacks(inherited.stdout, 'QUEUE-DUP')
    assert.notEqual(inherited.code, 4, both(inherited))
    // PR 조회가 실패해 큐가 이 PR 을 보류로 뺐다. 뺀 PR 의 실행권은 쥔 프로세스가 살아 있어도 그 자리에서 놓아,
    // 보류가 풀린 뒤 다시 건 호출이 QUEUE-DUP 으로 거절되지 않는다(독립 리뷰의 순서)
    has(inherited.stdout, 'STOP 7 ')
    assert.equal(existsSync(join(c.tmp, '.orch', 'state', 'pr-claims', 'queue-7')), false)
    const again = await spawnDone(queue, { cwd: c.tmp, env })
    lacks(again.stdout, 'QUEUE-DUP')
  })
})

// 도는 큐에 PR 을 넘기는 --join 과, 큐에 주는 넘김 폴더(queue/steps/join.ts)
describe('merge-with-finish 넘김', { skip: !HAS_BASH && 'bash 가 필요하다', concurrency: 4 }, () => {
  const HEAD = 'c'.repeat(40)
  // 머지 큐를 띄운 merge-with-finish 대신 살아 있는 프로세스 하나와 그 넘김 폴더를 둔다
  function host(c: Ctx, t: TestContext): { pid: number; dir: string } {
    const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'ignore' })
    t.after(() => child.kill('SIGKILL'))
    const dir = join(c.tmp, '.orch', 'state', 'queue-join', String(child.pid))
    mkdirSync(dir, { recursive: true })
    return { pid: child.pid as number, dir }
  }
  // 머지 큐가 불렸으면 남는 줄. 없음을 볼 때는 c.lines 처럼 5초를 기다리지 않는다
  const queued = (c: Ctx) =>
    existsSync(c.logFile)
      ? readFileSync(c.logFile, 'utf8')
          .split('\n')
          .filter((line) => line.startsWith('queue '))
      : []
  const join_ = (pid: number, ...rest: string[]) => ['--run', 'run_t', '--join', String(pid), '--join-head', HEAD, ...rest]

  test('머지 큐에 넘김 폴더를 주고 큐가 끝나면 지운다', async (t) => {
    const c = setup(t)
    const queue = join(c.tmp, 'queue.ts')
    writeFileSync(queue, `import fs from 'node:fs'; const dir = process.env.ORCH_QUEUE_JOIN_DIR ?? ''; fs.appendFileSync(process.env.FAKE_LOG, 'queue ' + dir + ' ' + fs.existsSync(dir) + '\\n')`)
    const r = await c.wrap(['--no-finish', '--no-sweep', '7'], { MERGE_QUEUE: queue })
    assert.equal(r.code, 0, both(r))
    const [line] = await c.lines('queue ')
    const [, dir, existed] = line.split(' ')
    assert.match(dir, /\.orch\/state\/queue-join\/\d+$/)
    assert.equal(existed, 'true')
    assert.equal(existsSync(dir), false)
  })

  test('--join 은 마무리를 걸고 넘김을 쓴 뒤 큐가 적은 결과로 끝나고 머지 큐를 새로 걸지 않는다', async (t) => {
    const c = setup(t)
    const { pid, dir } = host(c, t)
    const running = c.wrap(join_(pid, '5'), { ORCH_JOIN_POLL_MS: '50' })
    const file = join(dir, '5.json')
    const deadline = Date.now() + 10_000
    while (!existsSync(file) && Date.now() < deadline) await sleep(50)
    const entry = JSON.parse(readFileSync(file, 'utf8')) as Json
    assert.deepEqual([entry.pr, entry.item, entry.head, entry.run, entry.last, entry.status], [5, '5', HEAD, 'run_t', false, 'pending'])
    writeFileSync(file, JSON.stringify({ ...entry, status: 'merged' }))
    const r = await running
    assert.equal(r.code, 0, both(r))
    has(r.stdout, `JOIN-WAIT 5 pid ${pid}`)
    has(r.stdout, 'JOIN-MERGED 5')
    assert.ok((await c.finishes(1))['5'], '마무리가 걸리지 않았다')
    assert.deepEqual(queued(c), [])
  })

  test('큐가 받지 않았거나 넘길 큐가 없으면 JOIN-DECLINED 와 1 이다', async (t) => {
    const c = setup(t)
    const { pid, dir } = host(c, t)
    const running = c.wrap(join_(pid, '5'), { ORCH_JOIN_POLL_MS: '50' })
    const file = join(dir, '5.json')
    const deadline = Date.now() + 10_000
    while (!existsSync(file) && Date.now() < deadline) await sleep(50)
    const entry = JSON.parse(readFileSync(file, 'utf8')) as Json
    writeFileSync(file, JSON.stringify({ ...entry, status: 'declined', reason: '체크가 끝나지 않았다' }))
    const r = await running
    assert.equal(r.code, 1, both(r))
    has(r.stdout, 'JOIN-DECLINED 5 체크가 끝나지 않았다')

    rmSync(dir, { recursive: true, force: true })
    const gone = await c.wrap(join_(pid, '6'), { ORCH_JOIN_POLL_MS: '50' })
    assert.equal(gone.code, 1, both(gone))
    has(gone.stdout, `JOIN-DECLINED 6 넘길 큐(pid ${pid}) 가 돌지 않는다`)
  })

  test('도는 큐가 쥔 PR 을 넘기면 QUEUE-DUP 으로 아무것도 걸지 않는다', async (t) => {
    const c = setup(t)
    const { pid } = host(c, t)
    const queue = join(c.tmp, 'slow-queue.ts')
    writeFileSync(queue, `import fs from 'node:fs'; fs.appendFileSync(process.env.FAKE_LOG, 'queue started\\n'); setTimeout(() => {}, 3000)`)
    const first = c.wrap(['--no-finish', '--no-sweep', '5'], { MERGE_QUEUE: queue })
    await c.lines('queue started')
    const r = await c.wrap(join_(pid, '5'), { ORCH_JOIN_POLL_MS: '50' })
    assert.equal(r.code, 4, both(r))
    has(r.stdout, 'QUEUE-DUP 5 ')
    lacks(r.stdout, 'JOIN-WAIT')
    assert.equal((await first).code, 0)
  })

  test('--join 은 --join-head, --run, PR 하나가 함께 있어야 한다', async (t) => {
    const c = setup(t)
    for (const args of [
      ['--run', 'r', '--join', '1', '5'],
      ['--join', '1', '--join-head', HEAD, '5'],
      ['--run', 'r', '--join', '1', '--join-head', HEAD, '5', '6'],
      ['--join-head', HEAD, '5'],
    ]) {
      const r = await c.wrap(args)
      assert.equal(r.code, 2, both(r))
    }
    assert.deepEqual(queued(c), [])
  })
})
