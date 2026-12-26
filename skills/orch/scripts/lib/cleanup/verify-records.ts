// 검증 하위 에이전트가 `orch worktree verify-add` 로 만든 워크트리의 기록. 스펙: docs/features/repo/verify-worktree/spec.md.
//
// 하위 에이전트가 중간에 끊기면 지우는 단계가 돌지 않아 워크트리가 남는다. 정리 도구(cleanup/steps/worktrees.ts)가
// 이 기록으로 누가 언제 만든 검증 워크트리인지 알아보고, 검증이 끝났거나 VERIFY_TTL_MS 가 지난 것을 지운다.
//
// 워크트리 자리: <주 checkout>/worktrees/<주 checkout 폴더 이름>/verify-<이름>. 워크트리에서 불러도 주 checkout 기준이다.
// 이름이 이미 `verify-` 로 시작하면 접두사를 다시 붙이지 않는다(`--name verify-x` 가 verify-verify-x 가 되지 않게).
// 기록 자리: <orch 루트>/state/verify-worktrees/<이름>.json. 형식은 verify-worktrees.schema.ts 가 정의한다.
// 이름은 [A-Za-z0-9._-] 로만 쓰고 `.` 으로 시작하지 않는다. 파일 이름과 폴더 이름이 되기 때문이다.
//
// 내보내는 것:
//     VERIFY_TTL_MS      검증이 끝난 것을 알 수 없을 때 정리 도구가 지우기까지 기다리는 시간(6시간 고정. 스펙 DECISION4)
//     VERIFY_MERGED_MS   HEAD 가 기준 브랜치에 들어간 워크트리를 지우기까지 기다리는 시간(1시간 고정. 스펙 DECISION1)
//     verifyHead         지금 HEAD 와 옮긴 기록. 정리와 verify-remove 가 아래 셋과 함께 쓴다
//     lostCommit         지우면 잃을 수 있는 커밋. 없으면 null
//     listedWorktrees    저장소의 워크트리와 HEAD
//     noteOverlaps       HEAD 가 겹친 검증 워크트리를 찾아 기록의 shared 에 적는다. 만들 때, 지우기 전, 정리를 시작할 때 부른다
//     noteShellClosed    빈 셸을 닫기 전에 그 사실을 기록의 shellClosed 에 적는다. 정리가 부른다
//     innerWorktree      안쪽에 있는 다른 워크트리. 없으면 null
//     trackedChanges     git 이 추적하는 파일에 변경이 있는지. 읽지 못하면 있다고 보지 않고 오류의 첫 줄을 돌려준다
//     verifyName         이름이 쓸 수 있는 꼴이면 null, 아니면 이유
//     verifyPath         그 이름의 워크트리 경로
//     writeVerifyRecord  기록을 쓴다. 옆 파일에 쓰고 rename 한다
//     readVerifyRecord   그 이름의 기록. 없거나 읽지 못하면 null
//     dropVerifyRecord   기록을 지운다. 없어도 통과한다
//     verifyRecords      모든 기록. 읽지 못한 파일은 건너뛴다
//     verifyRecordAt     그 경로(실경로로 비교)의 기록. 없으면 null
//     brokenVerifyRecord 그 폴더의 것일 수 있는데 내용이 깨진 기록 파일. 없으면 null, 지금 읽지 못하면 던진다

import { existsSync, mkdirSync, rmSync } from "node:fs"
import { basename, dirname, join } from "node:path"
import { writeFileAtomic } from "../../../../../modules/kit/atomic-write.ts"
import { namesIn, realPath, savedText, textOf } from "../fs.ts"
import { git, mainCheckout } from "../git.ts"
import { stateFile, type StateFile } from "../state-layout.ts"
import { parseVerifyRecord, type VerifyRecord } from "./verify-worktrees.schema.ts"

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

// 기록을 고쳐 쓴다. 쓰기 바로 앞에서 다시 읽고, 그 사이 지워진 기록은 되살리지 않고 null 을 낸다. change 가 받은 것을 그대로 내면 쓰지 않는다. 쓰지 못하면 던진다
function amendVerifyRecord(repo: string, name: string, change: (now: VerifyRecord) => VerifyRecord): VerifyRecord | null {
  const now = readVerifyRecord(repo, name)
  if (!now) return null
  const next = change(now)
  if (next !== now) writeVerifyRecord(repo, next)
  return next
}

