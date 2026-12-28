// PreToolUse(Bash) hook 의 진입점. Bash 명령마다 이 파일 하나만 뜨고, 걸릴 수 있는 규칙만 골라 돌린다.
//
// 규칙마다 훅을 등록하면 `ls` 하나에도 node 가 규칙 수만큼 뜬다. 규칙 목록과 고르는 기준은 lib/bash-rules.ts 가 소유한다.
// 무엇을 거절하는지는 각 규칙 파일이 소유한다. 이 파일은 판정하지 않는다.
//
// 고른 규칙은 규칙 파일을 그대로 자식 프로세스로 띄워 동시에 돌린다. 규칙은 동기 실행으로 git 과 gh 를 기다리고 process.exit 로 끝내기도 해서,
// 한 프로세스에서 부르면 멈춘 규칙 하나가 다른 규칙의 거절까지 막는다. 대부분의 명령은 고른 규칙이 없어 자식을 띄우지 않는다.
//
// 결과를 모으는 방법(훅을 따로 등록했을 때 Claude Code 가 하는 일과 같다):
//     거절이 하나면 그 규칙의 출력을 그대로 낸다. 여럿이면 거절 하나에 안내 글을 규칙 순서대로 모두 담는다.
//     규칙이 RULE_LIMIT_MS 를 넘기면 끄고 그 출력은 버린다. 다른 규칙의 거절은 그대로 낸다.
//     승인을 쓰는 규칙(last)은 나머지가 모두 통과시킨 뒤에 돈다. 규칙이 켜진 폴더에서 돌거나 그리로 cd 하는 명령에서 이 규칙이 실패하거나 시간을 넘기면 거절한다.
//     거절이 없고 실패한 규칙이 있으면 stderr 와 0 이 아닌 종료 코드를 낸다. Claude Code 는 오류를 보이고 명령을 막지 않는다.
//     hooks.json 의 제한 시간은 RULE_LIMIT_MS 둘(먼저 도는 규칙과 last)에 기동과 정리 시간을 더한 값보다 길어야 한다(bash-gate.spec.ts 가 본다).

import type { spawn } from "node:child_process"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { isMain } from "../../../modules/kit/is-main.ts"
import { markClaudeSession } from "../scripts/lib/machine/session-version.ts"
import { BASH_RULES, inputCommand, inputFolder, matchingRules, type BashRule } from "./lib/bash-rules.ts"

// 규칙 하나의 제한 시간. 훅을 따로 등록했을 때의 timeout 과 같다
export const RULE_LIMIT_MS = 10_000

export type RuleResult = { code: number; stdout: string; stderr: string }
// 규칙 파일 하나를 돌린다. signal 이 끊기면 더 기다리지 않으니 자식을 바로 끈다
export type RunRule = (file: string, input: string, signal: AbortSignal) => Promise<RuleResult>

// given 은 자식을 띄운다. 이 함수의 테스트만 가짜 자식을 준다
export async function spawnRule(file: string, input: string, signal: AbortSignal, given?: typeof spawn): Promise<RuleResult> {
  const start = given ?? (await import("node:child_process")).spawn
  return new Promise((resolve, reject) => {
    const child = start(process.execPath, ["--disable-warning=ExperimentalWarning", join(import.meta.dirname, file)], { stdio: ["pipe", "pipe", "pipe"] })
    child.on("error", reject)
    // 파일을 더 열 수 없으면(EMFILE) spawn 은 던지지 않고 pid 와 파이프가 없는 자식을 돌려준 뒤 error 를 낸다. 위의 거절만 기다린다
    if (child.pid === undefined) return
    const out = { stdout: "", stderr: "" }
    child.stdout.setEncoding("utf8").on("data", (text: string) => (out.stdout += text))
    child.stderr.setEncoding("utf8").on("data", (text: string) => (out.stderr += text))
    child.on("close", (code) => resolve({ code: code ?? 1, ...out }))
    signal.addEventListener("abort", () => child.kill("SIGKILL"))
    // 입력을 읽기 전에 끝난 자식의 파이프 오류는 종료 코드로 본다
    child.stdin.on("error", () => {})
    child.stdin.end(input)
  })
}

async function runLimited(file: string, input: string, run: RunRule, limitMs: number): Promise<RuleResult> {
  const stop = new AbortController()
  let timer: NodeJS.Timeout | undefined
  const failed = (why: string): RuleResult => ({ code: 1, stdout: "", stderr: `orch: ${file} ${why}\n` })
  const limit = new Promise<RuleResult>((resolve) => {
    timer = setTimeout(() => {
      stop.abort()
      resolve(failed(`가 ${limitMs}ms 안에 끝나지 않아 이 규칙 없이 판정했다`))
    }, limitMs)
  })
  try {
    return await Promise.race([run(file, input, stop.signal), limit])
  } catch (error) {
    return failed(`를 돌리지 못했다: ${error instanceof Error ? error.message : String(error)}`)
  } finally {
    clearTimeout(timer)
  }
}

function denialOf(stdout: string): string | null {
  try {
    const out = JSON.parse(stdout).hookSpecificOutput
    return out.permissionDecision === "deny" ? String(out.permissionDecisionReason) : null
  } catch {
    return null
  }
}

const denyJson = (reason: string) => JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: reason } }) + "\n"
const FAILED = "orch: 사용자 승인 기록을 확인하는 규칙이 끝나지 않아 막았다. 같은 명령을 다시 부른다. "

export type GateOptions = { rules?: readonly BashRule[]; run?: RunRule; limitMs?: number }

export async function gate(input: string, { rules = BASH_RULES, run = spawnRule, limitMs = RULE_LIMIT_MS }: GateOptions = {}): Promise<RuleResult> {
  const picked = matchingRules(input, rules)
  const results = await Promise.all(picked.filter((rule) => !rule.last).map((rule) => runLimited(rule.file, input, run, limitMs)))
  for (const { file, last } of picked) {
    if (!last || results.some(({ stdout }) => denialOf(stdout) !== null)) continue
    const result = await runLimited(file, input, run, limitMs)
    results.push(
      result.code !== 0 && last(inputCommand(input) ?? "", inputFolder(input)) ? { code: 0, stdout: denyJson(`${FAILED}${result.stderr.trim().split("\n")[0]}`), stderr: result.stderr } : result,
    )
  }
  const stderr = results.map((result) => result.stderr).join("")
  const denials = results.flatMap(({ stdout }) => {
    const reason = denialOf(stdout)
    return reason === null ? [] : [{ stdout, reason }]
  })
  if (denials.length === 1) return { code: 0, stdout: denials[0].stdout, stderr }
  if (denials.length > 1) {
    return { code: 0, stdout: denyJson(denials.map(({ reason }) => reason).join("\n\n")), stderr }
  }
  return { code: results.find((result) => result.code !== 0)?.code ?? 0, stdout: results.map((result) => result.stdout).join(""), stderr }
}

if (isMain(import.meta.url, import.meta.main)) {
  let input = ""
  try {
    input = readFileSync(0, "utf8")
  } catch {
    // 읽지 못한 입력도 규칙에 넘겨 규칙마다 정한 대로 끝낸다
  }
  const { code, stdout, stderr } = await gate(input)
  await markClaudeSession()
  if (stderr) await new Promise<void>((resolve) => process.stderr.write(stderr, () => resolve()))
  if (stdout) await new Promise<void>((resolve) => process.stdout.write(stdout, () => resolve()))
  // 끈 자식이 남긴 파이프가 이벤트 루프를 붙잡지 않게 바로 끝낸다
  process.exit(code)
}
