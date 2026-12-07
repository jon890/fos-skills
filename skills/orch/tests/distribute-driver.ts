#!/usr/bin/env node
// 분배 테스트(distribute*.spec.ts)가 자식 프로세스로 부르는 진입점. 테스트마다 다른 맥의 환경 변수(대역 gh, 가짜 orca, 머신 폴더)로 lib 를 부르려는 것이다.
//   tick <저장소> <Run> <지금 시각 ms>   lib/distribute.ts 의 distributeTick 을 한 번 돌리고 { notices, log } 를 낸다
//   issue <저장소> <항목>               lib/issues.ts 의 ensureIssueForDistribution 결과를 낸다
//   reserve <저장소 열쇠> <항목> <상한>  인스턴스 env-b 하나를 후보로 예약을 시도하고 고른 인스턴스 id 나 거절 이유 낱말을 낸다
import { distributeTick, reserveInstance } from '../scripts/lib/distribute.ts'
import { ensureIssueForDistribution } from '../scripts/lib/issues.ts'

async function main(argv: string[]): Promise<number> {
  const [mode, repo, a, b] = argv
  if (mode === 'tick') {
    const log: string[] = []
    const notices = await distributeTick(repo, a, { now: () => Number(b) }, (line) => { log.push(line) })
    process.stdout.write(JSON.stringify({ notices, log }) + '\n')
    return 0
  }
  if (mode === 'issue') {
    process.stdout.write(JSON.stringify(await ensureIssueForDistribution(repo, a)) + '\n')
    return 0
  }
  if (mode === 'reserve') {
    const got = reserveInstance([{ id: 'env-b', max: Number(b), unattended: false }], repo, a, true, Date.now())
    process.stdout.write(('instance' in got ? got.instance.id : got.reason) + '\n')
    return 0
  }
  process.stderr.write('사용법: distribute-driver.ts tick <저장소> <Run> <ms> | issue <저장소> <항목>\n')
  return 2
}

if (import.meta.main) process.exitCode = await main(process.argv.slice(2))
