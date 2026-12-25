// Orca 가 인자를 모른다고 거절한 호출을 머신 폴더의 orca-rejected-flags.json 에 남긴다. 형식은 orca-rejected-flags.schema.ts 가 정의한다.
// Orca 가 갱신되며 옵션을 없애면 부르는 쪽은 조회 실패로만 알고 조용히 넘어간다. 2026-12-25 에 run-list 의 --from 이 그렇게 실패해
// 메인 세션의 Bash 훅이 아무것도 막지 않았다. `orch doctor` 가 이 기록을 읽어 알린다(doctor/orca-flags.ts).
//
// 거절의 꼴(Orca 1.4.321 실측). 종료 코드는 1 이고 error.code 는 모두 invalid_argument 다. 값이 빠지거나 틀린 거절도 코드가 같아 메시지로 가린다.
//   모르는 옵션  `Unknown flag --bogus for command: orchestration run-list`
//   모르는 명령  `Unknown command: orchestration nosuch`   남는 위치 인자도 이 꼴이고 뒤에 그 인자가 붙는다(extra)
//   --json 이면 stdout 의 봉투에, 아니면 stderr 의 한 줄에 있다. 그 줄 앞의 `error: invalid_argument: ` 는 명령에 따라 없을 수 있다.
//
// 보는 호출: proc.ts 의 run, runAsync 로 orcaBin() 을 실제로 띄운 것이다. lib/orca.ts 와 hooks/worktree-create.ts 가 watchFailures 로 등록하므로 그 모듈을 불러온 프로세스만 본다.
// 보지 못하는 호출: 다른 스킬(machine-cleanup, browser-driver)의 호출과, 자체 spawnSync 로 부르는 lib/distribution/multi-mac-policy.ts 의 inboxSender.
// `orch worker launch ... --` 뒤의 옵션은 worker-start 에 그대로 넘어가 부른 사람의 오타일 수 있어 passed 로 구분한다.
// orch 의 다른 스크립트도 그 자리를 채우므로, 빼면 Orca 가 정말 없앤 옵션을 놓친다.
// 다른 Orca 로 보내는 호출(REMOTE)은 remote 로 구분한다. Orca 1.4.321 은 상대를 고르기 전에 이 컴퓨터에서 옵션을 검사하지만, 상대의 버전 때문일 가능성을 읽는 사람이 알게 한다.
//
// 훅에서도 부르므로 잠금을 기다리지 않는다. 다른 프로세스가 쓰는 중이면 적지 않고, 다음 거절이 적는다.
// 테스트 프로세스와 그 자식은 ORCH_MACHINE_DIR 로 폴더를 받았을 때만 읽고 쓴다. 가짜 orca 의 거절이 실제 머신 폴더에 남지 않게 하려는 것이다.

import { mkdirSync, readFileSync } from "node:fs"
import { homedir } from "node:os"
import { dirname, join } from "node:path"
import { withFileLock } from "../../../../modules/file-lock.ts"
import { writeFileAtomic } from "../../../../modules/kit/atomic-write.ts"
import { isTestProcess } from "../../../../modules/kit/real-home-guard.ts"
import { isObject, objectOr } from "../core/json.ts"
import { parseRejectedFlags, type RejectedFlag } from "./orca-rejected-flags.schema.ts"
import type { RunResult } from "./proc.ts"

const REMOTE = ["--on", "--environment", "--pairing-code"]
const WORD = /^[a-z][a-z-]{0,39}$/
const UNKNOWN_FLAG = /^Unknown flag (--[a-z][a-z-]{0,39}) for command: ([a-z][a-z -]{0,79})$/
// 거절 응답은 1KB 를 넘지 않는다. 큰 출력을 다시 읽어 부르는 쪽을 늦추지 않는다
const MAX_OUTPUT = 64 * 1024
const DROP_WAIT_MS = 1_000

export type Rejection = Pick<RejectedFlag, "command" | "flag" | "extra" | "remote" | "passed">

// 폴더는 lib/machine/machine.ts 의 machineDir 과 같다. lib 맨 위 파일은 하위 폴더를 import 하지 않아 여기서 구한다
function rejectedFile(): string | null {
  if (!process.env.ORCH_MACHINE_DIR && isTestProcess(process)) return null
  return join(process.env.ORCH_MACHINE_DIR || join(homedir(), ".cache", "orch"), "orca-rejected-flags.json")
}

