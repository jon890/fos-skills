// 고정 입력 기록의 같은 프로세스 갈래. 명령의 main(argv, runner) 을 이 프로세스에서 부르고 gh, git 응답을 함수로 준다.
// 가짜 실행 파일을 띄우지 않는다. gh() 에 넘긴 (args, opts) 를 차례로 GOLDEN_GH_TRACE 파일에 남긴다(설계 "호출 수 비교").
// 사용법: node golden-inproc.ts <명령 스크립트> [인자...]
//   GOLDEN_RULES     명령 이름마다 규칙 목록을 담은 JSON 파일. 규칙 고르기는 modules/testkit/fake-bin.ts 의 matchRule 이다.
//                    규칙에 없는 명령은 실제로 실행한다
//   GOLDEN_GH_TRACE  gh() 호출 차례를 쓸 파일
import { readFileSync, writeFileSync } from 'node:fs'
import { basename, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { matchRule } from '../../../../modules/testkit/fake-bin.ts'
import type { FakeRule } from '../../../../modules/testkit/fake-bin.ts'
import { withGhTrace } from '../../scripts/lib/gh.ts'
import type { GhCallRecord } from '../../scripts/lib/gh.ts'
import { runProcess } from '../../scripts/lib/proc.ts'
import type { RunOptions, RunResult } from '../../scripts/lib/proc.ts'

export type GoldenRule = FakeRule & { timedOut?: boolean }

const [script, ...args] = process.argv.slice(2)
const rules = JSON.parse(readFileSync(process.env.GOLDEN_RULES ?? '', 'utf8')) as Record<string, GoldenRule[]>
const calls: unknown[] = []

function runner(argv: string[], opts: RunOptions = {}): RunResult {
  const own = rules[basename(argv[0])]
  if (!own) return runProcess(argv, opts)
  const rule = (matchRule(own, argv.slice(1)) ?? {}) as GoldenRule
  return { code: rule.code ?? 0, stdout: rule.stdout ?? '', stderr: rule.stderr ?? '', timedOut: rule.timedOut ?? false }
}

// 함수 옵션(ttlSeconds)은 값으로 남길 수 없어 이름만 남긴다
function record(call: GhCallRecord): void {
  calls.push(JSON.parse(JSON.stringify(call, (_key, value: unknown) => (typeof value === 'function' ? '<fn>' : value))))
}

const module = await import(pathToFileURL(resolve(script)).href) as { main: (argv: string[], run: typeof runner) => Promise<number> }
try {
  process.exitCode = await withGhTrace(record, () => module.main(args, runner))
} finally {
  writeFileSync(process.env.GOLDEN_GH_TRACE ?? '', JSON.stringify(calls))
}
