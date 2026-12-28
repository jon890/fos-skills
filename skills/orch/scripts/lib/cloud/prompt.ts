// 클라우드 세션에 보낼 본문을 만든다. 고정 지시, 고른 공통 규칙, 지시서 본문을 이 순서로 붙인다.
// 설계: docs/features/orch/cloud-session-launch/design.md 의 「보낼 본문」.
//
// 공통 규칙은 이름마다 그대로 보낼지, 뺄지, 다른 문장으로 바꿀지를 CLOUD_RULES 가 정한다. RULE_NAMES 와 이름이 다르면 테스트가 실패한다.
// 이름 없는 저장소 규칙과 표에 없는 이름은 그대로 보낸다.
import { issueLine } from "../../core/issue-text.ts"
import { parseModel } from "../../core/model-names.ts"
import { shQuote } from "../py.ts"
import { withoutEmptyHeadings } from "../spec/common-document.ts"
import { splitRuleLines, topItems } from "../spec/common-rules.ts"
import type { SpecFrontmatter } from "../spec/spec-frontmatter.ts"
import { cloudStage, stageNumber, type FeatureDocs } from "./gate.ts"

// to 는 항목 전체를 바꾸는 문장이다. rest 가 있으면 하위 줄 가운데 맥의 명령과 코디네이터를 말하지 않는 줄은 남긴다
export type CloudRule = "keep" | "drop" | { to: string; rest?: true }
export const CLOUD_RULES: Readonly<Record<string, CloudRule>> = {
  "assigned-worktree": "drop",
  "branch-push": "keep",
  "read-first": "keep",
  dependencies: "keep",
  "no-early-base-merge": { to: "기준 브랜치는 충돌이 났을 때만 합친다." },
  "no-board-edit": "drop",
  "spec-scope": { to: "작업 지시를 끝내는 데 필요 없는 파일은 고치지 않는다." },
  "commit-format": "keep",
  "commit-attribution": "keep",
  "git-safety": "keep",
  "docs-with-code": "keep",
  migration: { to: "번호가 붙는 마이그레이션이나 ADR 이 필요하면 만들지 않고, 필요한 이유를 PR 본문에 적는다." },
  verify: "keep",
  "regression-test": "keep",
  "heavy-queue": { to: "`orch slot` 으로 감싸라는 안내는 따르지 않고 검사 명령을 그대로 실행한다." },
  "wait-for-checks": "keep",
  "integration-evidence": {
    to: "통합 테스트를 실행했으면 PR 본문에 `통합 테스트 통과: <모듈> | <명령> | <40자리 커밋>` 줄을 적는다. 실행해야 하는데 하지 못했으면 이유를 적는다.",
  },
  "pr-permission": { to: "PR 은 하나만 연다.", rest: true },
  "draft-ready": "drop",
  "pr-attribution": "keep",
  "trusted-review-bot": "drop",
  "review-workflow": "drop",
  "independent-review": "drop",
  "review-once": "drop",
  "own-until-merged": "drop",
  "base-conflict": { to: "기준 브랜치와 충돌하면 충돌 구간마다 양쪽을 합친다. 한쪽 파일만 고르지 않는다.", rest: true },
  "status-only": "drop",
  "status-not-escalation": "drop",
  "coordinator-commands": { to: "서버에 원격으로 접속하지 않는다." },
  "no-delegated-delete": "keep",
  "permission-denied": { to: "권한 거부로 막히면 우회하지 않고, 하지 못한 일을 PR 본문에 적는다." },
  "no-config-edit": "drop",
  secrets: "keep",
  "shared-db-migration": "keep",
  "remote-access": "keep",
  "own-processes": "keep",
  "file-edit-tool": "keep",
  "no-timeout-command": "drop",
  "subagent-no-orca": "drop",
  "browser-space": "drop",
  "docker-labels": "keep",
  "docker-build-slot": "drop",
  "tool-output": "drop",
  "handoff-path": "drop",
  "run-to-completion": "drop",
  "technical-decisions": { to: "기술 판단은 묻지 않고 권장안으로 진행한다. 고른 안과 이유를 PR 본문의 결정 절에 적는다." },
  "no-reconfirm": "drop",
  "ask-only": { to: "화면이나 외부 API 계약 변경, 공개된 명령의 출력이나 저장 형식 변경, 기록된 결정을 뒤집는 일, 데이터 삭제가 필요하면 하지 않고 PR 본문에 적는다." },
  "worker-ask": "drop",
  "provider-limit-fallback": "drop",
  "launch-effective-pr-body": "drop",
  "finish-verify": "keep",
  "finish-push": "drop",
  "pr-body-path": "drop",
  "post-blocked": "drop",
  "ready-status": "drop",
  "finish-own": "drop",
  "done-after-merged": "drop",
  "remaining-prs": "drop",
  "wait-in-turn": "drop",
  "worker-done-once": "drop",
  "feature-loop": "drop",
  "spec-interview": "drop",
  "implementation-no-pr": "drop",
  "skill-confirm-steps": "drop",
  "feature-stage-section": "drop",
  "board-item": "drop",
  "loop-with-spec": "drop",
  "loop-none": { to: "스펙과 계획 없이 바로 구현한다. PR 본문에 확인한 방법과 결과를 적는다." },
  "feature-evidence": "drop",
  "implementation-only": "drop",
  "design-docs": "keep",
  "plan-per-pr": "drop",
  "design-pr-no-plan": "drop",
  "next-plan-path": "drop",
  "resumable-plan": "drop",
  "plan-overlay": "drop",
  "phase-naming": "drop",
  "review-in-worker": "drop",
  "subagent-parallel-only": "drop",
  "subagent-unnamed": "drop",
  "feedback-add": "drop",
  "skill-feedback": "drop",
  "no-skill-edit": "drop",
  "study-candidates": "drop",
  "knowledge-candidates": "drop",
}

