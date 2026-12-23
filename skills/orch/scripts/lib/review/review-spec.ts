// 리뷰 worker 지시서(templates/spec-review.md)를 PR 정보로 채우는 한 벌이다. `orch spec review <PR>`(spec/review-spec.ts)가 쓴다.
//
// 사람이 채우면 번호가 틀어진다. 리뷰 지시서 9개를 쓰는 동안 #258 리뷰 worker 가 「리뷰 PR: #257」 로 떠 멈추고 다시 띄운 일이 있었다.
// 기계가 아는 값(PR 번호, 제목, 브랜치 이름, 구현 worker 의 제공자와 다른 제공자의 모델)만 채우고, 사람이 판단할 두 곳은 자리표시로 남긴다.
//
// 자리표시: `{{채울 것: <설명>}}`. 「배경」 의 첫 줄과 「특히 볼 것」 절에 하나씩 둔다. spec-lint 가 남은 자리표시를 `채움` 경고로 알린다.
// 틀에 알 수 없는 `{{...}}` 가 남으면 틀이 이 코드보다 새것이라는 뜻이라 지시서를 만들지 않고 이름을 알린다.
//
// 리뷰 브랜치: 지시서의 `브랜치:` 줄이다. 기본은 `review/pr-<N>` 이고, 지시서 파일 이름이 `spec-review-pr-<N>-<꼬리>.md` 꼴이면(같은 PR 을
//     다시 리뷰한다) `review/pr-<N>-<꼬리>` 다. 같은 이름의 브랜치가 있으면 launch 가 워크트리를 만들지 못해 띄우지 못한다(reviewBranchFor).
//
// 리뷰 범위: 「범위」 절의 `{{리뷰 범위}}` 다. 첫 리뷰는 PR 전체 diff 다. 같은 PR 을 다시 리뷰하는 지시서(파일 이름에 꼬리가 있다)는 기본으로
//     앞 리뷰의 지적이 반영됐는지와 그 뒤 바뀐 줄만 본다. 회차마다 전체를 다시 보면 지적을 반영할 때마다 다른 줄에서 새 지적이 나와
//     머지가 밀린다(PR 다섯 개, 사흘 지연). 전체 재리뷰는 코디네이터가 지시서의 그 줄을 바꿔 고를 때만 한다.
// 리뷰 제공자: 구현 worker 가 claude 면 codex, codex 면 claude 다. grok 이면 review 행 후보 가운데 grok 이 아닌 첫 후보다.
//     자동 생성은 grok 을 고르지 않는다(worker-model-choice 스펙 DECISION7). 그 밖의 제공자는 고르지 않는다(--impl-agent 로 알려 준다).
//     모델과 effort 는 agent-selection.md 의 `review` 행에서 고른 후보의 값이고, 생성기는 고른 이유를 줄에 남긴다.
// 리뷰 등급: 리뷰 모델은 구현 모델과 같은 등급 이상이다(사용자 결정 2026-12-18). 등급은 agent-selection.md 「모델 등급」 표가 정한다.
//     review 행의 후보가 구현보다 낮으면 그 표의 리뷰 후보 가운데 낮지 않은 첫 후보로 올린다. 같은 브랜치를 여러 모델이 만들었으면 가장 높은 등급에 맞춘다.
//     작은 후속 수정을 낮은 모델이 맡았다고 앞 구현의 등급이 내려가지 않게 하려는 것이다.
//     예외: 그 등급 줄의 「리뷰 후보」 에 적힌 모델은 등급이 낮아도 받는다(model-grade.ts 의 reviewsAt).
// 구현 worker: 영구 이력(lib/launch/launch-history.ts)에서 브랜치가 PR head 인 행 가운데 가장 늦은 것이다. 리뷰 브랜치(`review/pr-N`)는 뺀다.

import { basename, join } from "node:path"
import type { LaunchHistory } from "../launch/launch-history.ts"
import { reviewPrOfBranch } from "./review.ts"
import { reviewCandidates } from "../spec/selection.ts"
import { readSelectionTable } from "../accounts/limit-table.ts"
import { gradeOf, reviewsAt } from "../accounts/model-grade.ts"
import { CURRENT_FAMILY_IDS } from "../../core/model-names.ts"
import { readSpecFrontmatter, specDiagnostics } from "../spec/spec-frontmatter.ts"

export type Implementer = { agent: string; model: string | null; effort: string | null; dispatch: string }
export type Reviewer = { agent: string; model: string; effort: string; reason: string }

export const FILL = "채울 것"

// 그 브랜치를 만든 실행을 띄운 순서로 낸다. 행의 effective 를 먼저 보고 없으면 요청한 값이다
export function implementersOf(history: LaunchHistory[], branch: string): Implementer[] {
  if (reviewPrOfBranch(branch) !== null) return []
  const rows = history.filter((row) => row.branch === branch).sort((a, b) => a.at.localeCompare(b.at))
  return rows.flatMap((row) => {
    const agent = row.effective?.agent ?? row.agent
    return agent ? [{ agent, model: row.effective?.modelId ?? row.effective?.model ?? row.model ?? null, effort: row.effective?.effort ?? row.effort ?? null, dispatch: row.dispatch }] : []
  })
}

