// 여러 PR 을 한 번의 CI 로 머지하는 묶기에서, 묶을 PR 을 고르고 거절할 이유를 정한다(설계 docs/features/merge/batch-merge/design.md 의 「맡길 때 거절하는 PR」).
// 값은 읽지 않는다. 저장소 규칙은 lib/queue/batch-rules.ts 가, PR 의 값과 머지 조건은 queue/steps/batch-pick.ts 가 읽어 넘긴다.

import { migrationOf, type MigrationDirs } from "./auto-merge.ts"
import { isObject } from "./json.ts"
import { judge, type JudgeOptions } from "./overlap.ts"

// 함께 검사할 PR 수의 상한(스펙 DECISION2). 넘친 PR 은 앞 묶음이 끝난 뒤 검사한다
export const BATCH_MAX = 4
// 하나는 묶을 까닭이 없다
export const BATCH_MIN = 2
// 임시 브랜치 이름의 앞부분
export const BATCH_BRANCH_PREFIX = "orch/batch/"

const SHOWN = 3

function shown(paths: readonly string[]): string {
  return `${paths.slice(0, SHOWN).join(", ")}${paths.length > SHOWN ? ` 외 ${paths.length - SHOWN}개` : ""}`
}

const count = (value: unknown): boolean => typeof value === "number" && value > 0

// GitHub 의 저장소 규칙(rules/branches/<base>)이 묶기를 막는 까닭. 꼴을 알 수 없으면 null 이고 부르는 쪽이 규칙을 읽지 못한 것으로 다룬다
export function rulesetBlocks(rules: unknown): string[] | null {
  if (!Array.isArray(rules) || !rules.every((rule) => isObject(rule) && typeof rule.type === "string")) return null
  const found = new Set<string>()
  for (const { type, parameters } of rules as { type: string; parameters?: unknown }[]) {
    if (type === "required_linear_history") found.add(MERGE_COMMIT_BLOCKED)
    if (type !== "pull_request") continue
    if (!isObject(parameters)) return null
    const reviewers = parameters.required_reviewers
    if (
      count(parameters.required_approving_review_count) ||
      parameters.require_code_owner_review === true ||
      parameters.require_last_push_approval === true ||
      (Array.isArray(reviewers) && reviewers.length > 0)
    ) {
      found.add(APPROVAL_REQUIRED)
    }
    const methods = parameters.allowed_merge_methods
    if (Array.isArray(methods) && !methods.includes("merge")) found.add(MERGE_COMMIT_BLOCKED)
  }
  return [...found]
}

// 브랜치 보호(branches/<base>/protection)가 묶기를 막는 까닭. 꼴을 알 수 없으면 null 이다
export function protectionBlocks(protection: unknown): string[] | null {
  if (!isObject(protection)) return null
  const reviews = protection.required_pull_request_reviews
  const linear = protection.required_linear_history
  const approval = isObject(reviews) && (count(reviews.required_approving_review_count) || reviews.require_code_owner_reviews === true || reviews.require_last_push_approval === true)
  return [...(approval ? [APPROVAL_REQUIRED] : []), ...(isObject(linear) && linear.enabled === true ? [MERGE_COMMIT_BLOCKED] : [])]
}

export const APPROVAL_REQUIRED = "사람의 승인을 요구하는 저장소다"
export const MERGE_COMMIT_BLOCKED = "머지 커밋을 막은 저장소다"

// PR 하나에서 읽은 값. 읽지 못한 값은 부르는 쪽이 이유로 바꿔 넘긴다
export type MemberFacts = {
  base: string
  cross: boolean
  // 이름을 바꾸거나 지운 파일의 옛 경로를 포함한다
  paths: readonly string[]
  // 수정 요청 기록(fix-drafts.json)에 이 PR 이 있는가
  fixing: boolean
  // 구성 PR 로 물은 머지 조건의 이유(core/merge-readiness.ts 의 batchMember)
  conditions: readonly string[]
  // 이 HEAD 가 CI 를 이미 통과했고 기준 브랜치를 합칠 필요도 없는가. 다른 이유가 있으면 읽지 않아도 된다
  settled: boolean
}
export type BatchPolicy = { defaultBranch: string; riskyPaths: readonly RegExp[]; migrationDirs: MigrationDirs }

