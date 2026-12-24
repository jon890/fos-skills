// 줄 형식 지시서를 같은 실행 값의 YAML 프론트매터 지시서로 바꾼다(docs/features/orch/spec-frontmatter/spec.md 의 REQ5).
//
// 옛 판독기(lib/spec/spec.ts, lib/review/review.ts, lib/spec/spec-reserve.ts, lib/pr/last-pr.ts)가 읽는 값을 그대로 프론트매터에 옮기고,
// 옛 실행 줄(lib/spec/spec-frontmatter.ts 의 legacyLines), 공통 지시서 줄, 번호 예약 결과 블록을 본문에서 지운다.
// 결과는 writeSpecFrontmatter 가 같은 판독기로 다시 검사한다.
//
// 허락 문장은 자연어라 동작 목록을 추정한다. 미리보기는 추정 목록과 원문을 함께 보여 주고,
// 허락 줄이 있는 지시서를 --write 로 쓸 때는 --permissions 로 동작을 명시해야 한다(스펙 DECISION3).
// `experiment:` 줄은 프론트매터 experiment 칸으로 옮긴다. 형식이 틀리면 옮기지 않는다.
//
// 사용법:
//     spec-migrate.ts SPEC_FILE [--permissions CSV] [--common PATH] [--write]
//
//     --permissions  허락 동작 목록(push, pr-create, pr-ready, ci-rerun, review-comment, pr-comment). 빈 값은 허락 없음이다
//     --common       공통 지시서 경로. 지시서에 공통 지시서 경로가 없을 때 준다
//     --write        미리보기 대신 파일을 바꾼다
//
// 출력:
//     MIGRATE-PREVIEW <파일>   바꿀 프론트매터와 지울 줄. 파일은 그대로다
//     MIGRATE-WRITTEN <파일>   파일을 바꿨다
//     MIGRATE-ALREADY <파일>   이미 새 형식이다
//     MIGRATE-FAIL <파일>      옮길 수 없다. 뒤 줄이 이유다
//
// 종료 코드: 0 바꿨거나 미리보기를 냈거나 이미 새 형식, 1 옮길 수 없음, 2 사용법 오류나 읽기 실패

import { existsSync, readFileSync, realpathSync } from "node:fs"
import { basename } from "node:path"
import { fileURLToPath } from "node:url"
import { parseArgs } from "node:util"
import { lineKinds } from "../../../../modules/kit/code-fence.ts"
import { expandArgs } from "../lib/args.ts"
import { atomicWrite } from "../lib/fs.ts"
import { outsideFences } from "../lib/spec/common-rules.ts"
import { specDeclaresFollowUp } from "../lib/pr/last-pr.ts"
import { reviewPrOfSpec, reviewPrOfSpecName, verifyTargetOfSpec } from "../lib/review/review.ts"
import {
  assignsMergeToHuman,
  autoStepNumberOf,
  boardIdOf,
  boardNewOf,
  boardNoneOf,
  experimentOf,
  featureSpecTarget,
  featureStageLine,
  interimOf,
  launchBranch,
  permissionsOf,
  prRowLine,
  prRowOf,
  selectionsOf,
  skipsPrReady,
  taskFirstLine,
  workerRoleOf,
} from "../lib/spec/spec.ts"
import { BLOCK_END, BLOCK_START, reserveRequestsOf, type Reserved } from "../lib/spec/spec-reserve.ts"
import { legacyLines, legacyMergeHoldLines, PERMISSIONS, readSpecFrontmatter, writeSpecFrontmatter, type Permission, type SpecFrontmatter } from "../lib/spec/spec-frontmatter.ts"
import { renderHelp, usageLine } from "../lib/help/format.ts"
import { SPEC_HELP, specNext } from "../lib/help/spec.ts"

const HELP = SPEC_HELP["spec migrate"]
const USAGE = usageLine(HELP)

