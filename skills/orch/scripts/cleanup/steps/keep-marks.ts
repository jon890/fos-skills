// 남김 표시(git worktree lock)를 읽어 조건이 찬 것을 푼다. 판정은 lib/cleanup/keep-until.ts, 조건을 적은 관리 기록은 lib/cleanup/keep-records.ts 가 갖는다.
// 기록이 지금 잠금 파일의 것일 때만 조건을 보고, 폴더가 없는 워크트리의 표시는 조건이 차도 풀지 않는다. PR 의 상태는 기록에 적힌 저장소의 것만 쓴다.
// 조건 없는 표시의 이유에 이 저장소의 PR 번호가 있으면 모두 끝났는지도 적는다. 이번 정리가 이미 읽은 것을 쓰고, 나머지는 저장소마다 하루에 한 번만 묶어 묻는다.
// 표시마다 표시한 때와 저절로 풀리지 않는 까닭을 orphans.json 의 marks 에 적는다. 오래 남은 표시를 알리는 것은 lib/cleanup/orphan-notice.ts 다.
// 이번 정리가 같은 저장소에서 이미 읽은 PR 을 먼저 쓰고, 나머지만 저장소마다 묶어 한 번 묻는다. 읽지 못한 번호는 다음 차례가 다시 묻는다.

import { existsSync } from "node:fs"
import { join } from "node:path"
import type { KeepRecord } from "../../lib/cleanup/keep-records.schema.ts"
import { readKeep, sameKeep } from "../../lib/cleanup/keep-records.ts"
import { judgeMark, prsIn, updateMarks, type MarkState } from "../../lib/cleanup/keep-until.ts"
import { appendHistory, GRACE_MS, loadOrphans, saveEntries } from "../../lib/cleanup/orphan-record.ts"
import type { Entries, Marks } from "../../lib/cleanup/orphans.schema.ts"
import { originRepository } from "../../lib/distribution/multi-mac-policy.ts"
import { realPath } from "../../lib/fs.ts"
import { oneLine } from "../../lib/output.ts"
import { refsIn, statesIn } from "../../lib/pr/pr-lookup.ts"
import { lookupOf } from "./prs.ts"
import { git, lockedWorktrees, worktrees, type Log } from "./shared.ts"

const refKey = (ref: { host: string; slug: string }): string => `${ref.host}/${ref.slug}`
const prKey = (pr: { host: string; slug: string; pr: number }): string => `${refKey(pr)}#${pr.pr}`

// prKey 마다 state. 읽지 못한 것은 담지 않는다
function prStates(repo: string, records: readonly (KeepRecord | null)[]): Map<string, string> {
  const prs = records.flatMap((record) => (record && "pr" in record.until ? [record.until] : []))
  const states = new Map<string, string>()
  for (const ref of new Map(prs.map((pr) => [refKey(pr), pr])).values()) {
    const numbers = prs.filter((pr) => refKey(pr) === refKey(ref)).map(({ pr }) => pr)
    const known = lookupOf(repo).knownStates(ref)
    const asked = statesIn(
      ref,
      numbers.filter((pr) => !known.has(pr)),
      repo,
    )
    for (const [pr, state] of [...known, ...asked]) states.set(prKey({ ...ref, pr }), state)
  }
  return states
}

