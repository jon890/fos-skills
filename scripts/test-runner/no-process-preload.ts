import { appendFileSync, readFileSync, writeSync } from "node:fs"
import { relative, resolve, sep } from "node:path"
import { isMainThread } from "node:worker_threads"
import { guardChildProcesses } from "./child-process-guard.ts"
import { ALLOWLIST, parseAllowlist } from "./no-process-allowlist.ts"

// --import 를 상속한 프로세스 중 실행기가 직접 고른 테스트 파일에만 건다.
function install(): void {
  const entry = process.argv[1]
  const report = process.env.RUN_TESTS_PROCESS_REPORT
  if (process.env.NODE_TEST_CONTEXT !== "child-v8" || !entry || !report) return
  const selected: string[] = JSON.parse(process.env.RUN_TESTS_FILES ?? "[]")
  if (!selected.some((file) => resolve(file) === resolve(entry))) return
  const repo = resolve(import.meta.dirname, "../..")
  const file = relative(repo, entry).split(sep).join("/")
  // worker 의 process.exit 은 그 스레드만 끝낸다
  if (isMainThread) failEarlyExit(file)
  const allowed = parseAllowlist(readFileSync(resolve(repo, ALLOWLIST), "utf8"))
  if (allowed.includes(file)) return

  const fail = process.env.RUN_TESTS_FAIL_ON_PROCESS === "1"
  let blocked = false
  guardChildProcesses((name, argv) => {
    const message = `테스트가 자식 프로세스를 띄우려 했다: ${file} (${name}) ${argv.join(" ")}`
    const error = new Error(message)
    appendFileSync(report, `${JSON.stringify({ file, api: name, argv, stack: error.stack })}\n`)
    if (!fail) return
    blocked = true
    // 제품 코드가 예외나 stderr 를 가로채도 실행기 로그에 남긴다.
    writeSync(2, `${message}\n`)
    throw error
  })
  if (fail) {
    process.on("exit", () => {
      if (blocked) process.exitCode = 1
    })
  }
}

// 테스트나 제품 코드가 도중에 process.exit(0) 을 부르면 node 는 남은 테스트를 돌지 않고 그 파일을 통과로 보고한다.
// 테스트를 모두 돌고 스스로 끝난 프로세스는 beforeExit 을 거친다.
function failEarlyExit(file: string): void {
  let finished = false
  process.on("beforeExit", () => {
    finished = true
  })
  process.on("exit", (code) => {
    if (finished || code !== 0) return
    writeSync(2, `테스트를 모두 돌기 전에 종료 코드 0 으로 끝났다: ${file}\n`)
    process.exitCode = 1
  })
}

install()