// 구현 단계에 보낼 때만 CLOUD_RULES 대신 쓰는 값. 작은 작업에 보내는 규칙은 바꾸지 않는다
export const STAGE_RULES: Readonly<Record<string, CloudRule>> = {
  "loop-with-spec": { to: "스펙과 기술 설계는 이미 확인된 것으로 보고 다시 정하지 않는다. 코드와 어긋나 지킬 수 없으면 PR 본문의 `정할 것` 절에 적는다." },
  "loop-none": "drop",
  "feature-evidence": { to: "PR 본문에 이 PR 이 맡은 요구사항마다 구현한 곳, 확인한 방법과 결과를 적는다. 확인하지 못한 인수 조건은 이유와 함께 적는다." },
  "implementation-only": { to: "구현과 개발 테스트까지 맡고, 독립 검증과 문서 통합은 뒤의 담당자에게 넘긴다." },
  "plan-per-pr": { to: "계획이 필요하면 이 PR 의 범위로만 세우고, 계획 파일은 커밋하지 않는다." },
  "ask-only": {
    to: "스펙과 설계에 없는 화면이나 외부 API 계약 변경, 기록된 결정을 뒤집는 일, 지시서 범위를 넘는 변경, 데이터 삭제가 필요하면 하지 않고 PR 본문의 `정할 것` 절에 적는다.",
  },
}

// Codex 에 보낼 때 CLOUD_RULES 위에 덮는 값. Codex 세션은 PR 을 만들지 않아 PR 에 적으라는 말 대신 마지막 답의 칸에 적게 한다
export const CODEX_RULES: Readonly<Record<string, CloudRule>> = {
  "regression-test": { to: "버그 수정이나 리뷰 반영으로 더한 테스트는 고침을 뺀 코드에서 실패하는지 확인한다. 확인할 수 없으면 마지막 답의 checks 에 이유를 적는다." },
  "technical-decisions": { to: "기술 판단은 묻지 않고 권장안으로 진행한다. 고른 안과 이유를 마지막 답의 summary 에 적는다." },
  "ask-only": { to: "화면이나 외부 API 계약 변경, 공개된 명령의 출력이나 저장 형식 변경, 기록된 결정을 뒤집는 일, 데이터 삭제가 필요하면 하지 않고 `decision` 으로 답한다." },
  "loop-none": { to: "스펙과 계획 없이 바로 구현한다. 확인한 방법과 결과는 마지막 답의 checks 에 적는다." },
}

// Codex 의 구현 단계에 보낼 때 STAGE_RULES 위에 덮는 값.
// 정할 것이 남은 채 done 으로 답하면 덜 끝낸 구현의 PR 이 열리므로 decision 이나 stopped 로 답하게 한다
export const CODEX_STAGE_RULES: Readonly<Record<string, CloudRule>> = {
  "loop-with-spec": { to: "스펙과 기술 설계는 이미 확인된 것으로 보고 다시 정하지 않는다. 코드와 어긋나 지킬 수 없으면 `decision` 으로 답한다." },
  "feature-evidence": { to: "마지막 답의 summary 에 요구사항마다 구현한 곳을, checks 에 확인한 방법과 결과를 적는다. 확인하지 못한 인수 조건은 이유와 함께 checks 에 적는다." },
  "ask-only": { to: "스펙과 설계에 없는 화면이나 외부 API 계약 변경, 공개된 명령의 출력이나 저장 형식 변경, 기록된 결정을 뒤집는 일, 데이터 삭제가 필요하면 하지 않고 `decision` 으로 답한다." },
  migration: { to: "번호가 붙는 마이그레이션이나 ADR 이 필요하면 만들지 않고 `stopped` 로 답한다." },
}

