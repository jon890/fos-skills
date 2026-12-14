// 고정 입력 기록의 같은 프로세스 갈래. 명령의 main(argv, runner) 을 이 프로세스에서 부르고 gh, git 응답을 함수로 준다.
// 가짜 실행 파일을 띄우지 않는다. gh() 에 넘긴 (args, opts) 를 차례로 GOLDEN_GH_TRACE 파일에 남긴다(설계 "호출 수 비교").
// main 은 withRun(runner) 안에서 부른다. runner 를 받지 않는 명령도 gh 와 git 응답을 함수로 받는다.
// 사용법: node golden-inproc.ts <명령 스크립트> [인자...]
//   GOLDEN_RULES     명령 이름마다 규칙 목록을 담은 JSON 파일. 규칙 고르기는 modules/testkit/fake-bin.ts 의 matchRule 이다.
//                    규칙에 없는 명령은 실제로 실행한다
//   GOLDEN_GH_TRACE  gh() 호출 차례를 쓸 파일
//   GOLDEN_CALLS, GOLDEN_CALLS_DIR  인자를 남길 명령 이름(쉼표로 나눈다)과 기록 폴더
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs'
import { basename, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { matchRule } from '../../../../modules/testkit/fake-bin.ts'
import type { FakeRule } from '../../../../modules/testkit/fake-bin.ts'
import { withGhTrace } from '../../scripts/lib/github/gh.ts'
import type { GhCallRecord } from '../../scripts/lib/github/gh.ts'
import { runProcess, withRun, withRunAsync } from '../../scripts/lib/proc.ts'
import type { RunOptions, RunResult } from '../../scripts/lib/proc.ts'

// times 가 있으면 그 규칙은 그만큼 맞은 뒤 건너뛴다. 조회 차례에 따라 바뀌는 답(머지 전 OPEN, 뒤 MERGED)을 꾸민다
export type GoldenRule = FakeRule & { timedOut?: boolean; times?: number }

const [script, ...args] = process.argv.slice(2)
const rules = JSON.parse(readFileSync(process.env.GOLDEN_RULES ?? '', 'utf8')) as Record<string, GoldenRule[]>
const calls: unknown[] = []

// GOLDEN_CALLS 에 적은 명령(쉼표로 나눈 이름)은 받은 인자를 GOLDEN_CALLS_DIR/<명령>.calls.jsonl 에 차례로 남긴다(testkit fake-bin 과 같은 꼴)
const recorded = new Set((process.env.GOLDEN_CALLS ?? '').split(',').filter(Boolean))

function runner(argv: string[], opts: RunOptions = {}): RunResult {
  const name = basename(argv[0])
  if (recorded.has(name)) appendFileSync(join(process.env.GOLDEN_CALLS_DIR ?? '', `${name}.calls.jsonl`), JSON.stringify({ argv: argv.slice(1) }) + '\n')
  const own = rules[name]
  if (!own) return runProcess(argv, opts)
  const live = own.filter((rule) => rule.times === undefined || rule.times > 0)
  const rule = (matchRule(live, argv.slice(1)) ?? {}) as GoldenRule
  if (rule.times !== undefined) rule.times -= 1
  return { code: rule.code ?? 0, stdout: rule.stdout ?? '', stderr: rule.stderr ?? '', timedOut: rule.timedOut ?? false }
}

// 함수 옵션(ttlSeconds)은 값으로 남길 수 없어 이름만 남긴다
function record(call: GhCallRecord): void {
  calls.push(JSON.parse(JSON.stringify(call, (_key, value: unknown) => (typeof value === 'function' ? '<fn>' : value))))
}

const module = await import(pathToFileURL(resolve(script)).href) as { main: (argv: string[], run: typeof runner) => Promise<number> }
try {
  // 비동기 실행(runAsync, orca 조회 같은 것)도 같은 규칙으로 답한다
  process.exitCode = await withGhTrace(record, () => withRun(runner, () => withRunAsync(async (argv, opts) => runner(argv, opts), () => module.main(args, runner))))
} finally {
  writeFileSync(process.env.GOLDEN_GH_TRACE ?? '', JSON.stringify(calls))
}
