// 검증 하위 에이전트가 `orch worktree verify-add` 로 만든 워크트리의 기록. 스펙: docs/features/repo/verify-worktree/spec.md.
//
// 하위 에이전트가 중간에 끊기면 지우는 단계가 돌지 않아 워크트리가 남는다. 정리 도구(cleanup/steps/worktrees.ts)가
// 이 기록으로 누가 언제 만든 검증 워크트리인지 알아보고, 검증이 끝났거나 VERIFY_TTL_MS 가 지난 것을 지운다.
//
// 워크트리 자리: <주 checkout>/worktrees/<주 checkout 폴더 이름>/verify-<이름>. 워크트리에서 불러도 주 checkout 기준이다.
// 이름이 이미 `verify-` 로 시작하면 접두사를 다시 붙이지 않는다(`--name verify-x` 가 verify-verify-x 가 되지 않게).
// 기록 자리: <orch 루트>/state/verify-worktrees/<이름>.json. 내용: { name, path(실경로), sha, at(ISO 시각), session }.
// session 은 만든 쪽 세션이다. CLAUDE_CODE_SESSION_ID, ORCA_TERMINAL_HANDLE 가운데 먼저 있는 값이고 없으면 null 이다.
// 이름은 [A-Za-z0-9._-] 로만 쓰고 `.` 으로 시작하지 않는다. 파일 이름과 폴더 이름이 되기 때문이다.
//
// 내보내는 것:
//     VERIFY_TTL_MS      검증이 끝난 것을 알 수 없을 때 정리 도구가 지우기까지 기다리는 시간(6시간 고정. 스펙 DECISION4)
//     VERIFY_MERGED_MS   HEAD 가 기준 브랜치에 들어간 워크트리를 지우기까지 기다리는 시간(1시간 고정. 스펙 DECISION1)
//     verifyHead         지금 HEAD 와, 만든 커밋에서 움직였는지, 지우면 잃을 커밋인지. 정리와 verify-remove 가 함께 쓴다
//     trackedChanges     git 이 추적하는 파일에 변경이 있는지. 읽지 못하면 있다고 본다
//     verifyName         이름이 쓸 수 있는 꼴이면 null, 아니면 이유
//     verifyPath         그 이름의 워크트리 경로
//     writeVerifyRecord  기록을 쓴다. 옆 파일에 쓰고 rename 한다
//     readVerifyRecord   그 이름의 기록. 없거나 읽지 못하면 null
//     dropVerifyRecord   기록을 지운다. 없어도 통과한다
//     verifyRecords      모든 기록. 읽지 못한 파일은 건너뛴다
//     verifyRecordAt     그 경로(실경로로 비교)의 기록. 없으면 null

import { mkdirSync, rmSync } from "node:fs"
import { basename, dirname, join } from "node:path"
import { writeFileAtomic } from "../../../../../modules/kit/atomic-write.ts"
import { namesIn, realPath, textOf } from "../fs.ts"
import { git, mainCheckout } from "../git.ts"
import { stateFile, type StateFile } from "../state-layout.ts"

export type VerifyRecord = { name: string; path: string; sha: string; at: string; session: string | null }

const DIR = "verify-worktrees"
export const VERIFY_TTL_MS = 6 * 60 * 60 * 1000
export const VERIFY_MERGED_MS = 60 * 60 * 1000

export function verifyName(name: string): string | null {
  if (!name) return "이름이 비었다"
  if (!/^[\w.-]+$/.test(name) || name.startsWith(".")) return `이름은 영문, 숫자, '.', '_', '-' 로만 쓰고 '.' 으로 시작하지 않는다: ${name}`
  return null
}

export function verifyPath(repo: string, name: string): string {
  const main = mainCheckout(repo)
  return join(main, "worktrees", basename(main), name.startsWith("verify-") ? name : `verify-${name}`)
}

function fileOf(repo: string, name: string): StateFile {
  return stateFile(repo, DIR, `${name}.json`)
}

export function sessionId(env: NodeJS.ProcessEnv = process.env): string | null {
  return env.CLAUDE_CODE_SESSION_ID || env.ORCA_TERMINAL_HANDLE || null
}

export function writeVerifyRecord(repo: string, record: VerifyRecord): void {
  fileOf(repo, record.name).write((file) => {
    mkdirSync(dirname(file), { recursive: true })
    writeFileAtomic(file, `${JSON.stringify({ ...record, path: realPath(record.path) })}\n`)
  })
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
  const raw = textOf(fileOf(repo, name))
  if (raw === null) return null
  try {
    return parse(raw)
  } catch {
    return null
  }
}

export function dropVerifyRecord(repo: string, name: string): void {
  if (verifyName(name)) return
  fileOf(repo, name).read((file) => rmSync(file, { force: true }))
}

export function verifyRecords(repo: string): VerifyRecord[] {
  const out: VerifyRecord[] = []
  for (const file of namesIn(stateFile(repo, DIR)).sort()) {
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

// lost 는 움직인 HEAD 가 원격 추적 브랜치 어디에도 없다는 뜻이다. 지우면 그 커밋을 잃을 수 있다. HEAD 를 읽지 못하면 null 이다
export type VerifyHead = { sha: string; moved: boolean; lost: boolean }

export function verifyHead(path: string, record: VerifyRecord): VerifyHead | null {
  const head = git(path, ["rev-parse", "HEAD"])
  if (head.code !== 0) return null
  const sha = head.stdout.trim()
  if (sha === record.sha) return { sha, moved: false, lost: false }
  const remote = git(path, ["for-each-ref", "--contains", sha, "--format=%(refname)", "refs/remotes/"])
  return { sha, moved: true, lost: remote.code !== 0 || remote.stdout.trim() === "" }
}

export function trackedChanges(path: string): boolean {
  const status = git(path, ["status", "--porcelain"])
  return status.code !== 0 || status.stdout.split("\n").some((line) => line !== "" && !line.startsWith("??"))
}