const MARK = /\s*<!--\s*orch-rule:[^>]*-->/g
const LOCAL = /\b(?:orch|orca)\b|`gh pr|코디네이터|허락|워크트리/

export function cloudRules(common: string, stage = false, codex = false): string {
  const table = { ...CLOUD_RULES, ...(codex ? CODEX_RULES : {}), ...(stage ? { ...STAGE_RULES, ...(codex ? CODEX_STAGE_RULES : {}) } : {}) }
  // Codex 에 보내지 않는 이름. 구현 단계는 번호 파일 규칙을 바꾼 문장으로 보낸다
  const skipped = ["pr-permission", "pr-attribution", "integration-evidence", "permission-denied", ...(stage ? [] : ["migration"])]
  const lines = splitRuleLines(common)
  const items = new Map(topItems(common).map((item) => [item.head, item]))
  const kept: string[] = []
  for (let index = 0; index < lines.length; index++) {
    const item = items.get(index)
    if (!item) {
      kept.push(lines[index])
      continue
    }
    const rule = (item.name && Object.hasOwn(table, item.name) ? table[item.name] : null) ?? "keep"
    if (codex && item.name && skipped.includes(item.name)) {
      index = item.end - 1
      continue
    }
    if (rule === "keep") kept.push(...item.lines)
    else if (rule !== "drop") kept.push(`- ${rule.to}`, ...(rule.rest ? item.lines.slice(1).filter((line) => !LOCAL.test(line)) : []))
    index = item.end - 1
  }
  const text = kept.map((line) => line.replace(MARK, ""))
  return withoutEmptyHeadings(text.filter((line, index) => line.trim() !== "" || (index > 0 && text[index - 1].trim() !== "")))
    .join("\n")
    .trim()
}

export const cloudMark = (id: string): string => `<!-- orch-cloud ${id} -->`
// 값이 있는 첫 줄만 본다. 그 줄이 문장이어도 뒤의 예시 줄로 넘어가지 않는다
const ACTUAL_LINE = /실행 모델:\s*`?[^\s,`].*/
// 모델 값 뒤에는 마침표, 쉼표, 줄 끝만 온다. 말이 더 이어지면 문장이라 모델로 읽지 않는다
const ACTUAL = /^실행 모델:\s*`?([^\s,`]+?)`?\.?[ \t]*(?:$|,(?:\s*effort:\s*`?([^\s,`.]+))?)/

// 세션이 PR 본문에 적은 실제 모델과 effort. 클라우드 환경이 모델 id 를 적지 못하게 하는 일이 있어 적으라고 시키지는 않는다.
// `적지 않음(이유)` 같은 문장을 모델로 읽지 않게, 알려진 Claude 모델 이름 꼴이 아니면 null(모름)이다
export function actualOf(body: string): { model: string; effort: string | null } | null {
  const found = ACTUAL.exec(ACTUAL_LINE.exec(body)?.[0] ?? "")
  if (!found || parseModel(found[1])?.provider !== "claude") return null
  return { model: found[1], effort: /^[a-z]+$/.test(found[2] ?? "") ? found[2] : null }
}

// 몇 번째 구현 PR 인지. 모르는 수는 적지 않는다. 틀린 번호를 보내면 세션이 다른 PR 의 범위를 구현한다
function whichPr(meta: SpecFrontmatter): string {
  const number = stageNumber(meta)
  if (!number) return ""
  return number.total === null ? `설계의 PR 나눔에서 ${number.part}번째 구현 PR 이다. ` : `기능 구현 PR ${number.total}개 가운데 ${number.part}번째다. `
}

// 구현 단계에서만 더하는 고정 문장. 도중에 물을 수 없으므로 스펙과 설계에 없는 결정은 PR 에 남겨 사람이 정하게 한다
const stageLines = (meta: SpecFrontmatter, docs: FeatureDocs): string[] => [
  `${whichPr(meta)}맡은 단계는 \`${meta.loop.stages!.trim()}\` 하나다. 스펙, 기술 설계, 독립 검증, 문서 통합 단계는 하지 않는다.`,
  docs.design === docs.spec
    ? `구현하기 전에 스펙 \`${docs.spec}\` 을 끝까지 읽는다. 기술 설계는 그 안의 \`## 기술 설계\` 절이다.`
    : `구현하기 전에 스펙 \`${docs.spec}\` 과 기술 설계 \`${docs.design}\` 를 끝까지 읽는다.`,
  "기술 판단은 권장안으로 진행하고 고른 안과 이유를 PR 본문의 결정 절에 적는다.",
  "스펙과 설계에 없는 결정이 필요하면 고르지 않는다. 그 결정 없이 할 수 있는 데까지 구현하고 PR 을 Draft 로 둔다. PR 본문의 `정할 것` 절에 정할 내용, 고를 수 있는 안, 권장안, 남은 일을 적는다.",
]

// Codex 세션에 구현 단계에서만 더하는 문장
const codexStageLines = (meta: SpecFrontmatter, docs: FeatureDocs): string =>
  [
    `${whichPr(meta)}맡은 단계는 \`${meta.loop.stages!.trim()}\` 하나다. 스펙, 기술 설계, 독립 검증, 문서 통합 단계는 하지 않는다.`,
    docs.design === docs.spec
      ? `구현하기 전에 스펙 \`${docs.spec}\` 을 끝까지 읽는다. 기술 설계는 그 안의 \`## 기술 설계\` 절이다.`
      : `구현하기 전에 스펙 \`${docs.spec}\` 과 기술 설계 \`${docs.design}\` 를 끝까지 읽는다.`,
    "스펙과 설계에 없는 결정이 필요하면 고르지 않는다. 그 결정 없이 할 수 있는 데까지 구현해 검사를 통과한 커밋을 push 한 뒤 `decision` 으로 답하고 reason 에 정할 내용을 적는다. 결정이 남았는데 `done` 으로 답하지 않는다.",
  ].join("\n")

// 플러그인이 없는 세션이 스킬 파일을 받을 공개 저장소. .claude-plugin/plugin.json 의 repository 와 같은지 테스트가 확인한다
export const PLUGIN_REPOSITORY = "https://github.com/jon890/fos-skills"

// 두 제공자에 같은 뜻으로 보내는 문장. 고른 이유를 적는 자리와 막혔을 때 할 일만 다르다
const aloneLine = (stage: boolean, judgement: string, where: string): string =>
  `끝까지 혼자 진행한다. 이 세션에는 답할 사람이 없다. 질문하고 멈추지 않는다.${stage ? "" : ` ${judgement}이 필요하면 지시를 만족하는 가장 작은 변경을 고르고 이유를 ${where} 적는다.`}`

// paths 는 함께 도는 작업과 겹치지 않는지 보는 예상 범위다. 금지 목록으로 보내면 파일 하나가 빠졌을 때 세션이 일을 남긴다(2026-12-25)
const scopeLines = (meta: SpecFrontmatter, need: string, where: string, blocked: string): string[] => [
  `고칠 것으로 예상한 파일: ${(meta.paths ?? []).map((path) => `\`${path}\``).join(", ")}. ${need} 파일이면 이 목록 밖이어도 고치고, 그 파일과 이유를 ${where} 적는다. 그렇게 고친 파일은 지시서 범위 안으로 본다. 꼭 필요하지 않은 정리나 개선은 목록 밖에서 하지 않는다.`,
  `작업 지시가 고치지 말라고 적은 파일(함께 도는 다른 작업의 파일 등)은 꼭 필요해도 고치지 않는다. 그 파일을 고쳐야 끝나는 일이면 할 수 있는 데까지 ${blocked}`,
]

// base 는 시작 브랜치이자 PR 의 base 다. defaultBranch 와 다르면 저장소 규칙이 말하는 기본 브랜치보다 앞선다고 적는다.
// docs 는 gate.ts 의 featureDocs 가 확인한 문서다. 작은 작업이면 null 이다
export type PromptInput = { id: string; meta: SpecFrontmatter; docs: FeatureDocs | null; title: string; body: string; common: string; base: string; defaultBranch?: string; issue: string | null }

export function cloudPrompt({ id, meta, docs, title, body, common, base, defaultBranch = base, issue }: PromptInput): string {
  const draft = meta.merge?.draft
  const stage = docs ? cloudStage(meta) : null
  const other = base !== defaultBranch
  const from = other ? `\`git fetch origin ${base}\` 로 받은 \`origin/${base}\` 최신에서` : `저장소의 기본 브랜치 \`${base}\` 최신에서`
  const fixed = [
    `다른 일을 하기 전에 먼저 ${from} \`${meta.branch}\` 브랜치를 만들고 \`git push -u origin ${meta.branch}\` 로 그대로 push 한다. 원격의 이 브랜치로 세션이 시작했는지 확인한다. 빈 커밋은 만들지 않고, 브랜치 이름을 바꾸지 않는다.`,
    ...(other
      ? [
          `이 작업의 시작 브랜치와 PR base 는 \`${base}\` 다. 저장소 문서나 뒤의 규칙에 base 가 \`${defaultBranch}\` 라거나 \`origin/${defaultBranch}\` 를 쓰라는 문장이 있어도 \`${base}\` 와 \`origin/${base}\` 로 바꿔 읽는다. 기준 브랜치를 합칠 때도 같다.`,
        ]
      : []),
    aloneLine(stage !== null, "판단", "PR 본문에"),
    ...(stage && docs ? stageLines(meta, docs) : []),
    ...scopeLines(meta, "작업 지시를 끝내는 데 꼭 필요한", "PR 본문에", "하고 PR 을 연다. 남은 일과 필요한 파일을 PR 본문에 적는다."),
    "도구 출력 파일은 `sed`, `cat` 같은 셸 명령 대신 Read 도구로 읽는다. 확인 창이 뜨는 명령은 되풀이하지 않고 다른 방법을 쓴다.",
    `PR 하나를 \`${base}\` 를 base 로 연다. \`gh pr\` 명령은 막혀 있으므로 내장 GitHub 도구나 \`gh api\` 를 쓴다.`,
    ...(draft ? [`PR 은 Draft 로 연다. 이유: ${draft}`] : []),
    ...(issue ? [issueLine(issue)] : []),
    `PR 본문에 \`${cloudMark(id)}\` 를 글자 그대로 한 줄로 넣고, 본문을 고칠 때도 지우지 않는다.`,
    "PR 을 연 뒤 CI 결과를 보고, 실패하면 원인을 고쳐 같은 브랜치에 push 한다.",
    "PR 을 머지하지 않고 자동 머지도 켜지 않는다.",
    "커밋, PR 제목, PR 본문에 이 세션의 주소와 사용자 컴퓨터의 경로(`/Users/`, `~/`)를 적지 않는다.",
    "`rm` 이 든 명령을 쓰지 않고, 세션에 저장소를 추가하거나(`add_repo` 등) 플러그인을 설치하는 도구를 부르지 않는다. 승인을 기다리며 세션이 멈추고 눌러 줄 사람이 없다. 임시 폴더와 임시 워크트리는 그대로 둔다. 저장소 파일은 `git rm` 으로 지운다.",
    "이 환경에는 `orch`, `orca` 명령과 사용자 컴퓨터의 파일이 없다. 그것을 쓰라는 규칙은 건너뛰고, 건너뛴 규칙을 PR 본문에 적는다.",
    `fos-skills 플러그인도 없다. 지시가 fos-skills 스킬의 문서나 스크립트를 말하는데(설치 경로로 적혀 있어도 같다) 작업 저장소에 그 파일이 없으면, 저장소 밖의 새 임시 폴더에 \`git clone --depth 1 ${PLUGIN_REPOSITORY}\` 로 받아 읽는다. 받은 파일은 커밋하지 않는다. clone 도 실패하면 그 파일 없이 할 수 있는 데까지 하고, 하지 못한 일을 PR 본문에 적는다.`,
    // 문서 검사는 CI 가 아니라 작성 단계의 adr-docs.ts 하나다(ADR-026). 플러그인이 없는 세션도 같은 clone 으로 돌린다
    `Markdown 파일을 바꿨으면 PR 을 열기 전에 작업 저장소에서 \`node <검사 파일> check --changed-since origin/${base}\` 를 돌린다. 검사 파일은 \`skills/plan/scripts/adr-docs.ts\` 다. 작업 저장소에 그 파일이 있으면 fos-skills 자신이므로 clone 하지 않고 그 파일을 쓴다. 없으면 위와 같이 clone 한 폴더의 파일을 쓰고, 아직 받지 않았으면 그때 clone 한다. \`PR 밖 위반:\` 아래는 고치지 않는다. 그 표시가 없으면 출력된 위반을 모두 고치고, 종료 코드가 0 이 될 때까지 다시 돌린다. clone 이 실패하거나 위반 줄 없이 실행이 실패하거나 종료 코드가 2 이면 문서 검사를 돌리지 못했다고 PR 본문에 적고 PR 은 연다.`,
  ]
  return `# ${title}

사람이 지켜보지 않는 클라우드 세션의 작업이다. 이 절의 지시가 뒤의 저장소 규칙과 작업 지시보다 앞선다.

${fixed.map((line) => `- ${line}`).join("\n")}

${cloudRules(common, stage !== null)}

## 작업 지시

${body.replace(/^\s*#\s[^\n]*\n/, "").trim()}
`
}