// 구현 worker 의 제공자. 가장 늦은 실행이다
export function implementerOf(history: LaunchHistory[], branch: string): { found: Implementer | null; agents: string[] } {
  const known = implementersOf(history, branch)
  return { found: known.at(-1) ?? null, agents: [...new Set(known.map((row) => row.agent))] }
}

// 리뷰 모델이 지켜야 할 등급과 그 등급을 정한 구현 실행. 등급을 아는 구현이 없으면 null 이다
export type ReviewFloor = { grade: number; worker: Implementer }
export function reviewFloorOf(implementers: Implementer[], table: string): ReviewFloor | null {
  let floor: ReviewFloor | null = null
  for (const worker of implementers) {
    const grade = gradeOf(table, worker)
    if (grade !== null && (!floor || grade >= floor.grade)) floor = { grade, worker }
  }
  return floor
}

type Choice = { agent: string | null; model: string | null; effort: string | null }
const choiceText = (worker: Choice) => `${worker.agent} ${worker.model}${worker.effort ? ` effort ${worker.effort}` : ""}`

// 고른 리뷰 모델이 구현 모델보다 낮으면 그 이유, 아니면 null 이다. 등급 표에 없는 모델은 같은 등급인지 알 수 없어 낮은 것으로 본다
export function belowReviewFloor(worker: Choice, floor: ReviewFloor, table: string): string | null {
  const grade = gradeOf(table, worker)
  if (grade !== null && (grade >= floor.grade || reviewsAt(table, floor.grade, worker))) return null
  const built = `구현 모델 ${choiceText(floor.worker)}(${floor.grade}등급)`
  return grade === null ? `리뷰 모델 ${choiceText(worker)} 는 모델 등급 표에 없어 ${built} 이상인지 알 수 없다` : `리뷰 모델 ${choiceText(worker)}(${grade}등급)가 ${built}보다 낮다`
}

// 구현 제공자와 다른 제공자의 리뷰 worker. 고를 수 없으면 null 이다(머리 주석의 「리뷰 제공자」).
// floor 를 주면 그 등급보다 낮은 후보를 빼고, 남는 후보가 없으면 null 이다. 보안 리뷰 행은 구현 제공자와 관계없이 Claude 에서 고른다.
// 모델과 effort 는 모델 표(agent-selection.md)의 review 행 후보에서 읽는다. 표가 새 세대로 바뀌면 리뷰 지시서도 따라간다. 표를 읽지 못하면 아래 기본값이다
const NAMES: Record<string, string> = { claude: "Claude", codex: "Codex", grok: "Grok" }
const FALLBACK: Record<string, { model: string; effort: string }> = {
  claude: { model: CURRENT_FAMILY_IDS.sonnet, effort: "high" },
  codex: { model: "gpt-6.2-sol", effort: "medium" },
}
export function reviewerFor(agent: string, table: string | null = null, floor: ReviewFloor | null = null, rowId: "review" | "security-review" = "review"): Reviewer | null {
  if (!Object.hasOwn(NAMES, agent)) return null
  let workers: Choice[] = []
  try {
    const source = table ?? readSelectionTable()
    workers = reviewCandidates(source, rowId).filter((worker) => !floor || !belowReviewFloor(worker, floor, source))
  } catch {
    /* 표를 읽지 못하면 기본값을 쓴다 */
  }
  // 자동 생성은 Grok 을 고르지 않는다. Grok 이 만든 PR 은 행의 Grok 이 아닌 첫 후보다
  const opposite = agent === "claude" ? "codex" : agent === "codex" ? "claude" : null
  const row = workers.find((w) => rowId === "security-review" || (w.agent !== "grok" && w.agent !== agent && (opposite === null || w.agent === opposite)))
  if (!row && floor) return null
  const other = row?.agent ?? opposite ?? "claude"
  const fallback = FALLBACK[other]
  const model = row?.model ?? fallback.model
  const effort = row?.effort ?? fallback.effort
  const provider =
    agent === "grok" ? `구현 worker 가 Grok 이라 리뷰 후보 가운데 Grok 이 아닌 첫 후보인 ${NAMES[other]} 로 고른다` : `구현 worker 가 ${NAMES[agent]} 라 다른 제공자인 ${NAMES[other]} 로 고른다`
  const grade = floor ? `구현 모델 ${floor.worker.model} 과 같은 등급 이상인 ` : ""
  const reason = `${provider}. ${grade}${NAMES[other]} 후보 ${model} effort ${effort} 를 쓴다`
  return { agent: other, model, effort, reason }
}

const TAILED_SPEC = /^spec-review-pr-(\d+)-([A-Za-z0-9][A-Za-z0-9_-]*)\.md$/

