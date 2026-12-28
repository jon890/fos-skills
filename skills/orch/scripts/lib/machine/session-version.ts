// 도는 세션이 쓰는 플러그인 버전의 표시. 상태 파일을 새 자리로 옮겨도 되는지(두 배치를 모르는 옛 버전의 세션이 남았는지)와
// 작업 폴더의 이름을 바꿔도 되는지 볼 때 읽는다. 상주 루프도 자기 pid 로 쓴다(loop/lifecycle.ts).
// 설계: docs/features/orch/state-layout/design.md 「옮길 조건」, docs/features/orch/foreman-folder/design.md 「이동 조건」
//
//   <머신 폴더>/session-versions/<세션 pid>.json   형식은 session-version.schema.ts 가 정의한다
//
// 지금 있는 훅이 제 일을 하면서 쓴다. Bash 명령마다 돌아 프로세스를 띄우지 않고, 쓴 지 10분이 지나지 않았으면 파일 시각만 보고 끝낸다.
// 버전을 알아내는 모듈은 그때만 읽는다. 세션이 도는 동안 버전이 바뀌면 표시에는 길어야 10분 뒤의 명령부터 나타난다.
// 프로세스의 시작 시각은 프로세스를 띄워야 알 수 있어 적지 않는다. 읽는 쪽이 시작 시각을 조회해 marked_at 보다 늦으면 pid 를 다시 쓴 다른 세션으로 본다.
// 그래서 같은 pid 를 물려받은 세션의 표시도 세션 시작(fresh)이나 10분 뒤의 명령에서 다시 맞는다.
// 끝난 프로세스의 표시는 다음에 쓸 때 지운다. 쓰지 못해도 훅의 일을 막지 않는다. 표시가 없으면 옛 버전으로 볼 뿐이다.
// lib/bundle.ts 와 lib/process.ts 는 읽는 순간 번들을 판정해 경고를 내므로 여기서 import 하지 않는다.

import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs"
import { homedir } from "node:os"
import { join, resolve } from "node:path"
import { machineDir } from "./machine.ts"
import { parseSessionMark, type SessionMark } from "./session-version.schema.ts"

const REFRESH_MS = 10 * 60 * 1000
const OWN_BUNDLE = resolve(import.meta.dirname, "../../../../..")

export function sessionVersionsDir(): string {
  return join(machineDir(), "session-versions")
}

function versionOf(bundle: string): string | null {
  try {
    const { version } = JSON.parse(readFileSync(join(bundle, ".claude-plugin", "plugin.json"), "utf8")) as { version?: unknown }
    return typeof version === "string" && version ? version : null
  } catch {
    return null
  }
}

// 그 번들이 작업 폴더의 이동을 아는지. 그 번들로 도는 프로세스는 보드를 고칠 때 사용 표시를 남기고 이동을 기다린다
export const knowsFolderMove = (bundle: string): boolean => existsSync(join(bundle, "skills", "orch", "scripts", "lib", "layout", "folder-move.ts"))

// bin/orch.ts 가 번들을 고르는 차례와 같다. 고르지 못하면 null
async function orchBundle(own: string, env: NodeJS.ProcessEnv): Promise<string | null> {
  if (env.ORCH_SCRIPTS_DIR) return resolve(env.ORCH_SCRIPTS_DIR, "../../..")
  const { selectBundle } = await import("../install-record.ts")
  const chosen = selectBundle(env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude"), own)
  return "error" in chosen ? null : chosen.bundle
}

export function readSessionMark(pid: number, dir = sessionVersionsDir()): SessionMark | null {
  try {
    return parseSessionMark(JSON.parse(readFileSync(join(dir, `${pid}.json`), "utf8")))
  } catch {
    return null
  }
}

function ended(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return false
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ESRCH"
  }
}

function removeEnded(dir: string): void {
  for (const name of readdirSync(dir)) {
    const pid = Number(/^(\d+)\.json$/.exec(name)?.[1] ?? 0)
    if (pid > 0 && ended(pid)) rmSync(join(dir, name), { force: true })
  }
}

type MarkOptions = { fresh?: boolean; now?: Date; env?: NodeJS.ProcessEnv; own?: string; dir?: string }

// 표시를 썼으면 true. fresh 는 세션 시작처럼 쓴 지 얼마 안 됐어도 다시 쓰는 때다
export async function markSession(pid: number, { fresh = false, now = new Date(), env = process.env, own = OWN_BUNDLE, dir = sessionVersionsDir() }: MarkOptions = {}): Promise<boolean> {
  try {
    if (!Number.isInteger(pid) || pid <= 1) return false
    const file = join(dir, `${pid}.json`)
    const written = fresh ? undefined : statSync(file, { throwIfNoEntry: false })
    if (written && Math.abs(now.getTime() - written.mtimeMs) < REFRESH_MS) return false
    const hook = versionOf(own)
    if (hook === null) return false
    const bundle = await orchBundle(own, env)
    const mark: SessionMark = { marked_at: now.toISOString(), hook, orch: bundle && versionOf(bundle), folder: bundle && knowsFolderMove(bundle) ? "all" : "self" }
    const { writeFileAtomic } = await import("../../../../../modules/kit/atomic-write.ts")
    mkdirSync(dir, { recursive: true })
    writeFileAtomic(file, JSON.stringify(mark) + "\n")
    removeEnded(dir)
    return true
  } catch {
    return false
  }
}

// Claude 의 훅이 부른다. Claude 는 훅에 자기 pid 를 CLAUDE_PID 로 준다
export function markClaudeSession(options: MarkOptions = {}): Promise<boolean> {
  return markSession(Number(process.env.CLAUDE_PID) || process.ppid, options)
}

// Codex 의 훅이 부른다. Claude 에서 띄운 Codex 는 CLAUDE_PID 를 물려받으므로 보지 않는다
export function markCodexSession(options: MarkOptions = {}): Promise<boolean> {
  return markSession(process.ppid, options)
}