function invalidArgument({ stdout, stderr }: RunResult): string {
  if (stdout.length > MAX_OUTPUT) return ""
  try {
    const envelope: unknown = JSON.parse(stdout)
    // 봉투가 있으면 그 오류 코드로만 정한다. 다른 오류의 stderr 에도 같은 문구가 있을 수 있다
    if (isObject(envelope)) {
      const error = objectOr(envelope.error)
      return error.code === "invalid_argument" && typeof error.message === "string" ? error.message : ""
    }
  } catch {
    /* 봉투가 아니면 stderr 를 본다 */
  }
  return stderr.length <= MAX_OUTPUT ? (/^(?:error: invalid_argument: )?(Unknown (?:flag|command).*)$/m.exec(stderr)?.[1] ?? "") : ""
}

function passedThrough(command: string, flag: string): boolean {
  if (command !== "orchestration worker-start") return false
  const split = process.argv.indexOf("--")
  return split >= 0 && process.argv.slice(split + 1).some((arg) => arg.split("=", 1)[0] === flag)
}

// args 는 실행 파일을 뺀 인자다. 인자를 모른다는 거절이 아니면 null 이다
export function rejectionOf(args: string[], done: RunResult): Rejection | null {
  const names = args.map((arg) => arg.split("=", 1)[0])
  const remote = names.some((name) => REMOTE.includes(name))
  const message = invalidArgument(done)
  const unknown = UNKNOWN_FLAG.exec(message)
  if (unknown) return names.includes(unknown[1]) ? { command: unknown[2], flag: unknown[1], extra: false, remote, passed: passedThrough(unknown[2], unknown[1]) } : null
  const missing = /^Unknown command: (.*)/.exec(message)?.[1].trim()
  if (!missing) return null
  // 메시지에는 위치 인자의 값도 있어, 우리가 부른 앞 두 낱말만 적는다
  const words = args.slice(0, 2)
  if (!WORD.test(words[0] ?? "")) return null
  const command = words.filter((word) => WORD.test(word)).join(" ")
  return { command, flag: null, extra: missing.length > command.length, remote, passed: false }
}

export function readRejectedFlags(): RejectedFlag[] {
  const file = rejectedFile()
  return file ? readRows(file) : []
}

function readRows(file: string): RejectedFlag[] {
  try {
    return parseRejectedFlags(JSON.parse(readFileSync(file, "utf8")))
  } catch {
    return []
  }
}

// 읽고 고쳐 쓴다. 잠금을 waitMs 안에 잡지 못하거나 쓰지 못하면 던진다
function update(file: string, waitMs: number, change: (rows: RejectedFlag[]) => RejectedFlag[]): void {
  mkdirSync(dirname(file), { recursive: true })
  withFileLock(file, () => writeFileAtomic(file, JSON.stringify(change(readRows(file)), null, 2) + "\n"), { waitMs })
}

// watchFailures 가 부른다. 쓰지 못해 던진 오류는 proc.ts 가 버린다
export function noteRejection(args: string[], done: RunResult, now = Date.now()): void {
  const found = rejectionOf(args, done)
  const file = found && rejectedFile()
  if (!file) return
  const version = process.env.ORCA_APP_VERSION || null
  update(file, 0, (rows) => {
    const same = (row: RejectedFlag) => row.command === found.command && row.flag === found.flag && row.extra === found.extra
    const before = rows.find(same)
    const remote = found.remote && (before?.remote ?? true)
    const passed = found.passed && (before?.passed ?? true)
    return [...rows.filter((row) => !same(row)), { ...found, version, remote, passed, first: before?.first ?? now, last: now }]
  })
}

// gone 이 참인 줄을 지운다. 그 사이 다시 거절됐을 수 있어 잠근 뒤에 읽은 줄로 판정한다. 지우지 못하면 다음 doctor 가 지운다
export function dropRejectedFlags(gone: (row: RejectedFlag) => boolean): void {
  const file = rejectedFile()
  if (!file) return
  try {
    update(file, DROP_WAIT_MS, (rows) => rows.filter((row) => !gone(row)))
  } catch {
    /* 알림은 이미 정했다 */
  }
}
