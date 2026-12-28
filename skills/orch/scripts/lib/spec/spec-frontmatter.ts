// 지시서 머리의 YAML 프론트매터 판독기. 지시서 한 파일을 기존 형식, 검증한 새 형식, 오류가 있는 새 형식 가운데 하나로 돌려준다.
//
// 스펙과 설계: docs/features/orch/spec-frontmatter/spec.md, design.md.
//
// 형식 구분
//   legacy       BOM 을 뗀 첫 줄이 `---` 가 아니다. 원문(text)을 그대로 돌려주고 기존 줄 판독(lib/spec/spec.ts)이 읽는다
//   frontmatter  첫 줄이 `---` 이고 닫는 `---` 줄까지가 YAML 1.2 매핑이다. 검증한 값(meta)과 나머지 본문(body)을 준다
//   invalid      첫 줄이 `---` 인데 무엇이든 틀렸다. 원본 파일 기준 줄 번호가 붙은 오류 목록(errors)을 준다
//   시작 구분자가 있으면 닫는 줄이 없거나 YAML 이 깨져도 invalid 다. 옛 형식으로 다시 읽으면 허락과 머지 보류가 달리 읽히기 때문이다.
//
// 받지 않는 YAML
//   앵커, 별칭, 명시 태그(`!foo`, `!!str` 모두), 버전 지시문(`%YAML`), 여러 문서, 문자열이 아닌 키, 중복 키, 판독기 경고.
//   별칭은 toJS 의 maxAliasCount: 0 으로, 중복 키는 uniqueKeys 옵션으로 막는다. 문자열 아닌 키는 stringKeys 가 오류로 내고,
//   `1: x` 처럼 문자열로 바뀌는 스칼라 키는 스키마가 모르는 키로 막는다.
//   앵커만 있는 노드와 명시 태그는 yaml 옵션으로 오류가 되지 않아 노드를 돌며 막는다. 모르는 태그는 경고로만 나와 경고도 오류로 본다.
//
// 값 검사는 core/config-schema.ts 처럼 zod 의 strictObject 와 한국어 로케일을 쓴다. 키와 유형별 필수 값은 buildSchema 와 kindProblems 가 소유한다.
//
// 옛 실행 줄 검사
//   새 형식 본문에 기존 판독기가 실행 값으로 읽는 줄이 있으면 invalid 다. 한 파일에 두 형식을 섞으면 명령마다 다른 값을 읽는다.
//   기존 판독기의 인식 범위를 따른다. 브랜치, 허락, worker 선택, 담당, 번호 예약, experiment, 리뷰 PR, 검증 대상,
//   보드 항목 id, 머지 담당 문장(`머지는 사람이 한다`, `머지하지 않는다`)은 본문 전체,
//   보드 항목(새로, 없음), worker 역할, 자동 진행 단계, 중간 과정, 기능 단계는 첫 `## ` 제목 앞, 루프 선택은 `## 할 일` 첫 줄이다.
//   옛 `머지 보류:` 줄은 invalid 가 아니다. 읽지 않고 spec/spec-lint.ts 가 경고한다(legacyMergeHoldLines).
//   줄은 \n 과 \r\n 으로만 나눈다. 기존 판독기는 U+2028 같은 문자도 줄 경계로 보지만 지시서에 쓰지 않아 줄 번호 기준을 하나로 둔다.
//   코드 블록과 인용(`>`) 줄은 예시라 보지 않는다. 일반 문장 속의 허락이나 보류 낱말도 줄 머리가 아니면 보지 않는다.

import { existsSync, readFileSync, statSync } from "node:fs"
import { createRequire } from "node:module"
import { homedir } from "node:os"
import { isAbsolute, join, relative, sep } from "node:path"
import type * as Yaml from "yaml"
import type { Document, LineCounter, Node as YamlNode } from "yaml"
import type * as Z from "zod"
import { parseFeatureStagesWithError } from "../../core/feature-stages.ts"
import { outsideFences } from "./common-rules.ts"
import { taskFirstLine } from "../../core/text.ts"
import { TEMP_PATH } from "./temp-path.ts"
import { workFolderNamePattern } from "../work-folder.ts"

export const PERMISSIONS = ["push", "pr-create", "pr-ready", "ci-rerun", "review-comment", "pr-comment"] as const
export type Permission = (typeof PERMISSIONS)[number]
export const KINDS = ["work", "pr", "review", "verify"] as const

// yaml 과 zod 는 새 형식을 읽을 때만 불러온다. 옛 형식만 읽는 상주 루프와 상태 명령은 의존이 빠진 설치본에서도 돌아야 한다
const load = createRequire(import.meta.url)
let loaded: { yaml: typeof Yaml; schema: ReturnType<typeof buildSchema>; ko: Z.core.$ZodConfig["localeError"] } | undefined

function deps() {
  if (!loaded) {
    const z = load("zod") as typeof Z
    loaded = { yaml: load("yaml") as typeof Yaml, schema: buildSchema(z), ko: z.locales.ko().localeError }
  }
  return loaded
}

const yaml = () => deps().yaml

