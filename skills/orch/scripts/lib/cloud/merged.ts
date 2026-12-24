// 틱 사이에 열리고 머지된 PR 은 열린 PR 목록에 한 번도 나오지 않는다. 그 후보를 이 컴퓨터가 이미 가진 근거에서 고른다. GitHub 를 부르지 않고 fetch 하지도 않는다.
// 설계: docs/features/orch/cloud-session-launch/design.md 의 「PR 찾기와 알림」.
//
// 근거  받아 둔 origin/<기준> 의 first-parent 커밋 제목(`Merge pull request #N …`, 끝의 `(#N)`). 루프의 정리와 보드 단계가 fetch 한다
//       머지 큐의 마무리가 남긴 state/merged-at/<N> (lib/queue/finish-marks.ts)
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

function fromBase(repo: string, since: number): Merged[] {
  const base = defaultBase(repo) ?? "main"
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

// since 뒤에 머지한 PR. 근거 하나를 읽지 못해도 다른 근거의 것은 낸다. 읽지 못한 이유는 errors 에 담는다
export function mergedSince(repo: string, since: number): { merged: Merged[]; errors: string[] } {
  const from = seconds(since)
  const errors: string[] = []
  const merged = [() => fromBase(repo, from), () => fromFinish(repo)].flatMap((read) => {
    try {
      return read()
    } catch (error) {
      errors.push((error as Error).message)
      return []
    }
  })
  // 시각을 읽지 못한 표시(NaN)는 여기서 빠진다
  return { merged: merged.filter((one) => one.at >= from), errors }
}
