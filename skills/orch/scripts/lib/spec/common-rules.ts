// 공통 지시서의 항목과 이름 표시를 읽는 규칙, 이름 표, 조건부 규칙. 합치기(common-document.ts), 정리, lint 가 함께 쓴다.
import { ConfigError, loadConfig } from "../config.ts"
import { blankCode as outsideFences, lineKinds } from "../../../../../modules/kit/code-fence.ts"
import { integrationRules } from "../../core/integration-evidence.ts"

// 이유에 `->` 나 `<값>` 이 들어도 표지를 놓치지 않게 닫는 `-->` 까지 읽는다
const RULE_MARK = /<!--\s*orch-rule:\s*([A-Za-z0-9_-]+)(.*?)-->/g
// 코드 블록 안의 줄을 빈 줄로 바꾼다. 줄 번호는 그대로다. 예시로 인용한 제목과 줄을 판정에 쓰지 않으려는 것이다
export { outsideFences }

export type RuleMark = { name: string; no: number; keep: boolean; error?: string }

export function ruleMarks(text: string): RuleMark[] {
  return outsideFences(text.split(/\r\n|[\n\r\u2028\u2029]/)).flatMap((line, index) =>
    [...line.matchAll(RULE_MARK)].map((m) => {
      const tail = m[2].trim()
      const keep = /^keep(?:\s+이유:\s*.+)?$/i.test(tail)
      return { name: m[1], no: index + 1, keep, ...(tail && !keep ? { error: `표지 ${m[1]}:${index + 1} 의 뒤꼬리를 알 수 없다: ${tail}` } : {}) }
    }),
  )
}

// 이름 표. 틀(templates/spec-common.md)의 Git 이력에 한 번이라도 있던 이름은 아래 둘 중 한 곳에 있다.
// 규칙을 없애면 이름을 RETIRED_RULES 로 옮긴다. 지우기만 하면 그 이름을 적은 저장소가 모르는 이름으로 막힌다.
export const RULE_NAMES: readonly string[] = [
  "assigned-worktree",
  "branch-push",
  "read-first",
  "dependencies",
  "no-early-base-merge",
  "no-board-edit",
  "spec-scope",
  "commit-format",
  "commit-attribution",
  "git-safety",
  "docs-with-code",
  "migration",
  "verify",
  "regression-test",
  "heavy-queue",
  "wait-for-checks",
  "integration-evidence",
  "pr-permission",
  "draft-ready",
  "pr-attribution",
  "trusted-review-bot",
  "review-workflow",
  "independent-review",
  "review-once",
  "own-until-merged",
  "base-conflict",
  "status-only",
  "status-not-escalation",
  "coordinator-commands",
  "no-delegated-delete",
  "permission-denied",
  "no-config-edit",
  "secrets",
  "shared-db-migration",
  "remote-access",
  "own-processes",
  "file-edit-tool",
  "no-timeout-command",
  "subagent-no-orca",
  "browser-space",
  "docker-labels",
  "docker-build-slot",
  "tool-output",
  "handoff-path",
  "run-to-completion",
  "technical-decisions",
  "no-reconfirm",
  "ask-only",
  "worker-ask",
  "provider-limit-fallback",
  "launch-effective-pr-body",
  "finish-verify",
  "finish-push",
  "pr-body-path",
  "post-blocked",
  "ready-status",
  "finish-own",
  "done-after-merged",
  "remaining-prs",
  "wait-in-turn",
  "worker-done-once",
  "feature-loop",
  "spec-interview",
  "implementation-no-pr",
  "skill-confirm-steps",
  "feature-stage-section",
  "board-item",
  "loop-with-spec",
  "loop-none",
  "feature-evidence",
  "implementation-only",
  "design-docs",
  "plan-per-pr",
  "design-pr-no-plan",
  "next-plan-path",
  "resumable-plan",
  "plan-overlay",
  "phase-naming",
  "review-in-worker",
  "subagent-parallel-only",
  "subagent-unnamed",
  "feedback-add",
  "skill-feedback",
  "no-skill-edit",
  "study-candidates",
  "knowledge-candidates",
]

export const RETIRED_RULES: Readonly<Record<string, string>> = {
  adr: "migration 의 번호 예약 규칙에 합쳤다",
  "review-subagents": "검토는 worker 가 직접 한다(review-in-worker)",
  "wait-subagent": "검토는 worker 가 직접 한다(review-in-worker)",
  "study-add": "study-candidates 로 이름을 바꿨다",
  "verify-provider-limit": "provider-limit-fallback 으로 이름을 바꿨다",
}

const LINE_BREAK = /\r\n|[\n\r\u2028\u2029]/
export const splitRuleLines = (text: string): string[] => text.split(LINE_BREAK)

// 옛 범위 규칙의 문구를 알린다. 코드 블록의 예시와 HTML 표지는 판정에서 뺀다.
export function oldScopeLines(text: string): number[] {
  const old = /지시서\s+범위(?:를\s+넘는\s+변경|\s*밖의\s+파일은\s+고치지\s+않는다)|PLAN-PATHS-MISSING.*모아.*묻는다/
  return outsideFences(splitRuleLines(text)).flatMap((line, index) => (old.test(line.replace(/<!--.*?-->/g, "")) ? [index + 1] : []))
}