export function readVerifyRecord(repo: string, name: string): VerifyRecord | null {
  if (verifyName(name)) return null
  const raw = textOf(fileOf(repo, name))
  if (raw === null) return null
  try {
    return parseVerifyRecord(JSON.parse(raw))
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

// 그 폴더의 것일 수 있는데 내용이 깨진 기록 파일. 없으면 null 이다. `verify-x` 폴더의 기록은 x.json 일 수도 verify-x.json 일 수도 있다.
// 권한이나 입출력 오류로 지금 읽지 못하면 던진다. 풀릴 수 있어 깨진 것과 다르다
export function brokenVerifyRecord(repo: string, path: string): string | null {
  const folder = basename(path)
  if (!folder.startsWith("verify-")) return null
  const found = [folder.slice("verify-".length), folder].filter((name) => !verifyName(name)).find((name) => savedText(fileOf(repo, name)) !== null && readVerifyRecord(repo, name) === null)
  return found === undefined ? null : `${fileOf(repo, found)}`
}

// 검증 워크트리의 지금 HEAD. HEAD 나 그 기록(reflog)을 읽지 못하면 null 이고 부르는 쪽이 남긴다.
//   moved    만든 커밋과 다르다
//   since    HEAD 를 마지막으로 옮긴 시각(ms). reflog 는 초까지만 적어 그 초의 끝으로 본다. 만들 때도 한 줄이 남는다
//   commits  reflog 에 나온 커밋. 겹치는 것은 뺀다
export type VerifyHead = { sha: string; moved: boolean; since: number; commits: string[] }

export function verifyHead(path: string, record: VerifyRecord): VerifyHead | null {
  const head = git(path, ["rev-parse", "HEAD"])
  const log = git(path, ["reflog", "show", "--format=%H %gd", "--date=unix", "HEAD"])
  if (head.code !== 0 || log.code !== 0) return null
  const entries = log.stdout.split("\n").filter(Boolean)
  const parsed = entries.map((line) => /^([0-9a-f]{40,64}) HEAD@\{(\d+)\}$/.exec(line))
  if (parsed.length === 0 || parsed.some((entry) => entry === null)) return null
  const sha = head.stdout.trim()
  const moves = parsed.map((entry) => ({ sha: entry![1], at: Number(entry![2]) * 1000 + 999 }))
  // 가장 최근 줄이 지금 HEAD 가 아니면 기록이 빠진 것이라 언제 옮겼는지 알 수 없다
  if (moves[0].sha !== sha) return null
  return { sha, moved: sha !== record.sha, since: Math.max(...moves.map((move) => move.at)), commits: [...new Set(moves.map((move) => move.sha))] }
}

// 지우면 잃을 수 있는 커밋. 없으면 null 이다. 조회에 실패한 커밋도 잃을 것으로 본다.
//   움직인 HEAD 는 원격 추적 브랜치에 있어야 하고, reflog 의 나머지 커밋은 로컬 브랜치에 있어도 된다.
//   처음 만든 커밋은 reflog 에서 보지 않는다. 워크트리에서 만든 커밋이 아니고, 강제 푸시나 머지 뒤 브랜치 삭제로 어느 참조에도 없는 것이 보통이다
//   remotes 는 원격에 있다는 근거로 쓸 ref 다. 정리는 이번에 받은 것만 준다
export function lostCommit(path: string, record: VerifyRecord, head: VerifyHead, remotes: string[] = ["refs/remotes/"]): string | null {
  const referenced = (sha: string, ...refs: string[]): boolean => {
    // 패턴이 없으면 git 은 모든 ref 를 본다
    if (!refs.length) return false
    const found = git(path, ["for-each-ref", "--contains", sha, "--format=%(refname)", ...refs])
    return found.code === 0 && found.stdout.trim() !== ""
  }
  if (head.moved && !referenced(head.sha, ...remotes)) return head.sha
  return head.commits.find((sha) => sha !== record.sha && !referenced(sha, "refs/heads/", ...remotes)) ?? null
}

// 저장소의 워크트리 목록. 읽지 못하면 null 이다. detached 는 브랜치 없이 커밋을 꺼낸 것이다
export type ListedWorktree = { path: string; sha: string; detached: boolean }

export function listedWorktrees(repo: string): ListedWorktree[] | null {
  const listed = git(repo, ["worktree", "list", "--porcelain"])
  if (listed.code !== 0) return null
  return listed.stdout
    .split("\n\n")
    .map((block) => block.split("\n"))
    .filter((lines) => lines[0].startsWith("worktree "))
    .map((lines) => ({
      path: realPath(lines[0].slice("worktree ".length)),
      sha: lines.find((line) => line.startsWith("HEAD "))?.slice("HEAD ".length) ?? "",
      detached: lines.includes("detached"),
    }))
}

// HEAD 가 겹친 검증 워크트리. paths 는 겹친 것의 경로이고, save 이면 기록의 shared 에도 적는다. 하나라도 적지 못하면 saved 가 false 다.
// 겹쳤다는 것은 지금 HEAD 를 다른 검증 워크트리가 거쳐 갔거나(만든 커밋, HEAD reflog), 다른 detached 워크트리가 꺼내 두었다는 뜻이다.
// 폴더가 이미 사라진 기록도 만든 커밋으로 센다. 결과를 적고 git 명령으로 직접 지운 것일 수 있다
export function noteOverlaps(repo: string, listed: ListedWorktree[], save: boolean): { paths: Set<string>; saved: boolean } {
  const records = verifyRecords(repo)
  const traces = [
    ...listed.filter((worktree) => worktree.detached).map(({ path, sha }) => ({ path, commits: [sha] })),
    ...records.map((record) => ({ path: record.path, commits: [record.sha, ...((existsSync(record.path) && verifyHead(record.path, record)?.commits) || [])] })),
  ]
  const paths = new Set<string>()
  let saved = true
  for (const { name, path } of records) {
    const sha = listed.find((worktree) => worktree.path === path)?.sha
    if (!sha || !traces.some((trace) => trace.path !== path && trace.commits.includes(sha))) continue
    paths.add(path)
    if (!save) continue
    try {
      amendVerifyRecord(repo, name, (now) => (now.shared?.includes(sha) ? now : { ...now, shared: [...(now.shared ?? []), sha] }))
    } catch {
      saved = false
    }
  }
  return { paths, saved }
}

// 정리가 빈 셸을 닫는다는 사실을 기록에 적고 고친 기록을 낸다. 적지 못했거나 기록이 없어졌으면 null 이고 부르는 쪽이 셸을 닫지 않는다
export function noteShellClosed(repo: string, name: string): VerifyRecord | null {
  try {
    return amendVerifyRecord(repo, name, (now) => (now.shellClosed ? now : { ...now, shellClosed: true }))
  } catch {
    return null
  }
}

// path 안쪽에 있는 다른 워크트리. git 이 무시하는 폴더에 있으면 status 에 보이지 않고 함께 지워진다
export function innerWorktree(listed: ListedWorktree[], path: string): string | null {
  const outer = `${realPath(path)}/`
  return listed.find((worktree) => worktree.path.startsWith(outer))?.path ?? null
}

// git 이 추적하는 파일의 변경을 읽은 결과. unread 는 git status 가 실패한 것이고, line 은 오류의 첫 줄이다
export type TrackedState = { kind: "clean" } | { kind: "dirty" } | { kind: "unread"; line: string }

function firstErrorLine(text: string): string {
  return (
    text
      .split("\n")
      .find((row) => row.trim() !== "")
      ?.trim() || "오류 글이 없다"
  )
}

// 서브모듈을 무시하는 설정이 있어도 그 변경을 본다. 읽지 못하면 있다고 보지 않고 오류의 첫 줄을 돌려준다
export function trackedChanges(path: string): TrackedState {
  const status = git(path, ["status", "--porcelain", "--ignore-submodules=none"])
  if (status.code !== 0) return { kind: "unread", line: firstErrorLine(status.stderr) }
  const changed = status.stdout.split("\n").some((line) => line !== "" && !line.startsWith("??"))
  return { kind: changed ? "dirty" : "clean" }
}
