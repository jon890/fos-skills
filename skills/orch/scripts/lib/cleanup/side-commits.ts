// 브랜치 워크트리에서 브랜치 밖에 만들고 두고 간 커밋을 찾는다. `git switch --detach` 로 커밋한 뒤 브랜치로 돌아오면 끝 커밋과 상태는 그대로이고
// HEAD reflog 만 그 커밋을 가리킨다. 워크트리를 지우면 reflog 도 사라져 되찾기 어렵다.
// 규칙은 docs/features/orch/orphan-cleanup/design.md 의 "브랜치 밖의 커밋" 이 갖는다. 임시 워크트리는 temp-commits.ts 가 거쳐 간 커밋을 모두 본다.

import { git } from "../git.ts"
import { oneLine } from "../output.ts"
import { block, PASS, unknown, type Check } from "./orphan-judge.ts"
import { MISS_MAX, type RemoteCheck } from "./temp-commits.ts"

type Move = { sha: string; text: string }

// 다른 자리로 옮긴 줄. `git rebase <기준> <브랜치>` 는 checkout 줄 없이 옮기고, 이미 최신이면 `rebase: checkout <브랜치>` 하나만 남긴다.
// 글은 `<동작>: <커밋 제목>` 이다. 제목이 옮긴 줄처럼 보여도 걸리지 않게 첫 `: ` 앞의 동작만 본다
const LEFT = /^checkout: moving from |^(?:rebase|pull)[^(:]*\(start\): |^rebase[^(:]*: checkout /
// HEAD 를 옮기기만 하고 커밋을 만들지 않는 줄. 모르는 글은 만든 것으로 본다
const MOVE_ONLY = /^$|^(?:checkout|reset|clone|branch|Branch)\b|^(?:rebase|pull)[^(:]*\((?:finish|abort)\): |^(?:merge|pull) [^:]*: Fast-forward$/

// 커밋을 만든 뒤 다른 자리로 옮기며 두고 간 끝 커밋. moves 는 최근 것부터다.
// 그 앞의 커밋은 끝 커밋의 이력에 있고, 그 자리에서 되돌리거나 고쳐 쓴 커밋은 사용자가 뺀 것이다.
// 어느 브랜치에 있었는지는 이 기록만으로 가릴 수 없다(`git switch --detach feat` 도 `to feat` 로 적힌다). 부르는 쪽이 브랜치의 기록과 견준다
export function sideShas(moves: readonly Move[]): string[] {
  const found = new Set<string>()
  let made = false
  let tip = ""
  for (const { sha, text } of [...moves].reverse()) {
    if (LEFT.test(text)) {
      if (made) found.add(tip)
      made = false
    } else if (!MOVE_ONLY.test(text)) made = true
    tip = sha
  }
  return [...found]
}

// 두 꼴로 나눠 읽는다. 메모리 git 가짜가 아는 꼴이고, 읽는 사이 HEAD 가 움직인 것은 줄 수로 안다
function movesOf(at: string): Move[] {
  const read = (...args: string[]) => {
    const done = git(at, ["reflog", "show", ...args, "HEAD"])
    if (done.code !== 0) throw new Error(oneLine(done.stderr) || `종료 코드 ${done.code}`)
    return done.stdout.split("\n").slice(0, -1)
  }
  const shas = read("--format=%H %gd", "--date=unix").map((row) => row.split(" ")[0])
  const texts = read("--format=%gs")
  if (shas.length !== texts.length) throw new Error("읽는 사이 HEAD 가 움직였다")
  return shas.map((sha, i) => ({ sha, text: texts[i] }))
}

// 로컬 브랜치마다의 기록에 있는 커밋. 브랜치에서 만들었다 뺀 것이거나, 이 워크트리를 지워도 그 브랜치의 기록에 남는다
function onBranches(repo: string): Set<string> {
  const done = git(repo, ["log", "-g", "--branches", "--format=%H"])
  if (done.code !== 0) throw new Error(oneLine(done.stderr) || `종료 코드 ${done.code}`)
  return new Set(done.stdout.split("\n"))
}

// at 은 워크트리나 그 등록 자리다. kept 는 그 커밋이 기준이나 원격에 있는지다.
// rewritten 은 그 커밋의 이력이 rebase 로 해시만 바뀌어 tips 에 모두 있는지다. 함께 작업한 브랜치가 머지되어 지워지면 rebase 전 커밋이 어느 기록에도 없다
// 옮긴 기록이 비었으면 볼 것이 없어 통과한다. 오래되어 git 이 비운 기록은 워크트리를 남겨도 되찾을 길이 없다
type SideCommits = { lost: string[]; unread: string | null }

export function sideCommits(repo: string, at: string, kept: (sha: string) => RemoteCheck, rewritten: (sha: string, tips: string[]) => boolean, firstOnly = false): SideCommits {
  let missed = 0
  const safe: string[] = []
  const lost: string[] = []
  let unread: string | null = null
  try {
    const left = sideShas(movesOf(at))
    const logged = left.length ? onBranches(repo) : new Set<string>()
    for (const sha of left) {
      if (logged.has(sha)) continue
      const local = git(repo, ["for-each-ref", "--contains", sha, "--format=%(refname)", "refs/heads/", "refs/tags/"])
      if (local.code !== 0) throw new Error(oneLine(local.stderr) || `종료 코드 ${local.code}`)
      const seen: RemoteCheck = local.stdout.trim() ? { on: true } : kept(sha)
      if (seen.on) safe.push(sha)
      else if (seen.on === false) lost.push(sha)
      if (seen.on !== null) continue
      unread = `브랜치 밖에서 만든 커밋 ${sha.slice(0, 12)} 이 원격에 있는지 확인하지 못했다: ${seen.why}`
      // GitHub 가 죽었을 때 커밋마다 묻지 않는다
      if (++missed >= MISS_MAX) break
    }
    const gone: string[] = []
    for (const sha of lost) {
      if (safe.length && rewritten(sha, safe)) continue
      gone.push(sha)
      if (firstOnly) break
    }
    return { lost: gone, unread }
  } catch (e) {
    return { lost: [], unread: `HEAD 를 옮긴 기록(reflog)을 확인하지 못했다: ${oneLine((e as Error).message)}` }
  }
}

export function sideCheck(repo: string, at: string, kept: (sha: string) => RemoteCheck, rewritten: (sha: string, tips: string[]) => boolean): Check {
  const { lost, unread } = sideCommits(repo, at, kept, rewritten, true)
  if (lost.length) return block(`브랜치 밖에서 만든 커밋이 원격에 없다: ${lost[0].slice(0, 12)}`)
  return unread ? unknown(unread) : PASS
}
