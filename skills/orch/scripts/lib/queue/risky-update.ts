// queue.up_to_date_when 이 risky 일 때, 기준 브랜치에 뒤처진 PR 을 최신화해야 하는지 정한다(설계 docs/features/merge/merge-readiness/technical-design.md 의 "설정").
// 머지 큐, 묶을 PR 고르기, 상주 루프의 최신화가 함께 쓴다. 뒤처졌는지는 부르는 쪽이 먼저 본다.
// 위험한 PR 은 queue.verification_carry_over 의 reverify_paths 나 reverify_labels 에 맞는 PR 이다. 라벨이나 파일을 읽지 못해도 위험한 것으로 본다.
// 위험한 PR 이라도 봇만 바꾼 겹침(bot_overlap)으로 앞 독립 검증을 이어 쓰고 있으면 최신화를 요구하지 않는다. 통과한 독립 검증이 없으면 이 예외도 없다.
// 봇이 바꿨는지 확인하지 못한 버전 번호의 겹침(versions)이 있으면 면제하지 않는다

import { carriedCommit } from "../../core/merge-readiness.ts"
import { verificationCarryOverOf } from "../../core/queue-settings.ts"
import { loadConfig } from "../config.ts"
import { git } from "../git.ts"
import { checkReadiness, readLabels } from "../pr/merge-readiness.ts"
import type { PrTarget, ReadOptions } from "../pr/merge-readiness.ts"
import { forkFiles } from "./refresh.ts"

// PR 이 바꾼 파일과 머지하면 실제로 바뀔 파일. 기준 브랜치가 폴더를 옮기면 PR 의 변경이 위험한 경로로 들어갈 수 있어 둘 다 본다.
// 읽지 못했거나 충돌하면 null 이다
function touchedFiles(repo: string, base: string, head: string): string[] | null {
  const fork = forkFiles(repo, base, head)
  if (!fork.ok) return null
  const merged = git(repo, ["-c", "core.quotepath=false", "merge-tree", "--write-tree", "--name-only", "--no-messages", base, head])
  const tree = merged.stdout.split("\n")[0]
  if (merged.code !== 0 || !/^[0-9a-f]{40,64}$/.test(tree)) return null
  const landing = git(repo, ["diff", "--no-renames", "-z", "--name-only", base, tree])
  return landing.code === 0 ? [...fork.files.pr, ...landing.stdout.split("\0").filter(Boolean)] : null
}

// 최신화해야 하면 그 이유, 아니면 null 이다. 기준 브랜치와 PR HEAD 를 받은 뒤에 부른다. baseSha 는 비교할 기준 커밋이나 ref 다
export async function riskyUpdate(target: PrTarget, baseSha: string, read: ReadOptions = {}): Promise<string | null> {
  const carry = verificationCarryOverOf(loadConfig(target.repo))
  if (!carry) return "queue.verification_carry_over 가 꺼져 있어 위험한 PR 을 구분하지 못한다"
  const risk = await riskOf()
  if (risk === null || !carry.botOverlap) return risk
  const { reasons, snapshot } = await checkReadiness(target, { scope: "full", only: ["verification"], mergesBase: true }, read)
  const carried = carriedCommit(snapshot.facts)
  return reasons.length === 0 && carried?.botOnly && !carried.versions && (!carried.needsBase || carried.withoutBase) ? null : risk

  async function riskOf(): Promise<string | null> {
    const files = touchedFiles(target.repo, baseSha, target.head)
    if (files === null) return "PR 이 바꾼 파일을 읽지 못했거나 기준 브랜치와 충돌한다"
    const guarded = files.find((file) => carry!.paths.some((path) => path.test(file)))
    if (guarded !== undefined) return `위험한 경로를 바꿨다: ${guarded}`
    if (carry!.labels.length === 0) return null
    const labels = await readLabels(target, read)
    if (!labels.ok) return `PR 라벨을 읽지 못했다: ${labels.error}`
    const marked = labels.value.find((label) => carry!.labels.includes(label.toLowerCase()))
    return marked === undefined ? null : `위험한 라벨이 있다: ${marked}`
  }
}
