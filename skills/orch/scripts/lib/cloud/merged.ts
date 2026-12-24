// 틱 사이에 열리고 머지된 PR 은 열린 PR 목록에 한 번도 나오지 않는다. 그 후보를 이 컴퓨터의 근거에서 고른다. GitHub API 를 부르지 않는다.
// 설계: docs/features/orch/cloud-session-launch/design.md 의 「PR 찾기와 알림」.
//
// 근거  받아 둔 origin/<기준> 의 first-parent 커밋 제목(`Merge pull request #N …`, 끝의 `(#N)`). 루프의 정리와 보드 단계가 fetch 한다.
//       그 둘을 돌지 않는 빠른 틱(orch-loop.ts 머리 주석의 「느린 단계」)이거나 작업의 브랜치를 볼 때는 부르는 쪽이 fetch 를 청해 여기서 git 으로 받는다
//       머지 큐의 마무리가 남긴 state/merged-at/<N> (lib/queue/finish-marks.ts)
// 부르는 쪽이 준 작업의 브랜치도 같은 fetch 로 받아, 원격에 있는지를 pushedBranches 가 받아 둔 ref 에서 읽는다.
// 번호만 낸다. 어느 작업의 PR 인지는 부르는 쪽이 닫힌 PR 까지 든 목록에서 표시로 가린다.
// rebase 머지는 제목에 번호가 없어 마무리를 거치지 않으면 후보가 되지 않는다. 기한의 확인이 맡는다.
import { existsSync, readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { defaultBase, git } from "../git.ts"
import { stateFile } from "../state-layout.ts"

// at 은 머지한 시각(ms, 초 단위)이다
export type Merged = { number: number; at: number }

const SUBJECT = /^Merge pull request #(\d+) |\(#(\d+)\)$/
const seconds = (ms: number) => Math.floor(ms / 1000) * 1000

// ssh 나 인증이 답하지 않아도 틱이 오래 멈추지 않게 한다
const FETCH_MS = 60_000

// 없는 브랜치를 이름 그대로 청하면 fetch 전체가 실패한다. 끝에 `*` 를 붙이면 맞는 것이 없어도 성공한다
function fetchBase(repo: string, base: string, branches: string[]): void {
  const refs = [`+refs/heads/${base}:refs/remotes/origin/${base}`, ...branches.map((name) => `+refs/heads/${name}*:refs/remotes/origin/${name}*`)]
  // --prune 은 청한 이름만 정리한다. 원격에서 지운 옛 브랜치의 ref 가 남으면 세션이 시작한 것으로 보인다
  const done = git(repo, ["fetch", "--quiet", "--prune", "origin", ...refs], { timeoutMs: FETCH_MS })
  if (done.code !== 0) throw new Error(`origin/${base} 를 받지 못했다: ${done.stderr.trim().split("\n")[0] || `종료 코드 ${done.code}`}`)
}

function fromBase(repo: string, base: string, since: number): Merged[] {
  const done = git(repo, ["log", "--first-parent", `--since=@${since / 1000}`, "--format=%ct%x00%s", `refs/remotes/origin/${base}`, "--"])
  if (done.code !== 0) throw new Error(`받아 둔 origin/${base} 를 읽지 못했다: ${done.stderr.trim().split("\n")[0] || `종료 코드 ${done.code}`}`)
  return done.stdout.split("\n").flatMap((line) => {
    const [time, subject = ""] = line.split("\0")
    const found = SUBJECT.exec(subject)
    return found ? [{ number: Number(found[1] ?? found[2]), at: Number(time) * 1000 }] : []
  })
}

function fromFinish(repo: string): Merged[] {
  return stateFile(repo, "merged-at").read((dir) => {
    if (!existsSync(dir)) return []
    return readdirSync(dir)
      .filter((name) => /^[1-9]\d*$/.test(name))
      .map((name) => ({ number: Number(name), at: seconds(Date.parse(readFileSync(join(dir, name), "utf8").trim())) }))
  })
}

// 받아 둔 원격 브랜치 가운데 names 에 든 것. 읽지 못하면 던진다. 없는 것으로 보면 틀린 알림이 나간다
export function pushedBranches(repo: string, names: string[]): Set<string> {
  const prefix = "refs/remotes/origin/"
  const done = git(repo, ["for-each-ref", "--format=%(refname)", ...names.map((name) => `${prefix}${name}`)])
  if (done.code !== 0) throw new Error(`받아 둔 원격 브랜치를 읽지 못했다: ${done.stderr.trim().split("\n")[0] || `종료 코드 ${done.code}`}`)
  const found = new Set(done.stdout.split("\n").map((line) => line.trim().slice(prefix.length)))
  return new Set(names.filter((name) => found.has(name)))
}

// since 뒤에 머지한 PR. 근거 하나를 읽지 못해도 다른 근거의 것은 낸다. 받지 못했거나 읽지 못한 이유는 errors 에 담는다.
// branches 는 fetch 할 때 함께 받을 브랜치다. fetched 가 false 면 청한 fetch 가 실패해 받아 둔 ref 가 옛것일 수 있다
export function mergedSince(repo: string, since: number, { fetch, branches = [] }: { fetch: boolean; branches?: string[] }): { merged: Merged[]; errors: string[]; fetched: boolean } {
  const from = seconds(since)
  const errors: string[] = []
  const attempt = <T>(action: () => T, failed: T): T => {
    try {
      return action()
    } catch (error) {
      errors.push((error as Error).message)
      return failed
    }
  }
  const base = defaultBase(repo) ?? "main"
  const fetched = !fetch || attempt(() => (fetchBase(repo, base, branches), true), false)
  const merged = [() => fromBase(repo, base, from), () => fromFinish(repo)].flatMap((read) => attempt<Merged[]>(read, []))
  // 시각을 읽지 못한 표시(NaN)는 여기서 빠진다
  return { merged: merged.filter((one) => one.at >= from), errors, fetched }
}