// 최상위 목록 항목. 들여쓴 줄과 그 사이 빈 줄까지 한 항목이고 끝의 빈 줄은 뺀다. 줄 번호는 0부터이고 end 는 다음 줄이다
export type TopItem = { head: number; end: number; lines: string[]; name: string | null }
const TOP_ITEM = /^(?:[-*+]|\d+[.)])\s+/

export function topItems(text: string): TopItem[] {
  const lines = splitRuleLines(text)
  const kinds = lineKinds(lines)
  const visible = outsideFences(lines)
  const items: TopItem[] = []
  for (let head = 0; head < lines.length; head++) {
    if (!TOP_ITEM.test(visible[head])) continue
    let end = head + 1
    while (end < lines.length) {
      const line = lines[end]
      // 들여쓴 코드 블록 안에서는 들여쓰지 않은 줄도 항목의 내용이다
      if ((kinds[end] === "text" || kinds[end] === "open") && line.trim() !== "" && !/^\s/.test(line)) break
      end++
    }
    while (lines[end - 1].trim() === "") end--
    items.push({ head, end, lines: lines.slice(head, end), name: ruleMarks(visible[head])[0]?.name ?? null })
    head = end - 1
  }
  return items
}

// 저장소 파일에 적은 이름의 문제. errors 가 있으면 띄우지 않는다. 없앤 이름은 경고다. misplaced 는 하위 줄에만 이름이 있는 항목이다
export type NameIssue = { no: number; message: string }

export function nameIssues(text: string): { errors: NameIssue[]; warnings: NameIssue[]; misplaced: TopItem[] } {
  const items = topItems(text)
  const marks = ruleMarks(text)
  const errors: NameIssue[] = marks.filter((mark) => mark.error).map((mark) => ({ no: mark.no, message: mark.error! }))
  const warnings: NameIssue[] = []
  const misplaced: TopItem[] = []
  for (const name of new Set(marks.map((mark) => mark.name))) {
    const rows = marks.filter((mark) => mark.name === name)
    if (rows.length > 1) errors.push({ no: rows[0].no, message: `같은 규칙 이름 ${name} 이 둘 이상 있다: ${rows.map((mark) => mark.no).join(", ")}줄` })
    if (Object.hasOwn(RETIRED_RULES, name)) warnings.push({ no: rows[0].no, message: `${name} 은 스킬이 없앤 규칙 이름이다. ${RETIRED_RULES[name]}. 문장은 저장소 규칙으로 남긴다` })
    else if (!RULE_NAMES.includes(name)) errors.push({ no: rows[0].no, message: `공통 규칙에 없는 이름이다: ${name}` })
  }
  for (const mark of marks) {
    const item = items.find((row) => mark.no - 1 >= row.head && mark.no - 1 < row.end)
    if (!item) errors.push({ no: mark.no, message: `규칙 이름 ${mark.name} 이 최상위 목록 항목에 있지 않다. 바꿔 쓸 항목의 첫 줄에 적는다` })
    else if (mark.no - 1 !== item.head && item.name === null) {
      if (!misplaced.includes(item)) misplaced.push(item)
      errors.push({ no: mark.no, message: `규칙 이름 ${mark.name} 이 하위 줄에만 있다. 항목의 첫 줄(${item.head + 1}줄)로 옮긴다` })
    }
  }
  for (const item of items) {
    const own = marks.filter((mark) => mark.no - 1 >= item.head && mark.no - 1 < item.end)
    if (item.name !== null && own.length > 1) errors.push({ no: item.head + 1, message: `한 항목에 규칙 이름이 둘 이상 있다: ${own.map((mark) => mark.name).join(", ")}` })
  }
  return { errors: errors.sort((a, b) => a.no - b.no), warnings, misplaced }
}

// 조건부 규칙. 조건이 거짓인 저장소의 합친 문서에는 넣지 않는다. 저장소가 바꿔 쓴 규칙은 조건과 관계없이 넣는다
export const CONDITIONAL_RULES: Record<string, (repoRoot: string) => boolean> = {
  migration: (repoRoot) => configured(repoRoot, "migrations", ["dirs", "watch"]) || configured(repoRoot, "adr", ["dirs"]),
  "integration-evidence": (repoRoot) => {
    try {
      return integrationRules(loadConfig(repoRoot)).length > 0
    } catch (e) {
      if (e instanceof ConfigError) return false
      throw e
    }
  },
}

// 설정 절의 keys 가운데 하나라도 비지 않은 객체인지. 설정을 읽지 못하면 거짓이다
function configured(repoRoot: string, name: "migrations" | "adr", keys: string[]): boolean {
  let body: unknown
  try {
    body = loadConfig(repoRoot)[name]
  } catch (e) {
    if (e instanceof ConfigError) return false
    throw e
  }
  if (typeof body !== "object" || body === null) return false
  const filled = (value: unknown) => typeof value === "object" && value !== null && Object.keys(value).length > 0
  return keys.some((key) => filled((body as Record<string, unknown>)[key]))
}

// 이름이 붙은 항목의 본문. 첫 줄의 목록 기호와 빈 줄을 뺀다
export function ruleBodies(text: string): Map<string, { no: number; body: string }> {
  return new Map(
    topItems(text)
      .filter((item) => item.name !== null)
      .map((item) => [
        item.name!,
        {
          no: item.head + 1,
          body: item.lines
            .map((line, index) => (index === 0 ? line.replace(TOP_ITEM, "") : line).trimEnd())
            .filter((line) => line !== "")
            .join("\n"),
        },
      ]),
  )
}