// name 은 지시서 파일 이름이다. 옛 판독기는 `spec-review-pr-<N>.md` 이름으로도 리뷰 PR 을 찾는다
export type MigrateOptions = { permissions?: Permission[]; common?: string; name?: string }
export type Migration = { text: string | null; meta: Partial<SpecFrontmatter>; removed: number[]; notes: string[]; problems: string[] }

// 허락 문장에서 동작을 추정하는 낱말. 부정문("push 는 하지 않는다")은 구분하지 못해 --write 에 명시를 요구한다
const GUESS: [Permission, RegExp][] = [
  ["push", /\bpush\b/i],
  ["pr-create", /PR\s*(?:을|를)?\s*(?:생성|열|연다|여는)|PR\s*열기/i],
  ["pr-ready", /gh\s+pr\s+ready|Ready\s*전환|pr-ready/],
  ["ci-rerun", /재실행/],
  ["review-comment", /리뷰\s*(?:스레드\S*\s*)?(?:의\s*)?회신|COMMENT\s*리뷰|리뷰\s*(?:등록|게시)/i],
  ["pr-comment", /댓글/],
]
const PLAN_ONLY = /이 지시서는\s*계획까지만 맡는다|구현과\s+PR\s*은\s+코디네이터가\s+(?:계획을\s+보고\s+)?새\s+지시서로/
const COMMON_LINE = /^\s*(?:[-*]\s+)?(?:\*\*)?공통 지시서(?:\*\*)?\s*:/
const OWNED_LINE = /^\s*(?:[-*]\s+)?(?:\*\*)?담당(?:\*\*)?\s*:/
const PERMISSION_LINE = /^(\s*(?:[-*]\s+)?)(?:\*\*)?허락(?:\*\*)?\s*:\s*(?:\*\*)?\s*(.+?)\s*$/
const NO_MERGE = /^\s*(?:(?:[-*]|\d+[.)])\s+)?머지하지 않는다(?:[.\s]|$)/
const COMMON_REF = /(?:^|[\s`'"(<[:])([^\s`'"()<>[\]]*spec-common\.md)(?![\w.-])/
const RESULT = /^-\s+(sql|java|adr)\s+(\S+)\s+(.+?):\s+(\S+)\s+`([^`]+)`\s*$/

export function guessPermissions(phrases: string[]): Permission[] {
  const text = phrases.join(" ")
  return PERMISSIONS.filter((name) => GUESS.find(([key]) => key === name)![1].test(text))
}

function reservedResults(text: string): Reserved[] {
  const start = text.indexOf(BLOCK_START)
  const end = text.indexOf(BLOCK_END)
  if (start < 0 || end < start) return []
  return text
    .slice(start, end)
    .split("\n")
    .flatMap((line) => {
      const m = RESULT.exec(line.trim())
      return m ? [{ kind: m[1] as Reserved["kind"], module: m[2], name: m[3], label: m[4], path: m[5] }] : []
    })
}

// 지우는 줄에 있지만 프론트매터로 가지 않는 글. 파일을 바꾸면 사라지므로 메모로 알린다
function lostText(lines: string[], removed: ReadonlySet<number>, meta: Partial<SpecFrontmatter>): string[] {
  const notes: string[] = []
  const seen = new Set<string>()
  const firstTask = taskFirstLine(lines.join("\n"))?.line
  const block = [lines.findIndex((line) => line.includes(BLOCK_START)), lines.findIndex((line) => line.includes(BLOCK_END))]
  for (const no of [...removed].sort((a, b) => a - b)) {
    if (block[0] >= 0 && no > block[0] && no <= block[1] + 1) continue
    const line = lines[no - 1]
    const words = line.replaceAll("**", "").replace(/^\s*(?:(?:[-*]|\d+[.)])\s+)?(?:\[[ xX]\]\s+)?/, "")
    const name = /^(브랜치|worker 선택|리뷰 PR|검증 대상|보드 항목 id)\s*:/.exec(words)?.[1]
    const moved = { "리뷰 PR": /^리뷰 PR\s*:\s*#?\d/.test(words) && meta.kind !== "pr", "검증 대상": meta.target !== undefined, 브랜치: meta.branch !== undefined }
    if (name && (seen.has(name) || (moved as Record<string, boolean>)[name] === false)) notes.push(`${no}줄은 옮기지 않고 지운다: ${line.trim()}`)
    if (name) seen.add(name)
    // 뒤에 설명이 붙어 머지 담당으로 읽지 못한 줄이다
    if (!meta.merge?.by && /^(?:머지|사람이|사용자가|담당자가)/.test(words) && !words.startsWith("머지 보류")) {
      notes.push(`${no}줄은 옮기지 않고 지운다: ${line.trim()}`)
      continue
    }
    const tail =
      /^(?:머지는\s+(?:사람이|사용자가|담당자가)\s+(?:직접\s+)?한다|(?:사람이|사용자가|담당자가)\s+(?:직접\s+)?머지한다|머지하지 않는다|공통 지시서\s*:.*?다)[.!]?\s+(\S.*)$/.exec(words)?.[1] ??
      (no === firstTask ? /^루프를 쓴다\s*\(.*?\)[.\s]*(\S.*)$/.exec(words)?.[1] : undefined)
    if (tail) notes.push(`${no}줄의 뒤 글은 옮기지 않는다: ${tail.trim()}`)
  }
  return notes
}

export function migrateSpec(raw: string, options: MigrateOptions = {}): Migration {
  const result: Migration = { text: null, meta: {}, removed: [], notes: [], problems: [] }
  const fail = (message: string) => {
    result.problems.push(message)
    return result
  }
  const document = readSpecFrontmatter(raw)
  if (document.format !== "legacy") return fail(document.format === "frontmatter" ? "이미 새 형식이다" : "프론트매터가 깨진 지시서다. 먼저 오류를 고친다")
  const text = raw.startsWith("﻿") ? raw.slice(1) : raw
  const lines = text.split(/\r?\n/)
  const newline = text.includes("\r\n") ? "\r\n" : "\n"
  const problems = result.problems

  // 작업 유형과 대상
  const visible = outsideFences(lines)
  const interim = interimOf(text)
  const reviewPr = reviewPrOfSpec(visible.join("\n")) ?? (options.name ? reviewPrOfSpecName(options.name) : null)
  const verify = workerRoleOf(text) === "verify"
  const kind: SpecFrontmatter["kind"] = interim ? "pr" : verify ? "verify" : reviewPr !== null ? "review" : "work"
  const meta: Record<string, unknown> = { version: 1, kind }
  if (interim) {
    if (interim.pr === null) problems.push("`중간 과정:` 줄에 PR 번호가 없다")
    else meta.pr = Number(interim.pr)
  } else if (reviewPr !== null) meta.pr = reviewPr
  if (verify && reviewPr === null) {
    try {
      const target = verifyTargetOfSpec(visible.join("\n"))
      if (target) meta.target = target.head ? `${target.branch} ${target.head}` : target.branch
    } catch (e) {
      problems.push((e as Error).message)
    }
  }

  const branch = launchBranch(text)
  if ("branch" in branch) meta.branch = branch.branch
  else if (kind === "work" || kind === "pr") problems.push(`${branch.no}줄: ${branch.error}`)

  // 공통 지시서. 머리(첫 `## ` 제목 앞)의 코드 블록 밖만 본다
  const headEnd = visible.findIndex((line) => /^##\s/.test(line))
  const head = visible.slice(0, headEnd < 0 ? lines.length : headEnd)
  const commonAt = head.findIndex((line) => COMMON_REF.test(line))
  const common = options.common ?? (commonAt >= 0 ? COMMON_REF.exec(head[commonAt])![1] : undefined)
  if (common) meta.common = common
  else problems.push("공통 지시서 경로를 찾지 못했다. --common 으로 준다")

  // 담당. spec-lint 의 readSpec 처럼 코드 블록 밖에 있는 모든 담당 줄의 백틱 값을 합친다
  const owned = [...new Set(visible.filter((line) => OWNED_LINE.test(line)).flatMap((line) => [...line.matchAll(/`([^`]+)`/g)].map((m) => m[1].trim())))]
  if (owned.length) meta.paths = owned

  // worker 선택
  const selection = selectionsOf(text)[0]
  if (!selection) problems.push("`worker 선택:` 줄이 없다")
  else if (selection.problems.length) problems.push(`${selection.no}줄: worker 선택 줄에 ${selection.problems.join(", ")} 이(가) 없다`)
  else {
    const reason = /(?:^|[.\s])이유\s*:\s*(.+?)\.?\s*$/.exec(lines[selection.no - 1])?.[1] ?? ""
    meta.worker = {
      agent: selection.agent,
      model: selection.model,
      effort: selection.effort,
      row: selection.row,
      reason,
      ...(selection.outsideReason ? { outside: selection.outsideReason } : {}),
    }
  }

  // 보드
  const board: Record<string, unknown> = {}
  const boardId = boardIdOf(text)
  const none = boardNoneOf(text)
  if (boardId) {
    board.id = boardId.id
    if (boardId.note) result.notes.push(`보드 항목 id 뒤 설명은 옮기지 않는다: ${boardId.note}`)
  } else if (boardNewOf(text)) board.new = true
  else if (none) board.none = none.reason
  else if (!(kind !== "work" && meta.pr !== undefined)) problems.push("보드 항목 줄이 없다. `보드 항목 id: <id>`, `보드 항목: 새로`, `보드 항목 없음: <이유>` 가운데 하나를 적고 다시 돌린다")
  try {
    const step = autoStepNumberOf(text)
    if (step !== null) board.step = step
  } catch (e) {
    problems.push((e as Error).message)
  }
  const prRow = prRowLine(text)
  if (prRow) {
    const number = prRowOf(text)
    if (number === null) problems.push(`${prRow.line}줄: PR 줄 번호 하나를 적는다: ${prRow.text || "빈 값"}`)
    else board.pr_row = number
  }
  meta.board = board

  // 기능 루프
  const first = taskFirstLine(text)?.text ?? ""
  const target = featureSpecTarget(first)
  const loopNone = /^루프 없이\s*:\s*(.+?)\s*$/.exec(first)?.[1]
  const loop: Record<string, unknown> = {}
  if (target === "새로 쓴다") loop.new = true
  else if (target) loop.spec = target
  else if (loopNone) loop.none = loopNone
  else problems.push("`## 할 일` 첫 줄에 루프 선택(`루프를 쓴다(스펙: <경로>)`, `루프 없이: <이유>`)이 없다. 적고 다시 돌린다")
  const stages = featureStageLine(text)?.text.replaceAll("`", "").trim()
  if (stages) loop.stages = stages
  if (PLAN_ONLY.test(visible.join("\n"))) {
    if (loop.spec && (board.id || board.new)) loop.plan_handoff = true
    else problems.push("계획까지만 맡는 문장이 있지만 기능 스펙이나 보드 항목이 없어 `loop.plan_handoff` 로 옮기지 못한다")
  }
  meta.loop = loop

  // 허락
  const phrases = permissionsOf(text)
  const guessed = phrases.length ? guessPermissions(phrases) : []
  if (phrases.length) result.notes.push(`허락 원문: ${phrases.join(" ")}`, `추정한 허락: [${guessed.join(", ")}]`)
  const permissions = options.permissions ?? guessed
  meta.permissions = permissions
  const base = /\bbase\s*`?([A-Za-z0-9._/-]+)`?/.exec(phrases.join(" "))?.[1]
  if (base && permissions.includes("pr-create")) meta.pr_base = base.replace(/\.+$/, "")

  if (specDeclaresFollowUp(text)) meta.follow_up = true

  // 머지
  const merge: Record<string, unknown> = {}
  // 「머지하지 않는다」 도 PR 준비 보고 없이 끝나는 지시라 사람이 머지하는 작업으로 옮긴다(lib/spec/spec.ts 의 skipsPrReady)
  if (assignsMergeToHuman(text) || visible.some((line) => NO_MERGE.test(line))) merge.by = "human"
  const legacyHolds = legacyMergeHoldLines(text, 1)
  if (legacyHolds.length > 0) merge.draft = legacyHolds.map(({ reason }) => reason).join(" / ")
  if (Object.keys(merge).length) meta.merge = merge

  // 번호 예약
  const reserve = reserveRequestsOf(text)
  problems.push(...reserve.problems)
  if (reserve.requests.length) {
    const results = reservedResults(text)
    meta.reserve = { requests: reserve.requests, ...(results.length ? { results } : {}) }
  }

  // 모델 비교 실험. 형식이 틀린 줄은 옛 판독도 실험 이름을 기록하지 않아 고친 뒤 옮긴다
  const experiment = experimentOf(text)
  if (experiment?.problems.length) problems.push(...experiment.problems.map((problem) => `${experiment.no}줄: ${problem}`))
  else if (experiment) meta.experiment = { name: experiment.name, candidates: experiment.candidates }

  result.meta = meta as Partial<SpecFrontmatter>
  if (problems.length) return result

  // 본문: 옛 실행 줄, 머리의 공통 지시서 줄, 예약 결과 블록을 지운다.
  // 허락 줄은 실행 값이 프론트매터로 가지만 조건과 제한(draft, force push 금지, 다른 PR)은 원문에만 있어 머리를 바꾼 평문으로 남긴다
  const removed = new Set(legacyLines(text, 1).map(({ line }) => line))
  for (const { line } of legacyHolds) removed.add(line)
  if (prRow) removed.add(prRow.line)
  head.forEach((line, index) => {
    if (COMMON_LINE.test(line)) removed.add(index + 1)
  })
  const kept = new Map<number, string>()
  lines.forEach((line, index) => {
    const m = removed.has(index + 1) ? PERMISSION_LINE.exec(line) : null
    if (m) kept.set(index + 1, `${m[1]}허락 원문(실행 값은 프론트매터 permissions): ${m[2]}`)
  })
  const blockStart = lines.findIndex((line) => line.includes(BLOCK_START))
  const blockEnd = lines.findIndex((line) => line.includes(BLOCK_END))
  if (blockStart >= 0 && blockEnd >= blockStart) for (let i = blockStart; i <= blockEnd; i += 1) removed.add(i + 1)
  result.removed = [...removed].sort((a, b) => a - b)
  result.notes.push(...lostText(lines, removed, meta as Partial<SpecFrontmatter>))
  const rest = lines.flatMap((line, index) => (kept.has(index + 1) ? [kept.get(index + 1)!] : removed.has(index + 1) ? [] : [line]))
  // 잇단 빈 줄은 하나로 줄인다. 코드 블록 안의 빈 줄은 예시의 내용이라 그대로 둔다
  const kinds = lineKinds(rest)
  const body = rest
    .filter((line, index) => kinds[index] === "code" || line !== "" || index === 0 || rest[index - 1] !== "" || kinds[index - 1] === "code")
    .join(newline)
    .replace(/^(?:\s*\r?\n)+/, "")
  let written: string
  try {
    written = writeSpecFrontmatter(meta as SpecFrontmatter, body)
      .replaceAll("\n", newline)
      .replaceAll("\r\r\n", "\r\n")
  } catch (e) {
    problems.push(...(e as Error).message.split("\n"))
    return result
  }
  // 옛 판독과 새 판독이 갈리면 쓰지 않는다. 완료 판정과 남은 PR 판정이 조용히 바뀌는 것을 막는다.
  // review, verify 는 새 형식에서 PR 준비 보고 없이 끝나도록 정한 유형이라(lib/spec/spec.ts 의 skipsPrReady) 그 판정은 비교하지 않는다
  const judges = [...(kind === "work" || kind === "pr" ? [["PR 준비 보고 없이 끝나는지", skipsPrReady] as const] : []), ["같은 브랜치에 후속 PR 이 남는지", specDeclaresFollowUp] as const]
  const differs = judges.filter(([, judge]) => judge(text) !== judge(written))
  if (differs.length) {
    problems.push(...differs.map(([what]) => `옮기면 ${what}의 판정이 달라진다. 지시서를 고치거나 직접 옮긴다`))
    return result
  }
  result.text = written
  return result
}

function permissionList(value: string): Permission[] {
  const names = value
    .split(",")
    .map((name) => name.trim())
    .filter(Boolean)
  const unknown = names.filter((name) => !(PERMISSIONS as readonly string[]).includes(name))
  if (unknown.length) throw new Error(`모르는 허락: ${unknown.join(", ")}. 받는 값: ${PERMISSIONS.join(", ")}`)
  return names as Permission[]
}

export function main(argv: string[]): number {
  let parsed
  let permissions: Permission[] | undefined
  try {
    const options = { permissions: { type: "string" }, common: { type: "string" }, write: { type: "boolean" }, help: { type: "boolean", short: "h" } } as const
    parsed = parseArgs({ args: expandArgs(argv, options), options, allowPositionals: true })
    if (parsed.values.permissions !== undefined) permissions = permissionList(parsed.values.permissions)
  } catch (e) {
    process.stderr.write(`${USAGE}\nspec-migrate: ${(e as Error).message}\n`)
    return 2
  }
  if (parsed.values.help) {
    process.stdout.write(`${renderHelp(HELP)}\n`)
    return 0
  }
  if (parsed.positionals.length !== 1) {
    process.stderr.write(`${USAGE}\nspec-migrate: 지시서 하나를 준다\n`)
    return 2
  }
  const file = parsed.positionals[0]
  let raw: string
  try {
    raw = readFileSync(file, "utf8")
  } catch (e) {
    process.stderr.write(`spec-migrate: 지시서를 읽지 못했다: ${(e as Error).message}\n`)
    return 2
  }
  if (readSpecFrontmatter(raw).format === "frontmatter") {
    process.stdout.write(`MIGRATE-ALREADY ${file}\n`)
    return 0
  }
  const migration = migrateSpec(raw, { permissions, common: parsed.values.common, name: basename(file) })
  const notes = migration.notes.map((note) => `  ${note}\n`).join("")
  if (!migration.text) {
    process.stdout.write(`${specNext(`MIGRATE-FAIL ${file}`)}\n${migration.problems.map((problem) => `  ${problem}\n`).join("")}${notes}`)
    return 1
  }
  if (parsed.values.write) {
    if (permissions === undefined && permissionsOf(raw).length) {
      process.stdout.write(
        `${specNext(`MIGRATE-FAIL ${file}`)}\n  허락 줄이 있는 지시서는 --permissions 로 동작을 명시한다(예: --permissions ${(migration.meta.permissions ?? []).join(",") || "''"})\n${notes}`,
      )
      return 1
    }
    atomicWrite(file, migration.text)
    process.stdout.write(`${specNext(`MIGRATE-WRITTEN ${file}`)}\n${notes}`)
    return 0
  }
  const header = migration.text.split(/\r?\n/)
  const close = header.findIndex((line, index) => index > 0 && line === "---")
  process.stdout.write(`${specNext(`MIGRATE-PREVIEW ${file}`)}\n${notes}  지울 줄: ${migration.removed.join(", ") || "없음"}\n${header.slice(0, close + 1).join("\n")}\n`)
  return 0
}

if (import.meta.main || (process.argv[1] && existsSync(process.argv[1]) && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url))) {
  process.exitCode = main(process.argv.slice(2))
}
