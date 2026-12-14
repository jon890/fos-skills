#!/usr/bin/env node
// 분배 테스트(distribute*.spec.ts)가 자식 프로세스로 부르는 진입점. 테스트마다 다른 맥의 환경 변수(GitHub 상태, 가짜 orca, 머신 폴더)로 lib 를 부르려는 것이다.
//   tick <저장소> <Run> <지금 시각 ms>   상주 루프의 분배 단계처럼 relaySyncTick 과 distributeTick 을 한 번씩 돌리고 { notices, log } 를 낸다
//   relay <저장소> <Run> <지금 시각 ms> [offline]   relaySyncTick 만 돌린다. offline 이면 GitHub 에 닿지 않는 틱처럼 질문 전달 제목만 본다
//   issue <저장소> <항목>               lib/board/issues.ts 의 ensureIssueForDistribution 결과를 낸다
//   reserve <저장소 열쇠> <항목> <상한>  인스턴스 env-b 하나를 후보로 예약을 시도하고 고른 인스턴스 id 나 거절 이유 낱말을 낸다
// ORCA 가 가리키는 가짜 orca(handoff-fake-orca.ts 를 띄우는 감싸개)는 새 프로세스 없이 fakeOrca 로 평가한다. git 은 실제로 띄운다.
// GITHUB_ISSUES_STATE 가 있으면 GitHub 는 그 상태 파일의 메모리 모델(tests/fixtures/issues-github.ts)이다.
// 가짜 orca 를 실제로 띄우는 경계는 board-handoff.ts 를 띄우는 테스트(syncB, 되돌리기)가 본다.
import { resolve } from 'node:path'
import { distributeTick, relaySyncTick, reserveInstance } from '../../scripts/lib/distribution/distribute.ts'
import { ensureIssueForDistribution } from '../../scripts/lib/board/issues.ts'
import { runAsync, runProcess, withRun, withRunAsync } from '../../scripts/lib/proc.ts'
import type { RunOptions, RunResult } from '../../scripts/lib/proc.ts'
import { fakeOrca } from './handoff-fake-orca.ts'
import { withIssuesGitHub } from '../fixtures/issues-github.ts'

const ORCA = process.env.ORCA ? resolve(process.env.ORCA) : ''

function evalOrca(argv: string[], opts: RunOptions = {}): RunResult | null {
  if (!ORCA || resolve(argv[0]) !== ORCA) return null
  const env: NodeJS.ProcessEnv = { ...process.env }
  for (const [key, value] of Object.entries(opts.env ?? {})) {
    if (value === undefined) delete env[key]
    else env[key] = value
  }
  return { ...fakeOrca(argv.slice(1), env), timedOut: false }
}

async function main(argv: string[]): Promise<number> {
  const [mode, repo, a, b] = argv
  if (mode === 'tick') {
    const log: string[] = []
    const deps = { now: () => Number(b) }
    const notices = [
      ...(await relaySyncTick(repo, a, deps, (line) => {
        log.push(line)
      })),
      ...(await distributeTick(repo, a, deps, (line) => {
        log.push(line)
      })),
    ]
    process.stdout.write(JSON.stringify({ notices, log }) + '\n')
    return 0
  }
  if (mode === 'relay') {
    const log: string[] = []
    const notices = await relaySyncTick(repo, a, { now: () => Number(b), offline: argv[4] === 'offline' }, (line) => {
      log.push(line)
    })
    process.stdout.write(JSON.stringify({ notices, log }) + '\n')
    return 0
  }
  if (mode === 'issue') {
    process.stdout.write(JSON.stringify(await ensureIssueForDistribution(repo, a)) + '\n')
    return 0
  }
  if (mode === 'reserve') {
    const got = reserveInstance([{ id: 'env-b', max: Number(b) }], repo, a, Date.now())
    process.stdout.write(('instance' in got ? got.instance.id : got.reason) + '\n')
    return 0
  }
  process.stderr.write('사용법: distribute-driver.ts tick <저장소> <Run> <ms> | issue <저장소> <항목>\n')
  return 2
}

if (import.meta.main) {
  const argv = process.argv.slice(2)
  const state = process.env.GITHUB_ISSUES_STATE
  const run = () =>
    withRun(
      (cmd, opts) => evalOrca(cmd, opts) ?? runProcess(cmd, opts),
      () =>
        withRunAsync(
          async (cmd, opts) => evalOrca(cmd, opts) ?? runAsync(cmd, opts),
          () => main(argv),
        ),
    )
  process.exitCode = await (state ? withIssuesGitHub(state, run) : run())
}
