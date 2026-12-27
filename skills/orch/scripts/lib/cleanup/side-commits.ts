// 브랜치 워크트리에서 브랜치 밖에 만들고 두고 간 커밋을 찾는다. `git switch --detach` 로 커밋한 뒤 브랜치로 돌아오면 끝 커밋과 상태는 그대로이고
// HEAD reflog 만 그 커밋을 가리킨다. 워크트리를 지우면 reflog 도 사라져 되찾기 어렵다.
// 규칙은 docs/features/orch/orphan-cleanup/design.md 의 "브랜치 밖의 커밋" 이 갖는다. 임시 워크트리는 temp-commits.ts 가 거쳐 간 커밋을 모두 본다.

import { git } from "../git.ts"
import { oneLine } from "../output.ts"
import { block, PASS, unknown, type Check } from "./orphan-judge.ts"
import { MISS_MAX, type RemoteCheck } from "./temp-commits.ts"

type Move = { sha: string; text: string }

const START = /^(?:rebase|pull)\b.*\(start\): /
const END = /^(?:rebase|pull)\b.*\((finish|abort)\): (?:returning to (?:refs\/heads\/)?(.+))?/
const CHECKOUT = /^checkout: moving from (.+) to (.+)$/
const RENAME = /^Branch: renamed refs\/heads\/(.+) to refs\/heads\/(.+)$/
// HEAD 를 옮기기만 하고 커밋을 만들지 않는 줄. 모르는 글은 만든 것으로 본다
const MOVE_ONLY = /^$|^(?:checkout|reset|clone|branch|Branch)\b|fast-forward$/i

// 이 브랜치의 이름. 이 워크트리에서 이름을 바꾼 것은 옛 이름도 든다. moves 는 최근 것부터다
function namesOf(moves: readonly Move[], branch: string): Set<string> {
  const names = new Set([branch])
  for (const { text } of moves) {
    const [, from, to] = RENAME.exec(text) ?? []
    if (names.has(to)) names.add(from)
  }
  return names
}

// 다른 자리로 옮기며 두고 간 끝 커밋. moves 는 최근 것부터다. 자리는 브랜치 이름이고, 떼어 낸 HEAD 는 null 이다.
// 어느 자리에서든 되돌리거나 고쳐 쓴 커밋은 사용자가 뺀 것이라 끝 커밋만 센다. 꺼내 보기만 한 자리와 이 브랜치는 세지 않는다
export function sideShas(moves: readonly Move[], branch: string): string[] {
  const names = namesOf(moves, branch)
  const rows = [...moves].reverse()
  const place = (name: string) => (/^[0-9a-f]{40,64}$/.test(name) ? null : names.has(name) ? branch : name)
  const detached = new Set<string>()
  const tips = new Map<string, string>()
  const madeIn = new Set<string>()
  // 브랜치로 만든 워크트리에는 첫 줄 뒤에 reset 줄이 하나 더 있다
  let at: string | null = rows[0]?.text === "" && rows[1]?.text !== "reset: moving to HEAD" ? null : branch
  let made = false
  // tip 은 떠날 때의 커밋이고 next 는 옮겨 간 커밋이다. 떼어 낸 HEAD 에서 그 자리에 브랜치를 만들었으면 둘이 같고, 커밋은 그 브랜치가 갖는다
  const leave = (tip: string | undefined, next: string | null) => {
    if (tip === undefined || at === branch) return
    if (at === null) return void (made && tip !== next && detached.add(tip))
    if (made) madeIn.add(at)
    if (madeIn.has(at)) tips.set(at, tip)
  }
  const enter = (to: string | null) => {
    at = to
    made = false
  }

  for (let i = 0; i < rows.length; i++) {
    const { sha, text } = rows[i]
    const tip = rows[i - 1]?.sha
    const [, from, to] = CHECKOUT.exec(text) ?? []
    if (from !== undefined) {
      // 떼어 낸 HEAD 에서 떠나면 이름 대신 커밋이 적힌다. `git switch --detach <브랜치>` 도 여기서 드러난다
      at = place(from)
      leave(tip, sha)
      enter(from === to ? null : place(to))
    } else if (START.test(text)) {
      const stop = rows.findIndex((row, n) => n > i && (END.test(row.text) || START.test(row.text) || CHECKOUT.test(row.text)))
      const [, how, back] = END.exec(rows[stop]?.text ?? "") ?? []
      if (how === undefined) {
        // 떼어 낸 HEAD 의 rebase 거나 --quit 로 멈춘 것이다. 어느 쪽이든 그 뒤는 떼어 낸 HEAD 다
        if (at !== null) leave(tip, null)
        enter(null)
        made = true
        continue
      }
      const target = back === undefined ? at : place(back)
      // `git rebase <기준> <브랜치>` 는 checkout 줄 없이 브랜치를 옮긴다
      if (target !== at) {
        leave(tip, null)
        enter(target)
      }
      made ||= how === "finish"
      i = stop
    } else {
      // 이미 최신인 `git rebase <기준> <브랜치>` 는 이 줄 하나만 남긴다
      const switched = /^(?:rebase|pull)\b.*: checkout (.+)$/.exec(text)?.[1]
      if (switched !== undefined && place(switched) !== at) {
        leave(tip, sha)
        enter(place(switched))
      } else if (switched === undefined && !MOVE_ONLY.test(text)) made = true
    }
  }
  return [...new Set([...detached, ...tips.values()])]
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
