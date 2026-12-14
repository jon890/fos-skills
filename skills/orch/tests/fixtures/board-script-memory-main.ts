// main 을 내보내지 않고 import 되자마자 도는 스크립트(board-release.ts, auto-check.ts, board-edit.ts, hooks/compact-board-context.ts)를 GitHub 메모리 모델로 돌리는 실행기다.
//   node board-script-memory-main.ts <스크립트> [인자...]
// process.argv 를 `node <스크립트> [인자...]` 로 바꾼 뒤 메모리 모델 안에서 스크립트 모듈을 import 한다. 종료 코드는 스크립트가 정한 값이다.
// 메모리 모델은 GITHUB_MEMORY 명세(github-memory-main.ts 의 MemorySpec)로 만든다. 포트 호출은 GITHUB_MEMORY_CALLS 에 JSON 줄({method, args, pid})로 붙는다.
// GITHUB_MEMORY_DELAY_MS 가 있으면 포트 호출마다 그만큼 멈춘다(멈춘 gh 를 흉내 낸다).
// 스크립트가 runAsync 로 skills/orch 안의 .ts 를 node 로 다시 띄우면(훅의 자식) 그 자식도 이 실행기로 띄워 같은 명세를 읽게 한다.
// gh 실행 파일은 띄우지 않는다. 포트를 거치지 않은 gh 호출은 argv 를 FAKE_GH_CALLS 에 적고 종료 코드 97 로 끝난다.
import { appendFileSync, readFileSync } from 'node:fs'
import { basename, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { withGitHub } from '../../scripts/lib/github/port.ts'
import { runAsync, runProcess, withRun, withRunAsync } from '../../scripts/lib/proc.ts'
import type { RunOptions, RunResult } from '../../scripts/lib/proc.ts'
import { memoryOf } from './github-memory-main.ts'
import type { MemorySpec } from './github-memory-main.ts'

const SELF = fileURLToPath(import.meta.url)
const ORCH = fileURLToPath(new URL('../../', import.meta.url))

function confined(argv: string[], opts?: RunOptions): RunResult {
  const gh = process.env.GH
  if (basename(argv[0]) === 'gh' || (gh !== undefined && argv[0] === gh)) {
    if (process.env.FAKE_GH_CALLS) appendFileSync(process.env.FAKE_GH_CALLS, argv.slice(1).join(' ') + '\n')
    return { code: 97, stdout: '', stderr: `메모리 모델 실행기는 gh 를 띄우지 않는다: ${argv.slice(1).join(' ')}\n`, timedOut: false }
  }
  return runProcess(argv, opts)
}

function relaunch(argv: string[], opts?: RunOptions): Promise<RunResult> {
  const script = argv[0] === process.execPath ? argv.slice(1).find((arg) => !arg.startsWith('--')) : undefined
  if (!script || !script.endsWith('.ts') || !resolve(script).startsWith(ORCH)) return runAsync(argv, opts)
  const at = argv.indexOf(script)
  return runAsync([...argv.slice(0, at), SELF, ...argv.slice(at)], opts)
}

const [script, ...args] = process.argv.slice(2)
if (!script) throw new Error('사용법: board-script-memory-main.ts <스크립트> [인자...]')
const file = resolve(script)
process.argv = [process.argv[0], file, ...args]
const spec = process.env.GITHUB_MEMORY ? JSON.parse(readFileSync(process.env.GITHUB_MEMORY, 'utf8')) as MemorySpec : { state: {} }
const memory = memoryOf(spec)
const delay = Number(process.env.GITHUB_MEMORY_DELAY_MS ?? 0)
if (delay > 0) memory.onEveryCall(() => { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, delay) })
const record = () => {
  if (process.env.GITHUB_MEMORY_CALLS && memory.calls.length) {
    appendFileSync(process.env.GITHUB_MEMORY_CALLS, memory.calls.map((call) => JSON.stringify({ method: call.method, args: call.args, pid: process.pid }) + '\n').join(''))
  }
}
try {
  await withGitHub(memory, () => withRun(confined, () => withRunAsync(relaunch, () => import(pathToFileURL(file).href))))
} finally {
  record()
}