// 이 PR 만 보고 정하는 거절 이유. 다른 구성 PR 과의 겹침은 pickBatch 가 본다
export function memberBlocks(facts: MemberFacts, policy: BatchPolicy): string[] {
  const risky = facts.paths.filter((path) => policy.riskyPaths.some((pattern) => pattern.test(path)))
  const migrations = facts.paths.filter((path) => inMigrationDir(path, policy.migrationDirs))
  const reasons = [
    ...(facts.base === policy.defaultBranch ? [] : [`기준 브랜치가 기본 브랜치(${policy.defaultBranch})가 아니다: ${facts.base}`]),
    ...(facts.cross ? ["fork 의 PR 이다"] : []),
    ...(risky.length > 0 ? [`혼자 검사할 위험 경로를 고쳤다: ${shown(risky)}`] : []),
    ...(migrations.length > 0 ? [`마이그레이션을 고쳤다: ${shown(migrations)}`] : []),
    ...(facts.fixing ? ["수정 요청이 끝나지 않았다"] : []),
    ...facts.conditions,
  ]
  return reasons.length === 0 && facts.settled ? ["CI 를 이미 통과했고 기준 브랜치를 합칠 필요도 없어 묶지 않고 바로 머지할 수 있다"] : reasons
}

// 번호가 붙지 않은 마이그레이션(반복 실행 파일)과 설정 파일도 순서와 데이터에 영향을 주므로 폴더로 본다
function inMigrationDir(path: string, dirs: MigrationDirs): boolean {
  if (migrationOf(path, dirs)) return true
  return Object.values(dirs)
    .flat()
    .map((dir) => dir.replace(/\/+$/, ""))
    .some((dir) => dir !== "" && path.startsWith(`${dir}/`))
}

export type BatchCandidate = { pr: number; paths: readonly string[]; blocks: readonly string[] }
// first   첫 묶음에 든다
// next    묶을 수 있지만 첫 묶음이 찼다
// alone   묶을 수 있는 PR 이 이것 하나뿐이다
// reject  묶을 수 없다
export type BatchPick = { pr: number; state: "first" | "next" | "alone" | "reject"; reasons: string[] }

// 준 순서대로 고른다. 앞에서 고른 PR 과 겹치면 뒤 PR 을 거절한다. 다음 묶음으로 넘길 PR 과도 견준다. 한 번 맡긴 PR 은 기록 하나가 함께 맡기 때문이다.
// 겹침은 머지 큐의 최신화 판정과 같은 함수로 본다. 설정의 정규식을 읽지 못하면 judge 의 Error 를 던진다
export function pickBatch(candidates: readonly BatchCandidate[], overlap: JudgeOptions): BatchPick[] {
  const taken: BatchCandidate[] = []
  const picks = candidates.map((one): BatchPick => {
    if (one.blocks.length > 0) return { pr: one.pr, state: "reject", reasons: [...one.blocks] }
    const clashes = taken.flatMap((ahead) => {
      const verdict = judge(one.paths, ahead.paths, overlap)
      return verdict.update ? [`#${ahead.pr} 과 겹친다(${verdict.reason})`] : []
    })
    if (clashes.length > 0) return { pr: one.pr, state: "reject", reasons: clashes }
    taken.push(one)
    return taken.length <= BATCH_MAX ? { pr: one.pr, state: "first", reasons: [] } : { pr: one.pr, state: "next", reasons: [`한 묶음은 ${BATCH_MAX}개까지다. 앞 묶음이 끝난 뒤 검사한다`] }
  })
  if (taken.length >= BATCH_MIN) return picks
  return picks.map((pick) => (pick.state === "first" ? { ...pick, state: "alone", reasons: ["묶을 수 있는 PR 이 하나뿐이라 묶지 않는다"] } : pick))
}
