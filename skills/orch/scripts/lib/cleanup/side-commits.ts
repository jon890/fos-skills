// 브랜치 워크트리에서 브랜치 밖에 만든 커밋을 찾는다. `git switch --detach` 로 커밋한 뒤 브랜치로 돌아오면 끝 커밋과 상태는 그대로이고
// HEAD reflog 만 그 커밋을 가리킨다. 워크트리를 지우면 reflog 도 사라져 되찾기 어렵다.
// 규칙은 docs/features/orch/orphan-cleanup/design.md 의 "브랜치 밖의 커밋" 이 갖는다. 임시 워크트리는 temp-commits.ts 가 거쳐 간 커밋을 모두 본다.

import { git } from "../git.ts"
import { oneLine } from "../output.ts"
import { block, PASS, unknown, type Check } from "./orphan-judge.ts"
import { MISS_MAX, type RemoteCheck } from "./temp-commits.ts"

type Move = { sha: string; text: string }

const STEP = /^(?:rebase|pull)\b.*\((start|finish|abort)\):/

// HEAD 를 옮긴 줄(최근 것부터)에서 브랜치에 있지 않을 때 있던 커밋. 브랜치에서 되돌리거나 고쳐 쓴 커밋은 사용자가 그 브랜치에서 뺀 것이라 넣지 않는다
export function sideShas(moves: readonly Move[], branch: string): string[] {
  const names = new Set([branch])
  const found = new Set<string>()
  let on = true
  // 끝까지 갔거나 그만둔 rebase 의 중간 커밋은 브랜치에 다시 쌓였거나 버린 것이다
  let span: string | null = null
  for (const { sha, text } of moves) {
    const step = STEP.exec(text)?.[1]
    const skip = span === "finish" || (span === "abort" && /^(?:rebase|pull)\b/.test(text))
    if (!on && !skip) found.add(sha)
    if (step === "finish" || step === "abort") span = step
    else if (step === "start") {
      // 끝난 줄이 없으면(rebase --quit) 그 앞에 브랜치에 있었는지 모른다
      if (span === null) on = false
      span = null
    }
    const from = /^checkout: moving from (.+) to .+$/.exec(text)?.[1]
    if (from !== undefined && span !== "finish") on = names.has(from)
    const renamed = /^Branch: renamed refs\/heads\/(.+) to refs\/heads\/(.+)$/.exec(text)
    if (renamed && names.has(renamed[2])) names.add(renamed[1])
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

// at 은 워크트리나 그 등록 자리다. kept 는 그 커밋이 기준이나 원격에 있는지다.
// 옮긴 기록이 비었으면 볼 것이 없어 통과한다. 오래되어 git 이 비운 기록은 워크트리를 남겨도 되찾을 길이 없다
export function sideCheck(repo: string, at: string, branch: string, kept: (sha: string) => RemoteCheck): Check {
  let missed = 0
  let unsure: Check = PASS
  try {
    for (const sha of sideShas(movesOf(at), branch)) {
      const local = git(repo, ["for-each-ref", "--contains", sha, "--format=%(refname)", "refs/heads/", "refs/tags/"])
      if (local.code !== 0) throw new Error(oneLine(local.stderr) || `종료 코드 ${local.code}`)
      if (local.stdout.trim()) continue
      const seen = kept(sha)
      if (seen.on) continue
      if (seen.on !== null) return block(`브랜치 밖에서 만든 커밋이 원격에 없다: ${sha.slice(0, 12)}`)
      unsure = unknown(`브랜치 밖에서 만든 커밋 ${sha.slice(0, 12)} 이 원격에 있는지 확인하지 못했다: ${seen.why}`)
      // GitHub 가 죽었을 때 커밋마다 묻지 않는다
      if (++missed >= MISS_MAX) break
    }
  } catch (e) {
    return unknown(`HEAD 를 옮긴 기록(reflog)을 확인하지 못했다: ${oneLine((e as Error).message)}`)
  }
  return unsure
}
