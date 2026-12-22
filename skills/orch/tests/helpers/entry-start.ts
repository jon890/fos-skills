// 진입점(bin/orch.ts)의 main 을 함수로 불러, 진입점이 하위 명령을 어느 스크립트와 인자로 푸는지 본다. 스크립트는 띄우지 않는다.
// 하위 명령의 실행 경로를 프로세스 없이 지키는 확인이다(docs/contributing.md 의 "테스트에서 프로세스를 띄우지 않기").
//
// 부르는 쪽은 진입점의 main 을 직접 import 해 start 를 넘긴다. check-subcommand-tests.ts 가 테스트 파일 안의 그 호출을 센다.
//   const r = await throughEntry((start) => orch(['queue', 'stop', '--repo', dir], start), dir)
// 번들은 이 체크아웃의 scripts 로 고정한다(ORCH_SCRIPTS_DIR). 진입점이 부르는 git 은 in-process.ts 의 기본대로 거절되어 저장소 밖으로 읽힌다.

import { mkdirSync, writeFileSync } from "node:fs"
import { join, relative } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import type { EntryStart } from "../../bin/orch.ts"
import { referenceStamp, stampLine } from "../../scripts/lib/config-reference-stamp.ts"
import { resetEntry } from "../fixtures/entry-reset.ts"
import { inProcess } from "./in-process.ts"
import type { InProcessOptions, InProcessResult } from "./in-process.ts"

export const SCRIPTS = fileURLToPath(new URL("../../scripts", import.meta.url))

// script 는 scripts 폴더 기준 경로(queue/queue-stop.ts)다. env 는 진입점이 스크립트 자식에 넘길 환경의 orch 칸만 담는다
export type Started = { script: string; args: string[]; env: { ORCH_OUTPUT?: string; ORCH_GH_CALLER?: string; ORCH_CONTEXT?: string } }

// runner 를 주면 진입점이 부르는 명령(저장소 위치를 묻는 git 같은 것)에 그 가짜가 답한다. 예: repo-git.ts 의 repoRunner
export async function throughEntry(call: (start: EntryStart) => Promise<number>, cwd: string, runner?: InProcessOptions["runner"]): Promise<InProcessResult & { started: Started[] }> {
  const started: Started[] = []
  const start: EntryStart = async (file, args, env) => {
    started.push({ script: relative(SCRIPTS, file), args, env: { ORCH_OUTPUT: env.ORCH_OUTPUT, ORCH_GH_CALLER: env.ORCH_GH_CALLER, ORCH_CONTEXT: env.ORCH_CONTEXT } })
    return 0
  }
  const result = await inProcess(() => call(start), {
    cwd,
    env: { ORCH_SCRIPTS_DIR: SCRIPTS, ORCH_ENTRY_HOP: undefined, ORCH_CONTEXT: undefined, ORCH_OUTPUT: undefined, ORCH_DIR: undefined },
    runner,
  })
  return { ...result, started }
}

// 진입점이 고른 스크립트의 main 을 이 프로세스에서 부르는 start 다. throughEntry 와 달리 스크립트를 실제로 돌린다.
// 진입점이 자식에 넘길 환경(ORCH_OUTPUT 같은 칸)을 지금 환경으로 두고, 진입 신호를 다시 읽힌 뒤 부른다.
// inProcess 안에서 부른다. 바꾼 환경은 inProcess 가 호출 뒤 되돌린다
export const startScript: EntryStart = async (script, args, env) => {
  for (const key of Object.keys(process.env)) if (!(key in env)) delete process.env[key]
  Object.assign(process.env, env)
  resetEntry()
  const module = (await import(pathToFileURL(script).href)) as { main?: (argv: string[]) => number | Promise<number> }
  if (!module.main) throw new Error(`${script} 가 main 을 내보내지 않는다`)
  return module.main(args)
}

// 진입점은 orch 루트가 있는 저장소에서 설정 참고 파일이 낡았으면 생성기를 자식 프로세스로 띄운다(lib/config-reference-stamp.ts).
// 테스트 저장소의 orch 루트(orchDir, 기본 <저장소>/.orch)에 지금 번들의 참고 파일을 미리 두어 띄우지 않게 한다
export function freshReference(orchDir: string): void {
  mkdirSync(orchDir, { recursive: true })
  writeFileSync(join(orchDir, "config.reference.jsonc"), `${stampLine(referenceStamp(SCRIPTS))}\n`)
}
