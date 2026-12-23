#!/usr/bin/env node
// 이 맥이 다른 인스턴스로 넘겨 두고 끝나지 않은 기능을 인스턴스마다 보여 준다. 넘김 장부(lib/distribution/handoff-ledger.ts)와 머신 설정의 distribute 절을 읽기만 한다.
// 설계: docs/features/orch/instance-distribution/design.md 「넘김 장부」. orch status 의 DISTRIBUTE 줄도 같은 함수(lib/distribution/distribute.ts 의 distributeStatus)가 만든다.
//
// 사용법: distribute-status.ts [--json]
// 출력: 인스턴스마다 `DISTRIBUTE <인스턴스 id> <끝나지 않은 수>/<상한 또는 ?>` 한 줄과, 그 아래 기능마다
//       `  <저장소> <항목> <이슈 주소 또는 -> <보낸 시각> <회신함|회신 없음|예약|기록 없음>` 한 줄. 머신 설정에 없는 인스턴스의 상한은 ? 다.
//       머신 설정의 distribute 절이 틀렸으면 `DISTRIBUTE-CONFIG <이유>` 를 먼저 낸다. 인스턴스가 없으면 `DISTRIBUTE-NONE` 이다.
//       --json 이면 { problem, instances: [{ id, open, max, rows }] } 하나를 낸다.
// 종료 코드: 0, 2 사용법 오류

import { parseArgs } from "node:util"
import { distributeStatus } from "../lib/distribution/distribute.ts"
import { renderHelp } from "../lib/help/format.ts"
import { DISTRIBUTE_STATUS } from "../lib/help/tools.ts"

const USAGE = "사용법: distribute-status.ts [--json]"

export function main(argv: string[]): number {
  let values
  try {
    values = parseArgs({ args: argv, options: { json: { type: "boolean" }, help: { type: "boolean", short: "h" } } }).values
  } catch (e) {
    process.stderr.write(`${(e as Error).message}\n${USAGE}\n다음: orch distribute status --help 로 옵션을 확인한다\n`)
    return 2
  }
  const out = (line: string) => {
    process.stdout.write(line + "\n")
  }
  if (values.help) {
    out(renderHelp(DISTRIBUTE_STATUS))
    return 0
  }
  const status = distributeStatus()
  if (values.json) {
    out(JSON.stringify(status))
    return 0
  }
  if (status.problem) out(`DISTRIBUTE-CONFIG ${status.problem}. 다음: 머신 설정의 distribute 절을 고친다`)
  if (status.instances.length === 0) out("DISTRIBUTE-NONE")
  for (const instance of status.instances) {
    out(`DISTRIBUTE ${instance.id} ${instance.open}/${instance.max ?? "?"}`)
    for (const row of instance.rows) {
      const reply = !row.handoff ? "예약" : row.replied === null ? "기록 없음" : row.replied ? "회신함" : "회신 없음"
      out(`  ${row.repo} ${row.item} ${row.issue ?? "-"} ${row.recordedAt} ${reply}`)
    }
  }
  return 0
}

if (import.meta.main) process.exitCode = main(process.argv.slice(2))
