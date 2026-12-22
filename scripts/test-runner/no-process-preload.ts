import { appendFileSync, readFileSync, writeSync } from "node:fs"
import { relative, resolve, sep } from "node:path"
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

install()