export function codexPrompt(input: Pick<PromptInput, "id" | "title" | "meta" | "docs" | "body" | "common" | "base">, slug: string, start: string): string {
  const { id, title, meta, docs, body, common, base } = input
  const stage = docs ? cloudStage(meta) : null
  return [
    `작업 ${id}. 아래 지시보다 이 실행 조건이 우선한다.`,
    `/workspace 아래의 대상 저장소 폴더로 이동한다. origin이 github.com/${slug}인지 확인하고 다르거나 확인할 수 없으면 중단한다.`,
    [
      "다음 git 명령을 순서대로 실행한다. 얕은 저장소라면 fetch에 `--unshallow`를 추가한다. 어느 명령이든 실패하면 다음 명령을 실행하지 않고 중단한다.",
      "```sh",
      `git fetch origin ${shQuote(`+refs/heads/${base}:refs/remotes/origin/${base}`)} &&`,
      `git cat-file -e ${shQuote(`${start}^{commit}`)} &&`,
      `git merge-base --is-ancestor ${shQuote(start)} ${shQuote(`refs/remotes/origin/${base}`)} &&`,
      `git switch -c ${shQuote(meta.branch!)} ${shQuote(start)}`,
      "```",
    ].join("\n"),
    "기존 의존성을 설치할 때 쓴 lockfile과 시작 커밋의 lockfile이 다르거나 일치하는지 확인할 수 없으면 저장소의 설치 명령으로 다시 설치한다. 설치 실패로 검사를 돌릴 수 없으면 중단한다.",
    [
      aloneLine(stage !== null, "기술 판단", "summary 에"),
      `${stage ? "스펙과 설계에 없는 " : ""}화면이나 외부 API 계약 변경, 기록된 결정을 뒤집는 일, 데이터 삭제${stage ? "나 그 밖의 결정이" : "가"} 필요하면 하지 않고 \`decision\` 으로 답한다.`,
      ...scopeLines(meta, "작업 지시를 끝내는 데 꼭 필요하거나 저장소 검사가 요구하는", "summary 에", "하고 검사를 통과한 커밋을 push 한 뒤 `stopped` 로 답하고 reason 에 필요한 파일을 적는다."),
    ]
      .map((line) => `- ${line}`)
      .join("\n"),
    "검사를 통과하면 커밋하고 지정한 브랜치만 강제 옵션 없이 push한다. `decision` 이나 `stopped` 로 끝낼 때도 검사를 통과한 커밋이 있으면 답하기 전에 지정한 브랜치를 먼저 push한다. 검사를 통과하지 못한 변경은 push하지 않는다. `decision` 과 `stopped` 답에는 summary 가 없으므로, 예상 목록 밖의 파일을 고쳤으면 그 파일과 이유를 커밋 메시지에도 적는다. PR과 댓글은 만들지 않는다.",
    `마지막 답은 JSON 하나다. 완료는 ${JSON.stringify({ id, branch: meta.branch, result: "done", head: "push한 전체 커밋 해시", title: "PR 제목", summary: "무엇을 왜 바꿨는지", checks: "확인한 방법과 결과" })}, 결정 필요는 result를 decision, 중단은 stopped로 바꾸고 title, summary, checks를 뺀다. 검사를 통과한 커밋을 push했으면 head에 그 전체 커밋 해시를 적고, 없으면 head를 뺀다. decision과 stopped에는 환경 값, 계정, 스레드 식별자를 빼고 한 문장으로 이유를 reason에 적는다. title, summary, checks는 PR에 그대로 공개되므로 한국어로 쓰고 환경 값, 계정, 스레드 식별자, 주소, 컴퓨터의 경로, 토큰, 비밀번호, 인증 헤더를 적지 않는다.`,
    ...(stage && docs ? [codexStageLines(meta, docs)] : []),
    cloudRules(common, stage !== null, true),
    title,
    body,
  ].join("\n\n")
}
