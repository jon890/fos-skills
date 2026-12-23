// 검증 하위 에이전트가 `orch worktree verify-add` 로 만든 워크트리의 기록. 스펙: docs/features/repo/verify-worktree/spec.md.
//
// 하위 에이전트가 중간에 끊기면 지우는 단계가 돌지 않아 워크트리가 남는다. 정리 도구(cleanup/steps/worktrees.ts)가
// 이 기록으로 누가 언제 만든 검증 워크트리인지 알아보고 VERIFY_TTL_MS 가 지난 것을 지운다.
//
// 워크트리 자리: <주 checkout>/worktrees/<주 checkout 폴더 이름>/verify-<이름>. 워크트리에서 불러도 주 checkout 기준이다.
// 이름이 이미 `verify-` 로 시작하면 접두사를 다시 붙이지 않는다(`--name verify-x` 가 verify-verify-x 가 되지 않게).
// 기록 자리: <orch 루트>/state/verify-worktrees/<이름>.json. 내용: { name, path(실경로), sha, at(ISO 시각), session }.
// session 은 만든 쪽 세션이다. CLAUDE_CODE_SESSION_ID, ORCA_TERMINAL_HANDLE 가운데 먼저 있는 값이고 없으면 null 이다.
// 이름은 [A-Za-z0-9._-] 로만 쓰고 `.` 으로 시작하지 않는다. 파일 이름과 폴더 이름이 되기 때문이다.
//
// 내보내는 것:
//     VERIFY_TTL_MS      정리 도구가 지우기까지 기다리는 시간(6시간 고정. 스펙 DECISION4)
//     verifyName         이름이 쓸 수 있는 꼴이면 null, 아니면 이유
//     verifyPath         그 이름의 워크트리 경로
//     writeVerifyRecord  기록을 쓴다. 옆 파일에 쓰고 rename 한다
//     readVerifyRecord   그 이름의 기록. 없거나 읽지 못하면 null
//     dropVerifyRecord   기록을 지운다. 없어도 통과한다
//     verifyRecords      모든 기록. 읽지 못한 파일은 건너뛴다
//     verifyRecordAt     그 경로(실경로로 비교)의 기록. 없으면 null

import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { basename, join } from "node:path"
import { realPath } from "../fs.ts"
import { mainCheckout } from "../git.ts"
import { ensure, pathOf } from "../paths.ts"

export type VerifyRecord = { name: string; path: string; sha: string; at: string; session: string | null }

const DIR = "verify-worktrees"
export const VERIFY_TTL_MS = 6 * 60 * 60 * 1000

export function verifyName(name: string): string | null {
  if (!name) return "이름이 비었다"
  if (!/^[\w.-]+$/.test(name) || name.startsWith(".")) return `이름은 영문, 숫자, '.', '_', '-' 로만 쓰고 '.' 으로 시작하지 않는다: ${name}`
  return null
}

export function verifyPath(repo: string, name: string): string {
  const main = mainCheckout(repo)
  return join(main, "worktrees", basename(main), name.startsWith("verify-") ? name : `verify-${name}`)
}

function fileOf(repo: string, name: string, create = false): string {
  return join(create ? ensure("state", repo) : pathOf("state", repo), DIR, `${name}.json`)
}

export function sessionId(env: NodeJS.ProcessEnv = process.env): string | null {
  return env.CLAUDE_CODE_SESSION_ID || env.ORCA_TERMINAL_HANDLE || null
}

export function writeVerifyRecord(repo: string, record: VerifyRecord): void {
  const file = fileOf(repo, record.name, true)
  mkdirSync(join(file, ".."), { recursive: true })
  const tmp = `${file}.${process.pid}.tmp`
  writeFileSync(tmp, `${JSON.stringify({ ...record, path: realPath(record.path) })}\n`, "utf8")
  renameSync(tmp, file)
}

function parse(text: string): VerifyRecord | null {
  let data: unknown
  try {
    data = JSON.parse(text)
  } catch {
    return null
  }
  if (typeof data !== "object" || data === null) return null
  const r = data as Record<string, unknown>
  if (typeof r.name !== "string" || typeof r.path !== "string" || typeof r.sha !== "string" || typeof r.at !== "string") return null
  return { name: r.name, path: r.path, sha: r.sha, at: r.at, session: typeof r.session === "string" ? r.session : null }
}

export function readVerifyRecord(repo: string, name: string): VerifyRecord | null {
  if (verifyName(name)) return null
  try {
    return parse(readFileSync(fileOf(repo, name), "utf8"))
  } catch {
    return null
  }
}

export function dropVerifyRecord(repo: string, name: string): void {
  if (verifyName(name)) return
  rmSync(fileOf(repo, name), { force: true })
}

export function verifyRecords(repo: string): VerifyRecord[] {
  let names: string[]
  try {
    names = readdirSync(join(pathOf("state", repo), DIR))
  } catch {
    return []
  }
  const out: VerifyRecord[] = []
  for (const file of names.sort()) {
    if (!file.endsWith(".json")) continue
    const record = readVerifyRecord(repo, file.slice(0, -".json".length))
    if (record) out.push(record)
  }
  return out
}

export function verifyRecordAt(repo: string, path: string): VerifyRecord | null {
  const target = realPath(path)
  return verifyRecords(repo).find((record) => record.path === target) ?? null
}
