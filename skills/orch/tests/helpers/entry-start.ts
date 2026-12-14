// 진입점(bin/orch.ts)의 main 을 함수로 불러, 진입점이 하위 명령을 어느 스크립트와 인자로 푸는지 본다. 스크립트는 띄우지 않는다.
// 하위 명령의 실행 경로를 프로세스 없이 지키는 확인이다(docs/contributing.md 의 "테스트에서 프로세스를 띄우지 않기").
//
// 부르는 쪽은 진입점의 main 을 직접 import 해 start 를 넘긴다. check-subcommand-tests.ts 가 테스트 파일 안의 그 호출을 센다.
//   const r = await throughEntry((start) => orch(['queue', 'stop', '--repo', dir], start), dir)
// 번들은 이 체크아웃의 scripts 로 고정한다(ORCH_SCRIPTS_DIR). 진입점이 부르는 git 은 in-process.ts 의 기본대로 거절되어 저장소 밖으로 읽힌다.

import { relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { EntryStart } from '../../bin/orch.ts'
import { inProcess } from './in-process.ts'
import type { InProcessResult } from './in-process.ts'

export const SCRIPTS = fileURLToPath(new URL('../../scripts', import.meta.url))

// script 는 scripts 폴더 기준 경로(queue/queue-stop.ts)다. env 는 진입점이 스크립트 자식에 넘길 환경의 orch 칸만 담는다
export type Started = { script: string; args: string[]; env: { ORCH_OUTPUT?: string; ORCH_GH_CALLER?: string; ORCH_CONTEXT?: string } }

export async function throughEntry(call: (start: EntryStart) => Promise<number>, cwd: string): Promise<InProcessResult & { started: Started[] }> {
  const started: Started[] = []
  const start: EntryStart = async (file, args, env) => {
    started.push({ script: relative(SCRIPTS, file), args, env: { ORCH_OUTPUT: env.ORCH_OUTPUT, ORCH_GH_CALLER: env.ORCH_GH_CALLER, ORCH_CONTEXT: env.ORCH_CONTEXT } })
    return 0
  }
  const result = await inProcess(() => call(start), {
    cwd,
    env: { ORCH_SCRIPTS_DIR: SCRIPTS, ORCH_ENTRY_HOP: undefined, ORCH_CONTEXT: undefined, ORCH_OUTPUT: undefined, ORCH_DIR: undefined },
  })
  return { ...result, started }
}