// git check-ref-format --branch 이 받는 이름인지. 프로세스를 띄우지 않으려고 규칙을 옮겼다(git-check-ref-format(1)).
// 마디가 비거나(앞뒤 /, //) . 으로 시작하거나 .lock 으로 끝나면 안 되고, 이름은 - 로 시작하거나 . 으로 끝나면 안 된다
export function validBranch(name: string): boolean {
  if (name === "@" || name === "HEAD" || name.startsWith("-") || name.endsWith(".")) return false
  if (/[\x00-\x20\x7f~^:?*[\\]|\.\.|@\{/.test(name)) return false
  return name.split("/").every((part) => part !== "" && !part.startsWith(".") && !part.endsWith(".lock"))
}

function buildSchema(z: typeof Z) {
  const text = z.string().trim().min(1)
  return z.strictObject({
    version: z.literal(1),
    kind: z.enum(KINDS),
    branch: z.string().refine(validBranch, { error: "git 이 받지 않는 브랜치 이름이다" }).optional(),
    common: text,
    paths: z.array(text).min(1).optional(),
    pr: z.int().positive().optional(),
    // version 1.0, pr 0x10 처럼 정수로 바뀌는 다른 표기는 아래 plainInts 가 막는다
    target: text.optional(),
    worker: z.strictObject({
      agent: text,
      model: text,
      effort: text,
      row: z.string().regex(/^[a-z][a-z0-9-]*$/, { error: "행 id 는 영문 소문자, 숫자, - 로 쓴다" }),
      reason: text,
      outside: text.optional(),
    }),
    board: z.strictObject({
      id: text.refine((id) => id !== "." && id !== ".." && !/[/\\`\x00-\x1f\x7f]/.test(id), { error: "보드 항목 id 는 폴더 이름 한 마디다" }).optional(),
      new: z.literal(true).optional(),
      none: text.optional(),
      step: z.int().positive().optional(),
      pr_row: z.int().positive().optional(),
    }),
    loop: z.strictObject({
      spec: text.optional(),
      new: z.literal(true).optional(),
      none: text.optional(),
      stages: text.optional(),
      plan_handoff: z.literal(true).optional(),
    }),
    permissions: z.array(z.enum(PERMISSIONS)),
    // GitHub 이슈에 그대로 공개하는 글. 무엇이 달라지는지 한두 문장과 끝나는 조건이다. 이슈 본문은 지시서에서 이 칸만 쓴다(core/issue-text.ts 의 publicText)
    public: z.strictObject({ summary: text, done: z.array(text).min(1) }).optional(),
    pr_base: text.optional(),
    follow_up: z.literal(true).optional(),
    // 클라우드 세션에서 시작하는 작업(lib/cloud/gate.ts).
    //   true  먼저 시작해 보고, 시작할 수 없으면 맥에서 띄운다. 저장소의 cloud.enabled 가 꺼져 있으면 무시한다
    //   only  맥에서는 띄우지 않는다. 기다려도 시작할 수 없으면 띄우기를 거절한다
    //   false 맥에서만 되는 일이다. 출근 모드(lib/cloud/work-place.ts)에서도 클라우드로 보내지 않는다
    // 적지 않으면 맥에서 띄우고, 출근 모드가 켜져 있는 동안에는 클라우드에서 먼저 시작한다
    cloud: z.literal([true, false, "only"]).optional(),
    merge: z
      .strictObject({
        by: z.enum(["coordinator", "human"]).optional(),
        hold: z.unknown().optional(),
        draft: text.optional(),
        ready_when: text.optional(),
        // 독립 검증이 필요한 이유. 있으면 띄울 때 검증을 등록하고 통과할 때까지 머지하지 않는다
        verification: text.optional(),
        // 독립 검증이 필요 없는 이유. 스스로 고를 수 없는 클라우드 세션 대신 맡기는 쪽이 미리 적는다. 루프가 그 작업의 PR 에 선택으로 기록한다(loop/steps/verification.ts)
        no_verification: text.optional(),
      })
      .optional(),
    // 모델 비교 실험의 이름과 후보. 줄 형식 `experiment:` 줄(lib/spec/spec.ts 의 experimentOf)과 같은 값이다.
    // 새로 띄우는 지시서는 줄 형식처럼 거절하고(lib/spec/selection.ts), 옮긴 옛 실험 지시서를 이어 띄울 때 실험 이름을 기록에 남긴다
    experiment: z
      .strictObject({
        name: z.string().regex(/^[a-zA-Z0-9][\w-]*$/, { error: "실험 이름은 영문, 숫자, _, - 로 쓰고 영문이나 숫자로 시작한다" }),
        candidates: z.array(z.strictObject({ agent: text, model: text, effort: text })).min(2, { error: "후보는 둘 이상이어야 한다" }),
      })
      .optional(),
    reserve: z
      .strictObject({
        requests: z.array(z.strictObject({ kind: z.enum(["sql", "java", "adr"]), module: text, name: text })).min(1),
        results: z.array(z.strictObject({ kind: z.enum(["sql", "java", "adr"]), module: text, name: text, label: text, path: text })).optional(),
      })
      .optional(),
  })
}

export type SpecFrontmatter = Z.infer<ReturnType<typeof buildSchema>>
export type Diagnostic = { line: number; message: string }
export type FrontmatterRead =
  | { format: "legacy"; text: string }
  | { format: "frontmatter"; meta: SpecFrontmatter; title: string | null; body: string; bodyLine: number; line: (path: PropertyKey[]) => number }
  | { format: "invalid"; errors: Diagnostic[] }

type Problem = { path: (string | number)[]; message: string }

// 스키마가 한 값씩은 받지만 값끼리 맞아야 하는 규칙. 유형별 필수 값, 셋 중 하나만 고르는 칸, 짝 규칙이다
function kindProblems(meta: SpecFrontmatter): Problem[] {
  const found: Problem[] = []
  const need = (key: keyof SpecFrontmatter, why: string) => {
    if (meta[key] === undefined) found.push({ path: [], message: `${why} \`${key}\` 가 필요하다` })
  }
  if (meta.kind === "work" || meta.kind === "pr") need("branch", `${meta.kind} 지시서에는`)
  // 파일을 고쳐 내보내지 않는 work(숨긴 리뷰처럼 읽기만 하는 일)는 담당 경로가 없다.
  // push 없이 커밋만 하는 work 는 paths 를 적지 않으면 담당 겹침 검사에서 빠진다. 줄 형식에서 `담당:` 줄이 없을 때와 같다
  if (meta.kind === "pr" || (meta.kind === "work" && (allows(meta, "push") || allows(meta, "pr-create")))) {
    need("paths", meta.kind === "pr" ? "pr 지시서에는" : "push 나 PR 생성을 허락한 work 지시서에는")
  }
  if (meta.kind === "pr" || meta.kind === "review") need("pr", `${meta.kind} 지시서에는`)
  if (meta.kind === "verify" && meta.pr === undefined && meta.target === undefined) {
    found.push({ path: [], message: "verify 지시서에는 `pr` 이나 `target` 이 필요하다" })
  }
  const one = (key: "board" | "loop", names: string[]) => {
    const set = names.filter((name) => (meta[key] as Record<string, unknown>)[name] !== undefined)
    if (set.length === 0 && key === "board" && meta.pr !== undefined && meta.kind !== "work") return
    if (set.length !== 1) found.push({ path: [key], message: `\`${key}\` 에는 ${names.join(", ")} 가운데 하나만 적는다` })
  }
  one("board", ["id", "new", "none"])
  one("loop", ["spec", "new", "none"])
  if (meta.board.step !== undefined && meta.board.id === undefined) {
    found.push({ path: ["board", "step"], message: "자동 진행 단계(`board.step`)에는 기존 보드 항목 `board.id` 가 필요하다" })
  }
  if (meta.board.pr_row !== undefined && meta.board.id === undefined) {
    found.push({ path: ["board", "pr_row"], message: "PR 줄 번호(`board.pr_row`)에는 기존 보드 항목 `board.id` 가 필요하다" })
  }
  if (meta.loop.plan_handoff && (!meta.loop.spec || meta.board.none || (!meta.board.id && !meta.board.new))) {
    found.push({ path: ["loop", "plan_handoff"], message: "다음 작업에 넘길 계획에는 기능 스펙과 보드 항목이 필요하다" })
  }
  if (meta.loop.stages !== undefined) {
    const parsed = parseFeatureStagesWithError(meta.loop.stages)
    if ("invalidToken" in parsed) found.push({ path: ["loop", "stages"], message: `기능 단계에 받지 않는 낱말이 있다: ${parsed.invalidToken}` })
  }
  meta.permissions.forEach((name, index) => {
    if (meta.permissions.indexOf(name) !== index) found.push({ path: ["permissions", index], message: `허락 \`${name}\` 이 겹친다` })
  })
  if (meta.pr_base !== undefined && !meta.permissions.includes("pr-create")) {
    found.push({ path: ["pr_base"], message: "`pr_base` 는 `permissions` 에 `pr-create` 가 있을 때만 적는다" })
  }
  if (meta.merge?.ready_when !== undefined && meta.merge.draft === undefined) {
    found.push({ path: ["merge", "ready_when"], message: "`merge.ready_when` 은 `merge.draft` 가 있을 때만 적는다" })
  }
  if (meta.merge?.verification !== undefined && meta.kind !== "work" && meta.kind !== "pr") {
    found.push({ path: ["merge", "verification"], message: "독립 검증이 필요한 이유(`merge.verification`)는 work 와 pr 지시서에만 적는다" })
  }
  if (meta.merge?.no_verification !== undefined) {
    const path = ["merge", "no_verification"]
    if (meta.merge.verification !== undefined) {
      found.push({ path, message: "독립 검증이 필요한 이유(`merge.verification`)와 필요 없는 이유(`merge.no_verification`)를 함께 적지 않는다. 하나만 남긴다" })
    }
    if (meta.cloud !== "only") {
      found.push({ path, message: "독립 검증이 필요 없는 이유(`merge.no_verification`)는 `cloud: only` 인 지시서에만 적는다. 맥의 worker 는 준비됨 보고에서 스스로 고른다" })
    }
  }
  if (meta.permissions.includes("pr-ready") && meta.merge?.ready_when === undefined) {
    found.push({ path: ["permissions", meta.permissions.indexOf("pr-ready")], message: "`pr-ready` 는 `merge.ready_when` 이 있을 때만 적는다" })
  }
  const candidate = ({ agent, model, effort }: { agent: string; model: string; effort: string }) => JSON.stringify({ agent, model, effort })
  meta.experiment?.candidates.forEach((c, index, all) => {
    if (all.findIndex((other) => candidate(other) === candidate(c)) !== index) {
      found.push({ path: ["experiment", "candidates", index], message: `experiment 후보가 겹친다: ${c.agent} ${c.model} ${c.effort}` })
    }
  })
  const key = (r: { kind: string; module: string; name: string }) => `${r.kind} ${r.module} ${r.name}`
  const asked = new Set((meta.reserve?.requests ?? []).map(key))
  meta.reserve?.results?.forEach((result, index) => {
    if (!asked.has(key(result))) found.push({ path: ["reserve", "results", index], message: `예약 결과 \`${key(result)}\` 에 맞는 요청이 없다` })
  })
  return found
}

// ---- 줄 번호 ------------------------------------------------------------------------------------------------

// YAML 안의 위치를 원본 파일의 줄로 바꾼다. 시작 구분자 줄 하나만큼 민다
function lineOf(counter: LineCounter, offset: number): number {
  return counter.linePos(offset).line + 1
}

// 경로가 가리키는 노드의 줄. 키가 없으면 가장 가까운 조상, 그것도 없으면 시작 구분자 줄(1)이다.
// 모르는 키는 값이 아니라 키 노드의 줄을 준다
function pathLine(doc: Document, counter: LineCounter, path: PropertyKey[], unknownKey?: string): number {
  const { isMap, isNode, isScalar } = yaml()
  let node: unknown = doc.contents
  let line = isNode(node) && node.range ? lineOf(counter, node.range[0]) : 1
  for (const step of [...path, ...(unknownKey === undefined ? [] : [unknownKey])]) {
    if (!isNode(node) || !("items" in node)) break
    const items = (node as { items: unknown[] }).items
    if (isMap(node)) {
      const pair = node.items.find((item) => isScalar(item.key) && item.key.value === step)
      if (!pair) break
      const keyNode = pair.key as YamlNode
      if (step === unknownKey && keyNode.range) return lineOf(counter, keyNode.range[0])
      node = pair.value
      if (keyNode.range) line = lineOf(counter, keyNode.range[0])
    } else {
      node = typeof step === "number" ? items[step] : undefined
    }
    if (isNode(node) && node.range) line = lineOf(counter, node.range[0])
  }
  return line
}

function zodProblems(doc: Document, counter: LineCounter, issues: Z.core.$ZodIssue[]): Diagnostic[] {
  return issues.flatMap((issue) => {
    const where = issue.path.map(String).join(".")
    if (issue.code === "unrecognized_keys") {
      return issue.keys.map((key) => ({
        line: pathLine(doc, counter, issue.path, key),
        message: `알 수 없는 키 \`${[...issue.path.map(String), key].join(".")}\``,
      }))
    }
    return [{ line: pathLine(doc, counter, issue.path), message: `${where ? `\`${where}\`: ` : ""}${issue.message}` }]
  })
}

// ---- 옛 실행 줄 -----------------------------------------------------------------------------------------------

const ITEM = String.raw`^\s*(?:[-*]\s+)?(?:\*\*)?`
const field = (name: string) => new RegExp(`${ITEM}${name}(?:\\*\\*)?\\s*:`)
const ANYWHERE: [string, RegExp][] = [
  ["브랜치", field("브랜치")],
  ["허락", field("허락")],
  ["worker 선택", field("worker 선택")],
  ["담당", new RegExp(`${ITEM}담당(?:\\*\\*)?\\s*:.*\``)],
  ["번호 예약", field("번호 예약")],
  ["experiment", /^\s*(?:[-*]\s+)?(?:\*\*)?experiment(?:\*\*)?\s*:/],
  ["리뷰 PR", field("리뷰 PR")],
  ["검증 대상", field("검증 대상")],
  ["보드 항목 id", /^\s*(?:[-*]\s*)?보드 항목 id\s*:/],
]
// 폐기 경고와 줄 형식 지시서 전환에서만 옛 보류 줄을 찾는다.
const LEGACY_MERGE_HOLD = /^\s*(?:[-*]\s+)?(?:\*\*)?머지 보류(?:\*\*)?:(?:\*\*)?\s*(.*)$/

export function legacyMergeHoldLines(body: string, bodyLine: number): { line: number; reason: string }[] {
  return outsideFences(body.split(/\r?\n/)).flatMap((line, index) => {
    const found = LEGACY_MERGE_HOLD.exec(line)
    return found ? [{ line: bodyLine + index, reason: found[1].trim() || "이유 없음" }] : []
  })
}

const HEAD_ONLY: [string, RegExp][] = [
  ["보드 항목", /^\s*(?:[-*]\s*)?보드 항목(?: 없음)?\s*:/],
  ["worker 역할", /^\s*(?:[-*]\s*)?worker 역할\s*:/],
  ["자동 진행 단계", /^\s*(?:[-*]\s*)?자동 진행 단계\s*:/],
  ["중간 과정", /^\s*(?:[-*]\s*)?중간 과정\s*:/],
  ["기능 단계", /^\s*(?:[-*]\s+)?기능 단계\s*:/],
]

// lib/spec/spec.ts 의 HUMAN_MERGE 와 `머지하지 않는다` 판독과 같은 꼴이다. 줄 전체가 지시일 때만 잡는다
const LIST_PREFIX = /^\s*(?:(?:[-*]|\d+[.)])\s+)?/
const MERGE_SENTENCE = /^(?:머지는\s+(?:사람이|사용자가|담당자가)\s+(?:직접\s+)?한다|(?:사람이|사용자가|담당자가)\s+(?:직접\s+)?머지한다|머지하지 않는다)(?:[.!]|$|\s(?!\s*(?:는|라는|라고|고)\s))/

// 옛 실행 줄의 원본 줄 번호와 안내. 새 형식 검사와 옛 지시서 전환(spec/spec-migrate.ts)이 같은 인식 범위를 쓴다
export function legacyLines(body: string, bodyLine: number): Diagnostic[] {
  const visible = outsideFences(body.split(/\r?\n/)).map((line) => (/^\s*>/.test(line) ? "" : line))
  const found: Diagnostic[] = []
  let head = true
  visible.forEach((line, index) => {
    if (/^##\s/.test(line)) head = false
    const rules = head ? [...ANYWHERE, ...HEAD_ONLY] : ANYWHERE
    const hit = rules.find(([, pattern]) => pattern.test(line))
    if (hit) found.push({ line: bodyLine + index, message: `새 형식 지시서에 옛 실행 줄 \`${hit[0]}:\` 이 있다. 값은 프론트매터에 적는다` })
    else if (MERGE_SENTENCE.test(line.replace(LIST_PREFIX, ""))) {
      found.push({ line: bodyLine + index, message: "새 형식 지시서에 옛 머지 담당 문장이 있다. 값은 프론트매터의 `merge.by` 에 적는다" })
    }
  })
  const first = taskFirstLine(visible.join("\n"))
  if (first && /^(?:루프를 쓴다\s*\(|루프 없이\s*:)/.test(first.text)) {
    found.push({ line: bodyLine + first.line - 1, message: "새 형식 지시서에 옛 루프 선택 줄이 있다. 값은 프론트매터의 `loop` 에 적는다" })
  }
  return found.sort((a, b) => a.line - b.line)
}

export const MANAGED_PATH = new RegExp(
  `^(?:pr[-_]?(?:body|description)[\\w.-]*\\.md|body\\.md)$|(?:^|\\/)${workFolderNamePattern()}\\/data\\/|\\bpaths root\\s*\\)\\/data\\/|\\bdocs\\/features\\/[^\\s]+\\/tasks\\/|\\$(?:\\{TMPDIR\\}|TMPDIR\\b)|^scratchpad(?:\\/|$)|^\\$\\(\\s*orch paths tmp\\s*\\)`,
  "i",
)
const PATH_VALUE = /^(?:(?:[~./]|[^\s]+\/)\S*|[$](?:\{?TMPDIR|\(\s*orch paths (?:tmp|root)\s*\))|scratchpad$)|^[^\s]+\.[a-z0-9]{1,6}$/i
const QUOTED = /(`+).*?\1|"[^"]*"|'[^']*'|“[^”]*”|‘[^’]*’|「[^」]*」|『[^』]*』/g
const DESTINATION = /(?:^|[\s(])(\S+?)\s*(?:아래에|안에|으로|에|로)\s+([\p{L}]+)/gu
const WRITE_VERB = /^(?:쓰|쓴|써|두|넣|저장|작성|만들|만든|기록|남기|남긴|생성)/
const OUTPUT_SUBJECT = /(?:PR\s*본문|계획(?:서|\s*폴더)?|임시\s*파일|자료\s*폴더)\s*(?:파일\s*)?(?:은|는|을|를|에|경로\s*[:은는=])\s*$/i
const DIRECT_OUTPUT =
  /(?:PR\s*본문|계획(?:서|\s*폴더)?|임시\s*파일|자료\s*폴더)\s*(?:파일\s*)?(?:은|는|을|를)\s+(\S+)\s*(?:아래에|안에|으로|에|로)\s+((?:쓰|쓴|써|두|둔|넣|저장|작성|만들|만든|기록|남기|남긴|생성)[^\s]*)/i
const NAMED_PATH = /(?:PR\s*본문|계획(?:서|\s*폴더)?|임시\s*파일|자료\s*폴더)\s*(?:파일\s*)?경로\s*[:은는=]\s*(\S+)/i
const EXPLICIT_DESTINATION = /(?:PR\s*본문|계획(?:서|\s*폴더)?|임시\s*파일|자료\s*폴더)\s*(?:파일\s*)?(?:경로\s*[:은는=]|(?:은|는)\s+)(\S+)|(?:^|\s)(?:--out(?:put)?(?:-file)?|>>)\s+(\S+)/gi

// 쓰는 동사가 부정(`쓰지 않는다`, `두지 말라`)이면 출력 지정이 아니다. 출력 판정 경로가 모두 이 함수로 부정을 본다
function negated(verb: string, after: string): boolean {
  return verb.endsWith("지") && /^\s*(?:않|말)/.test(after)
}

// 첫 묶음이 경로인 일치에서 경로 바로 뒤의 글
function afterPath(line: string, match: RegExpExecArray): string {
  return line.slice(match.index + match[0].indexOf(match[1]) + match[1].length)
}

// 경로 바로 뒤의 조사와 동사를 읽어 부정인지 본다. EXPLICIT_DESTINATION 은 동사를 잡지 않아 여기서 찾는다
function negatedAfterPath(after: string): boolean {
  const verb = /^\s*(?:아래에|안에|으로|에|로)?\s*([\p{L}]+)/u.exec(after)
  return verb !== null && negated(verb[1], after.slice(verb[0].length))
}

// `A 에 쓰지 않고 B 에 쓴다` 의 앞 절. 지우고 판정해야 뒤 절이 앞 주어(`PR 본문은`)에 붙어 출력 지정으로 잡힌다
const NEGATED_CLAUSE = /\S+\s*(?:아래에|안에|으로|에|로)\s+[\p{L}]+지\s+(?:않고|말고)[\s,]*/gu

const WRITES = "쓰|쓴|써|두|둔|넣|저장|작성|만들|만든|기록|남기|남긴|생성|채우|채운|채워|적는|적고|적어"
// 경로 바로 뒤가 이미 있는 것을 읽거나 가리키는 꼴. `…를 읽는다`, `…의 순서를 따른다`, `…에 있다`, `…에 기록된 값`, `…에 남긴 결과를 읽는다`, `…에 두 표가 있다`.
// 출력 지정은 이 뒤에 쓰는 동사가 온다. 만든 것을 꾸미는 말(`남긴`, `작성한`)은 뒤가 그것을 읽거나 있다고 할 때만 읽기로 본다
// 읽는다는 말 뒤에 쓰는 동사가 다시 오면(`…를 열어 쓴다`) 출력 지정이다
const READ_FORM = new RegExp(
  "^\\s*(?:" +
    [
      String.raw`(?:에서|을|를)?\s*(?:먼저\s+)?(?:읽|참고|열|따르|따른|따라|본다)`,
      String.raw`의\s(?:(?!\s(?:${WRITES}))[^.])*(?:읽|참고|따르|따른)`,
      String.raw`에\s+(?:이미\s+)?(?:[\p{L}]*(?!고)[\p{L}]\s+)?있(?:다|는|던)`,
      String.raw`에\s+(?:적힌|쓰인|(?:저장|작성|기록|생성|커밋)된)\s`,
      String.raw`에\s+(?:두|쓴|둔|만든|남긴|(?:저장|작성|기록|생성)한)\s+\S+(?:[을를]\s*(?:읽|참고|열)|[이가]\s*있(?:다|는|던))`,
    ].join("|") +
    ")",
  "u",
)

function readsExisting(after: string): boolean {
  const found = READ_FORM.exec(after)
  return found !== null && !new RegExp(`\\s(?:${WRITES})`, "u").test(after.slice(found[0].length))
}

function specifiesOutput(line: string): boolean {
  const paths: string[] = []
  const visible = line
    .replace(QUOTED, (quoted, fence?: string) => {
      const edge = fence?.length ?? 1
      const value = quoted.slice(edge, -edge).trim()
      if (!PATH_VALUE.test(value)) return " "
      paths.push(value)
      return `@${paths.length - 1}@`
    })
    .replace(NEGATED_CLAUSE, "")
  const isPath = (token: string) => /^@\d+@$/.test(token) || PATH_VALUE.test(token.replace(/[.,;]+$/, ""))
  // `한국어로 작성한다`, `파일에 쓰는`, `보드에 기록한다` 처럼 경로가 아닌 말은 출력 위치가 아니다. 영문 이름에 쓰라는 말과 `아래에`, `안에` 는 위치다
  const place = (match: RegExpExecArray) =>
    isPath(match[1].replace(/^[*_([]+|[*_)\]]+$/g, "")) || /(?:아래에|안에)\s+\S+$/.test(match[0]) || (/에\s+\S+$/.test(match[0]) && !/^\p{Script=Hangul}+$/u.test(match[1]))
  const managed = (token: string, prefix = "") => {
    const ref = /^@(\d+)@$/.exec(token)
    const path = ref ? paths[Number(ref[1])] : token.replace(/[.,;]+$/, "")
    if (!isPath(token)) return false
    return MANAGED_PATH.test(path) || [...path.matchAll(TEMP_PATH)].length > 0 || OUTPUT_SUBJECT.test(prefix)
  }
  const direct = DIRECT_OUTPUT.exec(visible)
  const directAfter = direct ? visible.slice(direct.index + direct[0].length) : ""
  if (direct && place(direct) && !negated(direct[2], directAfter) && !/^\s+(?:것을\s*)?(?:읽|참고|열)/.test(directAfter) && !readsExisting(afterPath(visible, direct))) return true
  const named = NAMED_PATH.exec(visible)
  const namedAfter = named ? visible.slice(named.index + named[0].length) : ""
  if (named && managed(named[1]) && !negatedAfterPath(namedAfter) && !readsExisting(namedAfter)) return true
  for (const match of visible.matchAll(DESTINATION)) {
    const verb = match[2]
    const after = visible.slice(match.index + match[0].length)
    const before = visible.slice(0, match.index)
    if (WRITE_VERB.test(verb) && !negated(verb, after) && !/^\s+(?:것을\s*)?(?:읽|참고|열)/.test(after) && !readsExisting(afterPath(visible, match)) && managed(match[1], before)) return true
  }
  return [...visible.matchAll(EXPLICIT_DESTINATION)].some((match) => {
    const after = visible.slice(match.index + match[0].length)
    if (/^\s*(?:에서\s*|에\s+둔\s+것을\s*)?(?:읽|참고|열)/.test(after) || negatedAfterPath(after) || readsExisting(after)) return false
    return managed(match[1] ?? match[2])
  })
}

// 출력할 자리를 지시한 줄만 검사한다. 예시와 기존 산출물을 읽는 줄은 그대로 통과한다.
export function specOutputPaths(spec: Exclude<FrontmatterRead, { format: "invalid" }>): Diagnostic[] {
  const body = spec.format === "frontmatter" ? spec.body : spec.text
  const start = spec.format === "frontmatter" ? spec.bodyLine : 1
  return outsideFences(body.split(/\r?\n/)).flatMap((line, index) => {
    if (/^\s*(?:>|<!--)/.test(line) || !specifiesOutput(line)) return []
    return [{ line: start + index, message: "출력 위치는 orch 가 시작 메시지에 안내한다. 지시서에는 만들 파일의 목적이나 이름만 적는다" }]
  })
}

// 정수 칸은 10진 표기만 받는다. 1.0 은 스키마가 정수로 보고, 0x10 은 16 으로 읽혀 원문과 달라진다
function plainInts(doc: Document, counter: LineCounter, source: string): Diagnostic[] {
  const { isScalar } = yaml()
  return [["version"], ["pr"], ["board", "step"], ["board", "pr_row"]].flatMap((path) => {
    const node = doc.getIn(path, true)
    if (!isScalar(node) || typeof node.value !== "number" || !node.range) return []
    const written = source.slice(node.range[0], node.range[1])
    if (/^[1-9]\d*$/.test(written)) return []
    return [{ line: lineOf(counter, node.range[0]), message: `\`${path.join(".")}\` 는 10진 정수로 적는다: ${written}` }]
  })
}

// ---- 판독 -----------------------------------------------------------------------------------------------------

const DELIMITER = /^---[ \t]*$/

function frontmatterParts(raw: string) {
  const source = raw.startsWith("﻿") ? raw.slice(1) : raw
  const bare = (line: string) => line.replace(/\r$/, "")
  if (!DELIMITER.test(bare(source.split("\n", 1)[0]))) return null

  const lines = source.split("\n")
  const close = lines.findIndex((line, index) => index > 0 && DELIMITER.test(bare(line)))
  return { lines, close, yamlText: lines.slice(1, close).map(bare).join("\n") }
}

export function readSpecFrontmatter(raw: string): FrontmatterRead {
  const parts = frontmatterParts(raw)
  if (!parts) return { format: "legacy", text: raw }
  const { lines, close, yamlText } = parts
  if (close < 0) return { format: "invalid", errors: [{ line: 1, message: "프론트매터를 닫는 `---` 줄이 없다" }] }

  const {
    yaml: { LineCounter, parseDocument, visit, isAlias, isMap },
    schema,
    ko,
  } = deps()
  const counter = new LineCounter()
  const doc = parseDocument(yamlText, { version: "1.2", schema: "core", uniqueKeys: true, stringKeys: true, merge: false, lineCounter: counter })
  const errors: Diagnostic[] = [...doc.errors, ...doc.warnings].map((error) => ({
    line: lineOf(counter, error.pos[0]),
    message: `YAML ${error.code}: ${error.message.split("\n")[0]}`,
  }))
  if (doc.directives?.yaml.explicit) errors.push({ line: 2, message: "프론트매터에서 `%YAML` 버전 지시문을 쓰지 않는다" })
  visit(doc, {
    Node(_, node) {
      const at = node.range ? lineOf(counter, node.range[0]) : 2
      if (isAlias(node)) errors.push({ line: at, message: `별칭 \`*${node.source}\` 을 쓰지 않는다` })
      else if (node.anchor) errors.push({ line: at, message: `앵커 \`&${node.anchor}\` 를 쓰지 않는다` })
      if (!isAlias(node) && node.tag) errors.push({ line: at, message: `태그 \`${node.tag}\` 를 쓰지 않는다` })
    },
  })
  if (!errors.length && !isMap(doc.contents)) errors.push({ line: 1, message: "프론트매터는 키와 값의 매핑이어야 한다" })
  if (errors.length) return { format: "invalid", errors: errors.sort((a, b) => a.line - b.line) }

  // 값, 유형별 규칙, 옛 줄 검사를 함께 돌려 한 번에 모든 오류를 낸다. 유형별 규칙은 값이 맞을 때만 돈다
  const bodyLine = close + 2
  const body = lines.slice(close + 1).join("\n")
  const value = doc.toJS({ maxAliasCount: 0 })
  const parsed = schema.safeParse(value, { error: ko })
  const problems = [
    ...plainInts(doc, counter, yamlText),
    ...(parsed.success ? kindProblems(parsed.data).map((p) => ({ line: pathLine(doc, counter, p.path), message: p.message })) : zodProblems(doc, counter, parsed.error.issues)),
    ...legacyLines(body, bodyLine),
  ]
  if (problems.length || !parsed.success) return { format: "invalid", errors: problems.sort((a, b) => a.line - b.line) }

  const titleAt = outsideFences(body.split(/\r?\n/)).find((line) => /^#\s+\S/.test(line))
  return { format: "frontmatter", meta: parsed.data, title: titleAt ? titleAt.replace(/^#\s+/, "").trim() : null, body, bodyLine, line: (path) => pathLine(doc, counter, path) }
}

// 지시서 파일의 프론트매터 값. 파일을 읽지 못하거나 프론트매터가 없거나 형식이 틀리면 null 이다
export function specMeta(file: string | null): SpecFrontmatter | null {
  if (file === null) return null
  let raw: string
  try {
    raw = readFileSync(file, "utf8")
  } catch {
    return null
  }
  const spec = readSpecFrontmatter(raw)
  return spec.format === "frontmatter" ? spec.meta : null
}

// 클라우드에서만 시작하는 지시서 파일의 값. 표시가 없거나 값을 읽지 못하면 null 이다
export function cloudOnlySpec(file: string | null): SpecFrontmatter | null {
  const meta = specMeta(file)
  return meta?.cloud === "only" ? meta : null
}

// 독립 검증이 필요한지 적지 않은 클라우드 지시서에 알릴 글. 알릴 것이 없으면 null 이다. 막을 이유가 아니라 `orch spec lint` 의 경고로 쓴다
export function verificationChoiceNotice({ cloud, merge }: Pick<SpecFrontmatter, "cloud" | "merge">): string | null {
  if (!cloud || merge?.verification !== undefined || merge?.no_verification !== undefined) return null
  const only = cloud === "only"
  return [
    "독립 검증이 필요한지 적지 않았다",
    `${only ? "이" : "클라우드에서 시작하면 이"} 작업의 PR 은 자동 머지되지 않는다`,
    `필요 없으면 ${only ? "" : "`cloud: only` 로 바꾸고 "}\`merge.no_verification\` 에 이유를 적는다`,
    "필요하면 `merge.verification` 에 이유를 적는다",
  ].join(". ")
}

export function specDiagnostics(result: Extract<FrontmatterRead, { format: "invalid" }>, file?: string): string[] {
  return result.errors.map(({ line, message }) => `${file ? `${file}:` : ""}${line}: 프론트매터: ${message}`)
}

export function writeSpecFrontmatter(meta: SpecFrontmatter, body: string): string {
  const text = `---\n${yaml().stringify(meta, { lineWidth: 0 })}---\n${body}`
  const checked = readSpecFrontmatter(text)
  if (checked.format === "invalid") throw new Error(specDiagnostics(checked).join("\n"))
  return text
}

// 절대 경로나 홈 경로가 이 저장소 안의 파일을 가리키면 저장소 상대 경로로 돌려준다. 없으면 null.
// 이 맥에 그 절대 경로가 있고 저장소 밖이면 다른 파일이라 건드리지 않는다.
// 없는 경로는 뒤쪽 폴더부터 이 저장소에서 찾고, 파일 이름만 같은 것은 다른 파일일 수 있어 두지 않는다.
function repoRelative(repoRoot: string, target: string): string | null {
  if (!(target.startsWith("~") || isAbsolute(target))) return null
  const expanded = target.startsWith("~/") ? join(homedir(), target.slice(2)) : target
  const inside = (file: string): string | null => {
    if (!existsSync(file) || !statSync(file).isFile()) return null
    const back = relative(repoRoot, file)
    if (!back || back.startsWith("..") || isAbsolute(back)) return null
    return back.split(sep).join("/")
  }
  if (isAbsolute(expanded)) {
    const found = inside(expanded)
    if (found) return found
    if (existsSync(expanded)) return null
  }
  const bare = (target.startsWith("~/") ? target.slice(2) : target).replace(/^\/+/, "")
  const segments = bare.split("/").filter(Boolean)
  for (let start = 0; start < segments.length - 1; start++) {
    const rel = segments.slice(start).join("/")
    const found = inside(join(repoRoot, rel))
    if (found) return found
  }
  return null
}

// 받은 지시서를 이 맥에서 띄울 수 있게 고친다.
// 보낸 쪽 `board.id` 나 `board.new` 는 받은 보드 항목과 달라 worker 가 다른 항목에 붙는다.
// `common` 이 절대 경로나 홈 경로면 이 맥에 그 파일이 없어, 이 맥의 공통 지시서 경로로 바꾼다.
// `loop.spec` 과 `paths` 의 절대 경로나 홈 경로는 이 저장소 안의 같은 파일이 있으면 상대 경로로 바꾼다.
// 상대 경로 `common`, `board.none`, 옛 형식은 그대로 둔다. 고친 결과가 스키마에 맞지 않으면 오류다.
export function retargetReceivedSpec(raw: string, itemId: string, commonFile: string, repoRoot: string): string {
  const previous = readSpecFrontmatter(raw)
  if (previous.format !== "frontmatter") return raw
  const board = previous.meta.board
  const retargetBoard = board.new === true || (board.id !== undefined && board.id !== itemId)
  const common = previous.meta.common
  const retargetCommon = (common.startsWith("~") || isAbsolute(common)) && common !== commonFile
  const loopSpec = previous.meta.loop.spec
  const loopRel = loopSpec ? repoRelative(repoRoot, loopSpec) : null
  const retargetLoop = loopRel !== null && loopRel !== loopSpec
  const listed = previous.meta.paths
  const pathRels = listed?.map((item) => repoRelative(repoRoot, item) ?? item)
  const retargetPaths = pathRels !== undefined && pathRels.some((item, index) => item !== listed?.[index])
  if (!retargetBoard && !retargetCommon && !retargetLoop && !retargetPaths) return raw
  const parts = frontmatterParts(raw)
  if (!parts || parts.close < 0) return raw
  const doc = yaml().parseDocument(parts.yamlText)
  if (retargetBoard) {
    doc.deleteIn(["board", "new"])
    doc.deleteIn(["board", "none"])
    doc.setIn(["board", "id"], itemId)
  }
  if (retargetCommon) doc.setIn(["common"], commonFile)
  if (retargetLoop) doc.setIn(["loop", "spec"], loopRel)
  if (retargetPaths) doc.setIn(["paths"], pathRels)
  const newline = parts.lines[0].endsWith("\r") ? "\r\n" : "\n"
  const header = doc.toString({ lineWidth: 0 }).replaceAll("\n", newline)
  const updated = `${raw.split("\n", 1)[0]}\n${header}${parts.lines.slice(parts.close).join("\n")}`
  const checked = readSpecFrontmatter(updated)
  if (checked.format === "invalid") throw new Error(specDiagnostics(checked).join("\n"))
  return updated
}

function rewriteFrontmatter(raw: string, edit: (doc: Document) => void): string {
  const previous = readSpecFrontmatter(raw)
  const parts = frontmatterParts(raw)
  if (previous.format !== "frontmatter" || !parts) throw new Error("유효한 프론트매터가 있는 지시서만 고칠 수 있다")
  const doc = yaml().parseDocument(parts.yamlText)
  edit(doc)
  const newline = parts.lines[0].endsWith("\r") ? "\r\n" : "\n"
  const header = doc.toString({ lineWidth: 0 }).replaceAll("\n", newline)
  const updated = `${raw.split("\n", 1)[0]}\n${header}${parts.lines.slice(parts.close).join("\n")}`
  const checked = readSpecFrontmatter(updated)
  if (checked.format === "invalid") throw new Error(specDiagnostics(checked).join("\n"))
  return updated
}

// 닫는 구분자와 본문은 원문 그대로 둔다. 갱신 결과를 같은 판독기로 확인한다.
export function updateSpecFrontmatter(raw: string, path: string[], value: unknown): string {
  return rewriteFrontmatter(raw, (doc) => {
    doc.setIn(path, value)
  })
}

// 칸 하나를 지운다. 고친 결과가 스키마에 맞지 않으면 오류다
export function deleteSpecFrontmatter(raw: string, path: string[]): string {
  return rewriteFrontmatter(raw, (doc) => {
    doc.deleteIn(path)
  })
}

// 검증한 값이 그 동작을 허락하는지. 빈 목록은 아무 외부 쓰기도 허락하지 않는다
export function allows(meta: SpecFrontmatter, action: Permission): boolean {
  return meta.permissions.includes(action)
}
