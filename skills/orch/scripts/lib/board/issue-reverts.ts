// 머지된 PR 이 되돌려졌는지 본다(docs/features/board/board-refresh/design.md 의 「PR 에 끝난 조건을 적는 형식」).
// 되돌림은 두 곳에서 찾는다. PR 본문의 `Reverts <owner>/<repo>#<번호>` 와 기본 브랜치 커밋의 `This reverts commit <머지 커밋>` 이다.
// 되돌림을 다시 되돌렸으면 되돌리지 않은 것으로 센다. 문구 없이 코드를 직접 고쳐 되돌린 것은 찾지 못한다.
import { revertedCommits } from "../../core/issue-text.ts"
import { git } from "../git.ts"
import { readPrFacts, type PrFact, type Query } from "../github/condition-query.ts"
import { baseRefspec, retryRefLock } from "../pr/merge-readiness.ts"

const GIT_MS = 10_000

// 되돌린 기본 브랜치 커밋과, 그 글이 가리키는 커밋. target 은 글에 적힌 해시라 짧을 수 있다
export type Revert = { sha: string; target: string }
// unknown 이면 되돌렸는지 확인하지 못했다. 근거로 세지 않는다
export type RevertState = "standing" | "undone" | "unknown"

// 되돌림의 관계만으로 정한다. contains 는 병합 커밋 merge 가 그 커밋을 들여왔는지다
export function revertStates(facts: ReadonlyMap<number, PrFact>, reverts: Revert[], contains: (merge: string, sha: string) => boolean): (n: number) => RevertState {
  const names = (commit: string, target: string) => commit.startsWith(target)
  // 되돌리는 쪽 하나라도 살아 있으면 되돌려졌다
  const judge = (reverters: RevertState[]): RevertState => (reverters.includes("standing") ? "undone" : reverters.includes("unknown") ? "unknown" : "standing")
  const commitState = (sha: string, path: string[]): RevertState => {
    if (path.includes(sha)) return "unknown"
    const seen = [...path, sha]
    const direct = reverts.filter((r) => names(sha, r.target) || contains(r.target, sha)).map((r) => commitState(r.sha, seen))
    // 되돌림 PR 이 들여온 커밋이면 그 PR 이 되돌려졌는지도 본다
    const carried = [...facts.values()].filter((pr) => pr.commit && (pr.commit === sha || contains(pr.commit, sha))).flatMap((pr) => byPrs(pr, seen))
    return judge([...direct, ...carried])
  }
  const byPrs = (pr: PrFact, path: string[]): RevertState[] => (pr.revertedBy === null ? ["unknown"] : pr.revertedBy.map((n) => prState(n, path)))
  const prState = (n: number, path: string[]): RevertState => {
    const pr = facts.get(n)
    if (!pr || path.includes("#" + n)) return "unknown"
    const seen = [...path, "#" + n]
    return judge([...byPrs(pr, seen), ...reverts.filter((r) => pr.commit && names(pr.commit, r.target)).map((r) => commitState(r.sha, seen))])
  }
  return (n) => prState(n, [])
}

// 기본 브랜치를 새로 받아 되돌림 커밋을 찾는다. 받지 못하면 던진다. 옛 기록으로는 방금 되돌린 PR 을 놓친다
export function readRevertCommits(repo: string, base: string): Revert[] {
  if (retryRefLock(() => git(repo, ["fetch", "-q", "origin", baseRefspec(base)], { timeoutMs: GIT_MS })).code !== 0) throw new Error("기본 브랜치를 새로 받지 못해 되돌린 PR 이 있는지 확인하지 못했다")
  const log = git(repo, ["log", "-F", "--grep=This reverts commit", "--format=%H%x00%B%x01", `refs/remotes/origin/${base}`], { timeoutMs: GIT_MS })
  if (log.code !== 0) throw new Error("기본 브랜치의 되돌림 커밋을 읽지 못했다")
  return log.stdout.split("\x01").flatMap((row) => {
    const [sha, message] = row.trimStart().split("\0")
    return message === undefined ? [] : revertedCommits(message).map((target) => ({ sha, target }))
  })
}

// 병합 커밋이 첫 부모에 더한 커밋인지. 병합 커밋이 아니거나 찾지 못하면 거짓이다
function containsIn(repo: string): (merge: string, sha: string) => boolean {
  const known = new Map<string, Set<string>>()
  return (merge, sha) => {
    if (!known.has(merge)) {
      const listed = git(repo, ["rev-list", `${merge}^1..${merge}`], { timeoutMs: GIT_MS })
      known.set(merge, new Set(listed.code === 0 ? listed.stdout.split("\n").filter(Boolean) : []))
    }
    return known.get(merge)!.has(sha)
  }
}

// 되돌림 PR 과 그 PR 을 다시 되돌린 PR 까지 읽어 facts 에 더하고, PR 이 되돌려졌는지 정하는 함수를 돌려준다. commits 는 readRevertCommits 의 값이다
export async function readRevertStates(repo: string, slug: string, facts: Map<number, PrFact>, commits: Revert[], query: Query): Promise<(n: number) => RevertState> {
  for (;;) {
    const missing = [...new Set([...facts.values()].flatMap((pr) => pr.revertedBy ?? []))].filter((n) => !facts.has(n))
    if (!missing.length) break
    for (const fact of (await readPrFacts(slug, missing, query)).facts) facts.set(fact.number, fact)
  }
  return revertStates(facts, commits, containsIn(repo))
}

// PR 번호만 알 때 되돌려졌는지 새로 읽는다
export async function checkReverts(repo: string, slug: string, numbers: number[], query: Query): Promise<(n: number) => RevertState> {
  const { base, facts } = await readPrFacts(slug, numbers, query)
  return await readRevertStates(repo, slug, new Map(facts.map((pr) => [pr.number, pr])), readRevertCommits(repo, base), query)
}