// 머리 주석의 「리뷰 브랜치」. file 은 만들 지시서 경로다. 이름의 번호가 PR 번호와 다르면 꼬리로 보지 않는다
export function reviewBranchFor(number: number, file: string): string {
  const m = TAILED_SPEC.exec(basename(file))
  return m && Number(m[1]) === number ? `review/pr-${number}-${m[2]}` : `review/pr-${number}`
}

// 같은 PR 의 두 번째 이후 리뷰 지시서인지(파일 이름에 꼬리가 있다)
export function isRereviewFile(number: number, file: string): boolean {
  const m = TAILED_SPEC.exec(basename(file))
  return m !== null && Number(m[1]) === number
}

export const FIRST_REVIEW_SCOPE = "PR 의 전체 diff 를 본다."
export const REREVIEW_SCOPE = [
  "재리뷰다. 앞 리뷰의 지적이 반영됐는지와, 그 리뷰 뒤 바뀐 줄만 본다. 바뀌지 않은 줄에서 새 지적을 찾지 않는다.",
  "앞 리뷰가 본 HEAD 는 그 리뷰의 `commit_id` 다. `git diff <그 HEAD>..<준비된 HEAD>` 로 바뀐 줄을 본다.",
  "전체를 다시 보는 재리뷰는 코디네이터가 이 절을 바꿔 고를 때만 한다.",
].join("\n")

const BACKGROUND_LINE = /^- \{\{PR 이 하는 일 한 줄과 링크\}\}$/m
const TASK_HEADING = /^## 할 일[ \t]*$/m
const SEE_HEADING = /^## 특히 볼 것[ \t]*$/m
const COMMENT_LINE = /^<!--.*-->[ \t]*\n/gm

export type Fill = {
  number: number
  title: string
  url: string
  specsDir: string
  branch?: string
  // 같은 PR 의 두 번째 이후 리뷰면 true. 「범위」 절이 앞 지적과 그 뒤 바뀐 줄로 줄어든다
  rereview?: boolean
  implementer: Implementer
  reviewer: Reviewer
}

// 틀의 `{{...}}` 를 채운다. 알 수 없는 자리표시가 남으면 던진다
export function fillReviewSpec(template: string, fill: Fill): string {
  const { number, title, url, specsDir, implementer, reviewer, rereview = false, branch = `review/pr-${fill.number}` } = fill
  const built = `${implementer.agent}${implementer.model ? ` ${implementer.model}` : ""}${implementer.effort ? ` effort ${implementer.effort}` : ""}`
  const frontmatterTemplate = template.startsWith("---\n") || template.startsWith("---\r\n")
  const field = (value: string) => (frontmatterTemplate ? JSON.stringify(value) : value)
  const values: Record<string, string> = {
    "PR 제목": title.replace(/\s+/g, " ").trim(),
    N: String(number),
    SPECS_DIR: specsDir,
    "공통 지시서": field(join(specsDir, "spec-common.md")),
    "리뷰 브랜치": field(branch),
    에이전트: field(reviewer.agent),
    모델: field(reviewer.model),
    effort: field(reviewer.effort),
    "구현한 제공자와 다른 제공자를 고른 이유": field(reviewer.reason.replace(/[.\s]+$/, "")),
    "에이전트와 모델": built,
    "리뷰 범위": rereview ? REREVIEW_SCOPE : FIRST_REVIEW_SCOPE,
  }
  // 틀 위쪽의 안내 주석(복사해 채우라는 말)은 만든 지시서에 필요 없다
  let text = template.replace(COMMENT_LINE, "").replace(/^(# [^\n]*)\n\n+/, "$1\n\n")
  text = text.replace(BACKGROUND_LINE, `- {{${FILL}: PR 이 하는 일 한 줄}} ([PR #${number}](${url}))`)
  if (!SEE_HEADING.test(text)) {
    if (!TASK_HEADING.test(text)) throw new Error("틀에 `## 할 일` 절이 없어 「특히 볼 것」 을 넣을 곳을 찾지 못했다")
    text = text.replace(TASK_HEADING, `## 특히 볼 것\n\n- {{${FILL}: 리뷰어가 특히 볼 곳과 이유}}\n\n## 할 일`)
  }
  text = text.replace(/\{\{([^}]*)\}\}/g, (whole, name: string) => (name.startsWith(`${FILL}:`) ? whole : name in values ? values[name] : whole))
  const left = [...text.matchAll(/\{\{([^}]*)\}\}/g)].map((m) => m[1]).filter((name) => !name.startsWith(`${FILL}:`))
  if (left.length) throw new Error(`틀에 채우지 못한 자리표시가 있다: ${[...new Set(left)].join(", ")}. 틀이 이 명령보다 새것이면 명령을 고친다`)
  const document = readSpecFrontmatter(text)
  if (document.format === "invalid") throw new Error(specDiagnostics(document).join("\n"))
  return text
}

// 지시서에 남은 「채울 것」 자리표시의 설명 목록
export function unfilled(text: string): string[] {
  return [...text.matchAll(new RegExp(`\\{\\{${FILL}:\\s*([^}]*)\\}\\}`, "g"))].map((m) => m[1].trim())
}