// 조건 없는 표시(paths)의 이유에 적힌 이 저장소의 PR 이 모두 끝났는지 적은 marks. 물었으면 asked 가 참이다.
// 번호는 origin 의 저장소 것으로 읽고 상태도 그 저장소에서만 읽는다. GH_REPO 가 다른 저장소를 고를 수 있어서다. origin 을 확인하지 못하면 적지 않는다.
// 이미 읽은 상태로 정해지지 않는 번호는 앞에 물은 때부터 하루가 지났을 때만 묻는다. 물어도 읽지 못한 번호가 있으면 끝난 것으로 적지 않는다
function withEndedPrs(repo: string, marks: Marks, paths: readonly string[], askedAt: string | undefined, now: number): { marks: Marks; asked: boolean } {
  // 번호가 적힌 이유가 없으면 origin 도 읽지 않는다
  const unsent = paths.filter((path) => !marks[path].ended_notified_at && /[#/]\d/.test(marks[path].lock))
  const origin = unsent.length ? originRepository(repo) : null
  if (!origin) return { marks, asked: false }
  const home = { host: origin.host, slug: origin.repo }
  const wanted = unsent.map((path) => ({ path, numbers: prsIn(marks[path].lock, home) })).filter(({ numbers }) => numbers.length)
  if (!wanted.length) return { marks, asked: false }
  // 이슈 번호면 null 이다
  const states = new Map<number, string | null>(lookupOf(repo).knownStates(home))
  const settled = (numbers: readonly number[]) => numbers.every((n) => states.has(n)) || numbers.some((n) => states.get(n) === "OPEN")
  const left = wanted.filter(({ numbers }) => !settled(numbers)).flatMap(({ numbers }) => numbers.filter((n) => !states.has(n)))
  const asked = left.length > 0 && !(askedAt !== undefined && now - Date.parse(askedAt) < GRACE_MS)
  if (asked) for (const [n, { kind, state }] of refsIn(home, left, repo)) states.set(n, kind === "pr" ? state : null)
  const next = { ...marks }
  for (const { path, numbers } of wanted) {
    if (!asked && !settled(numbers)) continue
    const { ended: _, ...mark } = marks[path]
    const prs = numbers.filter((n) => states.get(n))
    const done = prs.length > 0 && numbers.every((n) => states.has(n) && states.get(n) !== "OPEN")
    next[path] = { ...mark, ...(done && { ended: prs.map((n) => `PR #${n} ${states.get(n) === "MERGED" ? "머지" : "닫힘"}`).join(", ") }) }
  }
  return { marks: next, asked }
}

// 워크트리의 `.git` 이 보이는지
const hasTree = (path: string): boolean => existsSync(join(path, ".git"))

const orUndefined = <T extends object>(value: T): T | undefined => (Object.keys(value).length ? value : undefined)

// entries 는 이번 판정의 항목이다. 푸는 워크트리의 항목은 표시한 것으로 판정돼 이미 빠졌고, 판정한 뒤에 바뀐 것까지 지워 유예를 처음부터 센다
export function releaseMarks(repo: string, entries: Entries, apply: boolean, log: Log, now = Date.now()): void {
  const locks = lockedWorktrees(repo)
  if (!locks) return log("남김 표시 확인 건너뜀: git worktree 목록을 읽지 못했다")
  const read = [...locks].map(([path, lock]) => ({ path, lock, ...readKeep(repo, path) }))
  const states = prStates(
    repo,
    read.map(({ record }) => record),
  )
  const judge = ({ path, lock, record, unread }: (typeof read)[number]): MarkState => {
    if (unread) return { kind: "wait" }
    const until = record?.until ?? null
    const state = judgeMark(lock, until, until && "pr" in until ? states.get(prKey(until)) : undefined, now)
    // 떼어 둔 디스크처럼 `.git` 이 보이지 않는 워크트리는 표시가 없으면 git worktree prune 이 등록과 HEAD 를 바로 지운다. git 은 폴더가 아니라 `.git` 을 본다
    return state.kind === "release" && !hasTree(path) ? { kind: "stuck", why: `조건은 찼지만(${state.why}) 폴더나 그 안의 .git 이 없어 풀지 않았다. 풀면 git 이 등록을 지운다` } : state
  }
  const found = read.map((mark) => ({ ...mark, state: judge(mark) }))
  const saved = loadOrphans(repo)
  let marks = updateMarks(saved.marks ?? {}, found, now)
  const branches = new Map(worktrees(repo).map(([path, branch]) => [realPath(path), branch]))
  let released = Object.fromEntries(Object.entries(saved.released ?? {}).filter(([path, at]) => branches.has(path) && !locks.has(path) && now - Date.parse(at) < GRACE_MS))
  if (apply) {
    const loose = found.filter(({ record, state }) => !record && state.kind === "stuck").map(({ path }) => path)
    const judged = withEndedPrs(repo, marks, loose, saved.mark_prs_at, now)
    marks = judged.marks
    saveEntries(repo, entries, { marks: orUndefined(marks), released: orUndefined(released), ...(judged.asked && { mark_prs_at: new Date(now).toISOString() }) })
  }
  for (const { path, record, state } of found) {
    if (state.kind !== "release" || !record) continue
    if (!apply) {
      log(`남김 표시를 풀 것 ${path}: ${state.why}`)
      continue
    }
    const branch = branches.get(path) ?? ""
    // 앞의 조회에 걸린 시간만큼 유예가 짧아지지 않게 시각을 새로 읽는다
    const at = new Date().toISOString()
    delete entries[path]
    if (branch) delete entries[`branch:${branch}`]
    // 풀기 앞에 적는다. 풀고 나서 끊기면 유예 없이 지우는 정리가 이 워크트리를 바로 지울 수 있다
    released = { ...released, [path]: at }
    saveEntries(repo, entries, { released })
    // 판정한 뒤에 사람이 풀었거나 다시 표시했으면 이 조건의 것이 아니다. 이유가 같아도 잠금 파일이 다르다.
    // released 는 그대로 둔다. 다시 표시한 것이면 다음 차례가 지우고, 푼 것이면 하루 더 남을 뿐이다
    if (!sameKeep(repo, record)) {
      log(`남김 표시를 풀지 않는다 ${path}: 확인하는 사이 표시가 바뀌었다`)
      continue
    }
    if (!hasTree(path)) {
      log(`남김 표시를 풀지 않는다 ${path}: 확인하는 사이 폴더나 그 안의 .git 이 사라졌다`)
      continue
    }
    const done = git(repo, "worktree", "unlock", path)
    if (done.code !== 0) {
      log(`남김 표시 풀기 실패 ${path}: ${oneLine(done.err)}`)
      continue
    }
    log(`남김 표시 풂 ${path}: ${state.why}`)
    const { [path]: _, ...rest } = marks
    marks = rest
    saveEntries(repo, entries, { marks: orUndefined(marks), unmarked: [...(loadOrphans(repo).unmarked ?? []), { path, reason: record.reason, until: state.why, at }] })
    const tip = branch ? git(repo, "rev-parse", "--verify", "-q", `refs/heads/${branch}`) : git(path, "rev-parse", "--verify", "-q", "HEAD")
    appendHistory(repo, [{ at, event: "unmarked", key: path, branch, tip: tip.out, reason: `남김 표시의 조건이 찼다: ${state.why}` }])
  }
}
