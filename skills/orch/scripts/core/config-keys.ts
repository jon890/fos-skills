// 설정 키 정의 표. 절의 키마다 값 꼴, null 처리, 기본값, 설명을 한 곳에 둔다(ADR-045, docs/features/orch/config-zone/design.md).
//
// 이 표가 원본이고 나머지는 여기서 만든다.
//   - 명령은 core/config-zone.ts 의 readKeys 로 자기가 읽는 키만 받는다. 생략한 키에는 이 표의 기본값이 채워진다
//   - 절의 아는 키 목록은 Object.keys(표) 다. 키 순서는 `orch config show --all` 의 행 순서다
//   - 검사표(core/config-schema.ts)는 fromKeys 로 이 표의 꼴을 먼저 돌리고 값 범위 같은 엄격한 zod 검사만 더한다
// 키를 더할 때는 이 표와 검사표의 fromKeys 두 번째 인자(엄격한 검사가 없으면 null 한 줄)만 고친다.
//
// 값 꼴은 그 키를 읽는 명령이 지금 거절하는 값만 거절한다. 던지지 않고 결과를 돌려준다. 던지는 일은 타입 구역이 한다.
// nullIsAbsent 가 true 면 null 을 생략과 같게 보고 기본값을 채운다. false 면 null 도 꼴이 판정한다(지금 거절한다).
// 설명과 기본값 설명은 show --all 출력이라 글자를 바꾸면 출력이 달라진다.
//
// core 경계: 아무것도 불러오지 않는 core 모듈(json.ts, regexp.ts, board-pr-stages.ts, step-ready.ts, 형식만 불러오는 model-table.ts)과 regexp.ts 만 부르는 overlap.ts, shell-args.ts 만 부르는 approval-command.ts 만 import 한다. config.ts 를 불러오면 순환이라 절 이름을 글자로 쓴다.
// zod 는 불러오지 않는다. 의존 설치가 실패한 머신에서도 설정을 읽는 명령이 돈다(스펙 REQ3).

import { DEFAULT_SKIP_OPTIONS, isOptionName, shapeWords } from "./approval-command.ts"
import { DEFAULT_STEP_LINES, parseSteps } from "./board-pr-stages.ts"
import type { MilestoneStep, StageKind } from "./board-pr-stages.ts"
import { isObject } from "./json.ts"
import { MODEL_ROWS } from "./model-table.ts"
import { parseSharedGroup } from "./overlap.ts"
import type { SharedGroup } from "./overlap.ts"
import { groupCount, pyRegExp } from "./regexp.ts"
import { WAIT_EVENT_NAME } from "./step-ready.ts"

export type DefaultInfo = { kind: "value"; value: unknown } | { kind: "none"; note: string } | { kind: "computed"; note: string }
export type FieldDoc = { text: string; default: DefaultInfo }
export type KeyDoc = { text: string; default: DefaultInfo; status?: "legacy"; fields?: Readonly<Record<string, FieldDoc>>; nullNote?: string }

// at 은 틀린 하위 키(stall_ticks.error 의 error)다
export type Failure = { ok: false; reason: string; at?: string }
export type FormResult<T> = { ok: true; value: T } | Failure
export type Form<T> = (raw: unknown) => FormResult<T>

export type KeyDef<T = unknown, R = T> = {
  form: Form<T>
  nullIsAbsent: boolean
  default: DefaultInfo
  text: string
  nullNote?: string
  status?: "legacy"
  fields?: Readonly<Record<string, FieldDoc>>
  // 공통 꼴과 다르게 읽는 명령의 꼴. 이름은 읽는 명령이다(readKeys 의 reader)
  readers?: Readonly<Record<string, Form<T>>>
  // 꼴을 통과한 값이나, 생략(또는 nullIsAbsent 인 null)이면 undefined 를 받아 명령이 받을 값을 만든다
  fill: (value: T | undefined) => R
}

export type SectionKeys = Readonly<Record<string, KeyDef<any, any>>>

type Options = { nullIsAbsent?: boolean; nullNote?: string; fields?: Record<string, FieldDoc> }

const ok = <T>(value: T): FormResult<T> => ({ ok: true, value })
const fail = (reason: string, at?: string): Failure => (at === undefined ? { ok: false, reason } : { ok: false, reason, at })

// 기본값을 부르는 쪽이 고쳐도 표의 값이 바뀌지 않게 한 겹 복사한다
function copy<T>(value: T): T {
  if (Array.isArray(value)) return [...value] as T
  if (isObject(value)) return { ...value } as T
  return value
}

function base(options: Options): Pick<KeyDef, "nullIsAbsent" | "nullNote" | "fields"> {
  return {
    nullIsAbsent: options.nullIsAbsent ?? false,
    ...(options.nullNote === undefined ? {} : { nullNote: options.nullNote }),
    ...(options.fields === undefined ? {} : { fields: options.fields }),
  }
}

// 생략하면 fallback 을 쓰는 키
export function valued<T>(form: Form<T>, fallback: T, text: string, options: Options = {}): KeyDef<T, T> {
  return { form, default: { kind: "value", value: copy(fallback) }, text, ...base(options), fill: (value) => (value === undefined ? copy(fallback) : value) }
}

// 생략하면 기본 동작 자체가 없는 키. note 가 생략했을 때의 동작이다
export function optional<T>(form: Form<T>, note: string, text: string, options: Options = {}): KeyDef<T, T | undefined> {
  return { form, default: { kind: "none", note }, text, ...base(options), fill: (value) => value }
}

// 생략하면 저장소 정보나 실행 환경으로 정해지는 키. note 가 정하는 규칙이다
export function computedBy<T>(form: Form<T>, note: string, text: string, options: Options = {}): KeyDef<T, T | undefined> {
  return { form, default: { kind: "computed", note }, text, ...base(options), fill: (value) => value }
}

// 읽지 않는 옛 키(스펙 DECISION8). 무엇이든 받고 값은 쓰지 않는다. 엄격한 검사는 검사표가 따로 둘 수 있다
export function legacy(text: string): KeyDef<unknown, undefined> {
  return { form: anything, nullIsAbsent: false, default: { kind: "none", note: "읽지 않는다" }, text, status: "legacy", fill: () => undefined }
}

// ---- 값 꼴 ----------------------------------------------------------------------------------------------------

const isNumber = (raw: unknown): raw is number => typeof raw === "number" && Number.isFinite(raw)
const isNonEmpty = (raw: unknown): raw is string => typeof raw === "string" && raw !== ""

export const anything: Form<unknown> = (raw) => ok(raw)

export const positiveNumber: Form<number> = (raw) => (isNumber(raw) && raw > 0 ? ok(raw) : fail("양수여야 한다"))

export const nonNegativeNumber: Form<number> = (raw) => (isNumber(raw) && raw >= 0 ? ok(raw) : fail("0 이상의 수여야 한다"))

export const nonNegativeInt: Form<number> = (raw) => (typeof raw === "number" && Number.isInteger(raw) && raw >= 0 ? ok(raw) : fail("0 이상의 정수여야 한다"))

export const bool: Form<boolean> = (raw) => (typeof raw === "boolean" ? ok(raw) : fail("true 나 false 여야 한다"))

// 빈 글자가 없는 문자열 목록. 빈 목록은 받는다
export const listOfNonEmptyStrings: Form<string[]> = (raw) => (Array.isArray(raw) && raw.every(isNonEmpty) ? ok([...raw]) : fail("빈 값이 없는 문자열 목록이어야 한다"))

// 위와 같고 공백만 있는 글자도 거절한다
export const listOfTrimmedStrings: Form<string[]> = (raw) =>
  Array.isArray(raw) && raw.every((item) => typeof item === "string" && item.trim() !== "") ? ok([...raw]) : fail("빈 값이 없는 문자열 목록이어야 한다")

export const positiveInt: Form<number> = (raw) => (typeof raw === "number" && Number.isInteger(raw) && raw > 0 ? ok(raw) : fail("양의 정수여야 한다"))

// 문자열. 이유 글은 읽는 쪽의 뜻을 담는다(bash 명령 같은 것)
export function text(reason: string): Form<string> {
  return (raw) => (typeof raw === "string" ? ok(raw) : fail(reason))
}

// 객체(배열과 null 제외). 하위 키는 읽는 쪽이 판정한다
export function objectOf(reason: string): Form<Record<string, unknown>> {
  return (raw) => (isObject(raw) ? ok({ ...raw }) : fail(reason))
}

// 앞뒤 공백을 지운 비지 않은 문자열
export const trimmedText: Form<string> = (raw) => (typeof raw === "string" && raw.trim() !== "" ? ok(raw.trim()) : fail("비지 않은 문자열이어야 한다"))

// 빈 글자가 없는 비지 않은 문자열 목록
export const nonEmptyStringList: Form<string[]> = (raw) => (Array.isArray(raw) && raw.length > 0 && raw.every(isNonEmpty) ? ok([...raw]) : fail("빈 값이 없는 비지 않은 문자열 목록이어야 한다"))

// 늘 통과한다. 목록이 아니면 빈 목록이고 문자열이 아닌 항목은 뺀다
export const stringItems: Form<string[]> = (raw) => ok(Array.isArray(raw) ? raw.filter((item): item is string => typeof item === "string") : [])

// 늘 통과한다. true 일 때만 켠다
export const trueOnly: Form<boolean> = (raw) => ok(raw === true)

// 틀린 값을 설정 오류로 막지 않고 생략과 같게 보는 너그러운 읽기. 꼴이 실패하면 undefined 를 돌려 fill 이 기본값을 채운다.
// 검사표에서는 늘 통과하므로 엄격한 판정은 zod 가 맡는다
export function orAbsent<T>(form: Form<T>): Form<T> {
  return (raw) => {
    const result = form(raw)
    return result.ok ? result : ({ ok: true, value: undefined } as unknown as FormResult<T>)
  }
}

// routing.review_sources 의 항목. 읽는 쪽은 lib/usage/routing-log.ts 의 reviewSources 다
export type ReviewProvider = "codex" | "claude" | "grok"
export type ReviewSourceConfig = { author: string; provider?: ReviewProvider; kind?: "table" | "badges"; pattern?: string; size_pattern?: string; clean_pattern?: string }

export const reviewSourceList: Form<ReviewSourceConfig[]> = (raw) => {
  if (!Array.isArray(raw)) return fail("목록이어야 한다")
  for (const item of raw) {
    if (
      !isObject(item) ||
      typeof item.author !== "string" ||
      !item.author ||
      !["table", "badges", undefined].includes(item.kind as string | undefined) ||
      !["codex", "claude", "grok", undefined].includes(item.provider as string | undefined) ||
      ["pattern", "size_pattern", "clean_pattern"].some((key) => item[key] !== undefined && typeof item[key] !== "string")
    ) {
      return fail("{author, kind, pattern, size_pattern, clean_pattern, provider} 항목의 목록이어야 한다")
    }
  }
  return ok(raw.map((item) => ({ ...item }) as ReviewSourceConfig))
}

// 모델 표의 행 id. 표 순서를 유지한다
export const ROUTING_ROW_IDS: readonly string[] = MODEL_ROWS.map(({ id }) => id)

const PIN_AGENTS = ["claude", "codex", "grok"] as const
const PIN_EFFORTS = ["기본", "low", "medium", "high", "xhigh", "max", "ultra"] as const

export type RoutingPin = { agent: string; model: string; effort: string }

const pinRows: Form<Record<string, RoutingPin>> = (raw) => {
  if (!isObject(raw)) return fail("작업 종류에서 고정 조합으로 가는 객체여야 한다")
  const rows = new Map<string, RoutingPin>()
  for (const [row, value] of Object.entries(raw)) {
    if (!ROUTING_ROW_IDS.includes(row)) return fail("모델 표에 없는 행 id다", row)
    if (!isObject(value) || Object.keys(value).some((key) => !["agent", "model", "effort"].includes(key))) {
      return fail("고정 값에 agent, model, effort를 넣어야 한다", row)
    }
    const agent = trimmedText(value.agent)
    const model = trimmedText(value.model)
    const effort = trimmedText(value.effort)
    if (!agent.ok || !model.ok || !effort.ok) return fail("agent, model, effort는 비지 않은 문자열이어야 한다", row)
    if (!(PIN_AGENTS as readonly string[]).includes(agent.value)) return fail("agent는 claude, codex, grok 중 하나여야 한다", row)
    if (!(PIN_EFFORTS as readonly string[]).includes(effort.value)) return fail("effort는 기본, low, medium, high, xhigh, max, ultra 중 하나여야 한다", row)
    rows.set(row, { agent: agent.value, model: model.value, effort: effort.value })
  }
  return ok(Object.fromEntries(rows))
}

// 비지 않은 문자열이나 그 목록을 glue 로 이어 파이썬 정규식으로 컴파일한다. 값은 컴파일한 정규식이다
export function regexpSourceList(glue: string): Form<RegExp> {
  return (raw) => {
    let source: string
    if (isNonEmpty(raw)) source = raw
    else if (Array.isArray(raw) && raw.length > 0 && raw.every(isNonEmpty)) source = raw.join(glue)
    else return fail("비지 않은 문자열이나 그 목록이어야 한다")
    try {
      return ok(pyRegExp(source))
    } catch (e) {
      return fail(`정규식으로 읽혀야 한다(${(e as Error).message})`)
    }
  }
}

// ---- 기본값 상수 ---------------------------------------------------------------------------------------------
// 지금 이름(core/loop.ts, core/movement.ts, lib/coordinator/notice-digest.ts, lib/worker/stall-retry.ts, loop/steps/context.ts)은 이 값을 다시 내보낸다

export const DEFAULT_TICK_SEC = 300
export const DEFAULT_DIGEST_SEC = 1800
// 요청 받음 스펙 DECISION10 의 30분
export const DEFAULT_REQUEST_ACK_SEC = 1800
export const DEFAULT_STALL_ERROR_RETRIES = 3
export const DEFAULT_IDLE_MIN = 30
export const DEFAULT_REFRESH_SLOTS = 0

// pipeline.stall_ticks 의 키. core/loop.schema.ts 의 StallState 와 같다
export type StallTickState = "error" | "idle"

// pipeline.stall_ticks 의 기본값(stalls.ts 머리 주석의 「멈춤 확인」). idle 은 백그라운드 에이전트를 기다리는 정상 화면과 구분되지 않아 끈다
export const DEFAULT_STALL_TICKS: Readonly<Record<StallTickState, number>> = Object.freeze({ error: 2, idle: 0 })

// {"error": 0 이상의 정수, "idle": 0 이상의 정수}. 빠진 하위 키는 기본값으로 채운다. 모르는 하위 키는 이름 순 첫 키를 알린다
export const stallTicksForm: Form<Record<StallTickState, number>> = (raw) => {
  if (!isObject(raw)) return fail('{"error": 틱 수, "idle": 틱 수} 객체여야 한다')
  const unknown = Object.keys(raw)
    .filter((key) => !Object.hasOwn(DEFAULT_STALL_TICKS, key))
    .sort()
  if (unknown.length > 0) return fail("모르는 키다", unknown[0])
  const ticks = { ...DEFAULT_STALL_TICKS }
  for (const key of Object.keys(DEFAULT_STALL_TICKS) as StallTickState[]) {
    const n = raw[key]
    if (n === undefined) continue
    if (typeof n !== "number" || !Number.isInteger(n) || n < 0) return fail("0 이상의 정수여야 한다", key)
    ticks[key] = n
  }
  return ok(ticks)
}

// ---- pipeline 절 -------------------------------------------------------------------------------------------
// 키의 긴 설명은 config-details.ts 에 있다. 읽는 곳과 null 기준은 design.md 「pipeline 절을 읽는 곳의 지금 기준」 이 소유한다.

const UNREAD = "읽는 코드가 없다. 지워도 동작이 같다"
const ABSENT = { nullIsAbsent: true }

export const PIPELINE = {
  enabled: legacy(UNREAD),
  tick_sec: valued(positiveNumber, DEFAULT_TICK_SEC, "상주 루프의 틱 간격(초)", ABSENT),
  slow_sec: optional(positiveNumber, "느린 단계도 틱마다 함께 돈다", "느린 단계(보드 동기화, 정리)를 따로 도는 주기(초)", ABSENT),
  digest_sec: valued(positiveNumber, DEFAULT_DIGEST_SEC, "안내성 루프 알림을 DIGEST 하나로 모아 보내는 주기(초)", ABSENT),
  request_ack_sec: valued(positiveNumber, DEFAULT_REQUEST_ACK_SEC, "받은 요청에 답이 없을 때 보낸 쪽에 알리기까지의 시간(초)", ABSENT),
  // 읽는 lib/coordinator/main-coordinator.ts 의 coveredRepos 는 설정 오류를 내지 않고 틀린 항목만 빼므로 readKeys 로 읽지 않는다(표 밖 읽기).
  // 그래서 꼴은 무엇이든 받고, 비지 않은 문자열 목록인지는 검사표만 본다
  main_repos: valued(anything, [] as unknown, "이 저장소의 메인이 함께 맡는 다른 저장소 경로 목록. 그 저장소에 메인이 없으면 이 메인이 요청을 받는다", ABSENT),
  ready_slots: legacy("폐기된 draft CI 슬롯 키다. 지운다"),
  docs_merge: legacy(UNREAD),
  after_queue_interval_sec: legacy(UNREAD),
  ci_missing_after_sec: legacy(UNREAD),
  update_behind_drafts: legacy(UNREAD),
  authors: computedBy(listOfNonEmptyStrings, "gh 의 현재 사용자", '"내 PR" 로 볼 작성자 목록'),
  watch_authors: optional(listOfTrimmedStrings, "외부 PR 을 감시하지 않는다", '상주 루프가 새 커밋과 작성자 답글을 알릴 외부 PR 작성자 목록. "*" 는 내 PR 이 아닌 모든 사람이다'),
  stall_ticks: valued(stallTicksForm, { ...DEFAULT_STALL_TICKS }, "같은 멈춤 화면을 몇 틱 보면 worker-stalled 를 낼지. 0 이면 그 상태를 보지 않는다", {
    fields: {
      error: { text: "모델 오류로 멈춘 화면", default: { kind: "value", value: DEFAULT_STALL_TICKS.error } },
      idle: { text: "입력을 기다리는 화면", default: { kind: "value", value: DEFAULT_STALL_TICKS.idle } },
    },
  }),
  stall_error_retries: valued(nonNegativeInt, DEFAULT_STALL_ERROR_RETRIES, 'worker-stalled 핸들러가 없을 때 오류로 멈춘 worker 에게 "계속 진행해" 를 보내는 최대 횟수', ABSENT),
  idle_min: valued(nonNegativeNumber, DEFAULT_IDLE_MIN, "워크트리와 화면이 이 분 넘게 그대로면 멈춘 worker 로 본다. 0 이면 보지 않는다", ABSENT),
  idle_exited: valued(bool, true, "프로세스가 끝난 열린 dispatch 를 멈춘 worker 로 볼지", ABSENT),
  refresh_slots: valued(nonNegativeInt, DEFAULT_REFRESH_SLOTS, "머지 차례 전에 뒤처진 PR 에 base 를 미리 합치는 최신화의 동시 상한. 0 이면 끈다", ABSENT),
  max_open_prs: valued(nonNegativeInt, 0, "열린 내 PR 이 이 수 이상이면 새 작업의 띄우기를 대기열에 남긴다. 0 이면 보지 않는다", ABSENT),
  fragment_prs: valued(bool, false, "true 면 공통 지침 조각의 사본이 낡았을 때 상주 루프가 갱신 PR 을 연다", ABSENT),
  refresh_worker_paths: optional(regexpSourceList("|"), "모두 update-branch 로 합친다", "최신화 때 이 정규식에 맞는 파일은 update-branch 대신 worker 에게 합치기를 보낸다"),
} as const satisfies SectionKeys

// ---- 읽는 곳이 하나인 작은 절 --------------------------------------------------------------------------------
// 키마다 읽는 곳과 지금 거절하는 값을 꼴에 옮겼다. 「표 밖 읽기」 는 설정 오류를 내지 않는 읽기라 readKeys 로 읽지 않는다.
// 그 키의 꼴은 무엇이든 받고, 엄격한 판정은 검사표의 zod 만 한다(design.md 「명령마다 다른 너그러운 읽기」)

export const DEFAULT_KNOWLEDGE_SEARCH_TIMEOUT_SEC = 20
export const DEFAULT_KNOWLEDGE_STALE_DAYS = 365

// 읽는 곳: loop/lifecycle.ts 의 checkPluginUpdates
export const PLUGIN = {
  auto_update: valued(bool, true, "상주 루프가 fos-skills 새 버전을 확인하고 이 머신의 설치본을 갱신할지"),
} as const satisfies SectionKeys

// 읽는 곳: prepare 는 worker/launch-worker.ts 의 prepareReview.
// independent 는 코드가 읽지 않는다. worker 가 `orch config get` 으로 읽고 templates/independent-review.md 대로 정한다. 머지 전 검사의 판정에는 쓰지 않는다
export const REVIEW = {
  prepare: optional(text("bash 명령 문자열이어야 한다"), "준비하지 않는다", "리뷰 worker 의 워크트리에서 한 번 돌릴 생성물 준비 명령"),
  independent: computedBy(
    bool,
    "queue.auto_review 에 review_checks 나 trusted_bots 가 없으면 켜짐, 있으면 꺼짐",
    "worker 가 준비됨을 보내기 전에 작업 맥락을 모르는 하위 에이전트로 독립 리뷰를 돌릴지",
  ),
} as const satisfies SectionKeys

// 표 밖 읽기: doctor/orch-doctor.ts 가 원본 값을 isFeedbackReviewer 로만 보고, 틀리면 맡기지 않은 것으로 센다
export const FEEDBACK = {
  reviewer: optional(anything, "판정자를 정하지 않는다", "스킬 개선 후보의 판정을 맡는 이름"),
} as const satisfies SectionKeys

// 공통 지시서의 값 이름과 틀의 칸(docs/features/orch/common-rules-from-skill/design.md 의 「저장소 값」). 기본값은 lib/spec/common-document.ts 가 채운다
export const COMMON_VALUES = {
  verify_command: "VERIFY_CMD",
  format_command: "FORMAT_CMD",
  read_first: "READ_FIRST",
  commit_format: "COMMIT_FORMAT",
  pr_format: "PR_FORMAT",
  design_dir: "DESIGN_DIR",
  remote_access: "REMOTE_ACCESS_RULE",
} as const
export type CommonValueName = keyof typeof COMMON_VALUES
export type CommonValues = Partial<Record<CommonValueName, string | false>>

// 한 줄 문자열이나 false("해당 없음")다. null 은 생략과 같다. 문자열 "false" 는 --json 을 빠뜨린 값이라 거절한다
const commonValues: Form<CommonValues> = (raw) => {
  if (!isObject(raw)) return fail("값 이름에서 한 줄 문자열이나 false 로 가는 객체여야 한다")
  const out: CommonValues = {}
  for (const [name, value] of Object.entries(raw)) {
    if (!Object.hasOwn(COMMON_VALUES, name)) return fail(`모르는 이름이다. ${Object.keys(COMMON_VALUES).join(", ")} 중 하나다`, name)
    if (value === null) continue
    if (value === "false") return fail("해당 없음은 문자열이 아니라 false 다. orch config set 에 --json 을 붙인다", name)
    if (value !== false && (typeof value !== "string" || value.trim() === "" || /[\r\n\u2028\u2029]/.test(value))) return fail("비지 않은 한 줄 문자열이나 false 여야 한다", name)
    out[name as CommonValueName] = value === false ? false : value.trim()
  }
  return ok(out)
}

// 읽는 곳: common 은 lib/spec/common-document.ts, commit_check 는 worker/launch-worker.ts, readonly_tools 는 lib/advance/step-checks.ts, require_frontmatter 는 spec/spec-lint.ts.
// readonly_tools 와 require_frontmatter 는 틀린 값을 설정 오류로 막지 않는다
export const WORKER = {
  common: valued(commonValues, {} as CommonValues, "공통 지시서에 채우는 이 저장소의 값. 값마다 한 줄 문자열이나 false(해당 없음)다", {
    nullIsAbsent: true,
    nullNote: "생략과 같다",
    fields: {
      verify_command: { text: "검증 명령", default: { kind: "none", note: "빠진 값으로 알린다" } },
      format_command: { text: "포맷 명령", default: { kind: "none", note: "빠진 값으로 알린다" } },
      read_first: { text: "먼저 읽을 문서", default: { kind: "computed", note: "저장소가 추적하는 안내 문서" } },
      commit_format: { text: "커밋 제목 형식", default: { kind: "computed", note: "저장소 git log 관례" } },
      pr_format: { text: "PR 제목과 본문 형식", default: { kind: "computed", note: "저장소의 PR 템플릿" } },
      design_dir: { text: "설계 문서 폴더", default: { kind: "computed", note: "docs/features/<기능>/" } },
      remote_access: { text: "서버 접속 규칙 한 문장", default: { kind: "computed", note: "서버에 접속하지 않고 코디네이터에게 맡긴다" } },
    },
  }),
  commit_check: valued(bool, true, "worker 워크트리에 커밋 검사 훅(한국어, 비공개 낱말)을 걸지"),
  readonly_tools: valued(stringItems, [] as string[], "worker 가 읽기 전용 호출만 직접 할 수 있는 도구 이름 목록"),
  // 교대를 없애며 읽지 않는 옛 키다. 값이 남아 있으면 launch-worker 의 decideSettings 가 지우라고 한 줄 알린다(worker-model-choice 스펙 DECISION10)
  prefer_provider: legacy("교대가 없어져 읽지 않는 옛 키다. 지운다"),
  require_frontmatter: valued(trueOnly, false, "true 면 처음 띄우는 지시서에 YAML 프론트매터를 요구한다. 이미 띄운 기록이 있는 줄 형식 지시서는 경고만 낸다"),
} as const satisfies SectionKeys

// 읽는 곳: lib/coordinator/events.ts 의 timeoutSec. 표는 객체인지만 보고, 모르는 이벤트와 그 이벤트의 값은 읽는 쪽이 configError 로 판정한다.
// 표에서 모르는 이벤트를 막으면 검사표가 zod 의 unknown 문제 대신 value 문제를 내기 때문이다
export const HOOKS = {
  timeouts: computedBy(
    objectOf("이벤트 이름에서 초로 가는 객체여야 한다"),
    "이벤트마다 120초. before-merge, verify-merged, after-queue, after-deploy 는 1800초",
    "이벤트 이름에서 핸들러 시간 제한(초)으로 가는 객체",
  ),
} as const satisfies SectionKeys

// 읽는 곳: lib/records/knowledge.ts 의 configuredLayers, knowledgeSettings. 모두 틀린 값을 설정 오류로 막지 않는다.
// layers 는 틀리면 읽는 쪽이 경고 한 줄을 내므로 원본 값을 넘긴다
export const KNOWLEDGE = {
  repo: optional(orAbsent(trimmedText), "지식 후보는 모으기만 하고 넘기지 않는다", "맥락 문서 저장소의 경로나 이름. orch request send --to 와 같은 값이다"),
  layers: optional(anything, "층 값을 검사하지 않는다", "지식 후보에 적을 수 있는 층 이름 목록"),
  search: optional(
    orAbsent(nonEmptyStringList),
    "모든 후보가 겹침 확인 못 함이다",
    "겹침 검색 argv. 맨 뒤에 주제를 붙여 맥락 문서 저장소 주 checkout 에서 부른다. 출력 한 줄은 `<층>/<파일>\\t<마지막 확인 날짜 또는 ->` 다",
  ),
  search_timeout_sec: valued(orAbsent(positiveInt), DEFAULT_KNOWLEDGE_SEARCH_TIMEOUT_SEC, "겹침 검색 한 번의 시간 한도(초)"),
  stale_days: valued(orAbsent(positiveInt), DEFAULT_KNOWLEDGE_STALE_DAYS, "겹침 검색에 걸린 쪽의 마지막 확인이 이 날수보다 오래면 묶음 단계가 고침 후보를 만든다"),
  // 공개 지식 저장소(docs/features/knowledge/knowledge-public-repo/design.md). 받는 쪽 허용 목록과 검색 원격은 송신 목적지 repo 와 따로 읽는다
  public_sources: optional(
    orAbsent(nonEmptyStringList),
    "공개 층 요청을 받지 않는다",
    "공개 지식 요청을 받을 송신 저장소 목록. 주 checkout 절대경로나 저장소 폴더 이름이다. 받는 fos-skills 저장소에 둔다",
  ),
  public_remote: optional(orAbsent(trimmedText), "공개 지식을 검색하지 않는다", "공개 지식을 읽을 fos-skills 원격의 주소나 경로. 기본 브랜치 커밋을 고정해 docs/knowledge/public/ 만 읽는다"),
} as const satisfies SectionKeys

// 읽는 곳: lib/usage/routing-log.ts 의 reviewSources. 옛 키 셋은 참인 값만 String() 으로 읽고, review_sources 는 null 이면 빈 목록이다
export const ROUTING = {
  challengers: legacy("읽지 않는 옛 키다. 지운다"),
  pins: optional(pinRows, "행을 고정하지 않는다", "성과 배정과 기본 후보 자동 변경에서 제외할 행과 고정 조합"),
  review_author: optional(anything, "첫 리뷰와 크기 등급을 기록하지 않는다", "첫 자동 리뷰를 남기는 GitHub 계정"),
  review_pattern: computedBy(anything, "P1~P5 머리의 Markdown 표를 읽는 내장 정규식", "첫 자동 리뷰 본문에서 P1~P5 지적 수를 읽는 JS 정규식"),
  size_pattern: optional(anything, "등급을 읽지 않는다", "리뷰 본문에서 크기 등급을 읽는 JS 정규식"),
  review_sources: optional(reviewSourceList, "review_author 만 읽는다", "첫 리뷰를 읽을 출처 목록({author, kind, pattern, size_pattern, clean_pattern})", ABSENT),
  usage_boost: legacy("읽지 않는 옛 키다. 지운다"),
} as const satisfies SectionKeys

// 표 밖 읽기: lib/board/issues.ts 의 issuesConfig 는 설정 오류면 꺼짐으로 보고 절의 모르는 키를 보지 않는다(docs/features/orch/issue-tracking/design.md 의 "저장소 설정")
export const ISSUES = {
  enabled: valued(anything, false as unknown, "true 면 이 저장소의 새 보드 항목 중 scope 가 정한 항목에 GitHub 이슈를 만든다"),
  scope: valued(anything, "feature" as unknown, "이슈를 자동으로 만드는 범위. feature 는 기능 항목, all 은 모든 새 작업 항목"),
  link_from_task: valued(anything, false as unknown, "true 면 업무에 적힌 같은 저장소의 이슈를 연결하고 완료 시 닫는다"),
  project: optional(anything, "Project 에 넣지 않는다", "새 이슈를 넣을 GitHub Project. <owner>/<번호>"),
  auto_close: computedBy(
    anything,
    "머신 설정의 issues.auto_close, 그것도 없으면 false",
    "true 면 닫혔다가 다시 열린 이슈를 새 완료 근거로도 닫는다. false 면 후보로만 보인다. 연결 항목이 모두 끝난 이슈의 처음 닫기는 이 설정과 관계없다",
  ),
  close_by_conditions: valued(
    anything,
    false as unknown,
    "true 면 새로 고침이 회차마다 이슈의 끝나는 조건과 머지된 PR 을 읽어 닫을 이슈의 목록을 만든다. 사용자가 목록을 보고 허락하면 체크하고 닫는다",
  ),
} as const satisfies SectionKeys

// 읽는 곳: lib/cloud/gate.ts. 계정, 동시 수와 사용량 기준은 머신 설정이 둔다.
// 켤 수 있는 저장소인지는 orch config set 과 시작 직전에 확인한다(docs/features/orch/cloud-session-launch/design.md 의 「설정」)
export const CLOUD = {
  codex: optional(objectOf("enabled 를 담은 객체여야 한다"), "Codex 시작을 끈다", "맥 설정 cloud.codex 에 max(기본 3)와 repos(저장소별 환경과 계정)를 둔다", {
    fields: { enabled: { text: "cloud.enabled 와 함께 켜면 표시한 Codex 작은 고침과 구현 단계를 클라우드에서 먼저 시작한다", default: { kind: "value", value: false } } },
  }),
  enabled: valued(
    bool,
    false,
    "true 면 지시서에 cloud: true 를 적은 작업을 맥의 자리와 상관없이 해당 에이전트의 클라우드 세션에서 먼저 시작한다. 시작할 수 없으면 맥에서 띄운다. 출근한 동안(orch work on)에는 cloud 칸이 없는 지시서도 그렇게 한다",
  ),
} as const satisfies SectionKeys

// 표 밖 읽기: core/distribute.ts 의 repoDistribute 는 던지지 않고 문제 목록을 돌려준다(docs/features/orch/instance-distribution/design.md 의 「분배 설정」).
// 인스턴스의 상한과 대기 시간은 머신 설정이 둔다
export const DISTRIBUTE = {
  enabled: valued(anything, false as unknown, "true 면 이 맥에서 오래 기다린 기능을 다른 인스턴스로 넘긴다"),
  instances: optional(anything, "머신 설정의 인스턴스를 그 순서대로 쓴다", "넘길 인스턴스 id 와 순서. 머신 설정 distribute.instances 의 id 다"),
} as const satisfies SectionKeys

// ---- 판정 함수가 읽는 절 ------------------------------------------------------------------------------------
// 지금 판정 함수(compileHeavy, remoteSettings, adrDirs, contractSettings, autoMergeConfig, dockerRules, testTimesSettings)가 하던 거절을 꼴로 옮겼다.
// 판정 함수는 이름과 반환 꼴을 지키고 readKeys 로 받은 값을 조립만 한다. 짝 규칙(remote 의 host 와 commands 같은 것)은 판정 함수가 맡는다

// null 을 받는 키의 뜻. 지금 판정 함수가 null 을 생략으로 봐서 검사표도 받는다.
// "생략과 같다" 는 orch init 이 정리 후보로 내는 문구라, 옮기기 전에 그 후보가 없던 이 키들은 뜻을 풀어 쓴다
const nullMeans = (note: string) => ({ nullIsAbsent: true, nullNote: note })

const isSafePositive = (raw: unknown): raw is number => typeof raw === "number" && Number.isSafeInteger(raw) && raw > 0

export const positiveSafeInt: Form<number> = (raw) => (isSafePositive(raw) ? ok(raw) : fail("양의 안전한 정수여야 한다"))

// 값 목록 가운데 하나
export function oneOf<T extends string>(values: readonly T[], reason: string): Form<T> {
  return (raw) => (values.includes(raw as T) ? ok(raw as T) : fail(reason))
}

// 정규식에 맞는 문자열
export function matching(pattern: RegExp, reason: string): Form<string> {
  return (raw) => (typeof raw === "string" && pattern.test(raw) ? ok(raw) : fail(reason))
}

// 정규식에 맞는 문자열의 목록. 빈 목록은 받는다
export function listMatching(pattern: RegExp, reason: string): Form<string[]> {
  return (raw) => (Array.isArray(raw) && raw.every((item) => typeof item === "string" && pattern.test(item)) ? ok([...raw]) : fail(reason))
}

// 문자열. 빈 문자열은 생략과 같게 본다(fill 이 기본값을 채운다)
export const textOrBlank: Form<string> = (raw) => {
  if (typeof raw !== "string") return fail("문자열이어야 한다")
  return ok((raw === "" ? undefined : raw) as string)
}

function jsRegExp(source: string): RegExp | string {
  try {
    return new RegExp(source)
  } catch (e) {
    return (e as Error).message
  }
}

// JS 정규식 문자열의 목록. 값은 컴파일한 정규식 목록이다. nonEmpty 면 빈 목록과 빈 문자열을 거절한다
function jsRegExpList(reason: string, nonEmpty: boolean): Form<RegExp[]> {
  return (raw) => {
    if (!Array.isArray(raw) || (nonEmpty && raw.length === 0) || !raw.every((item) => typeof item === "string" && (!nonEmpty || item !== ""))) return fail(reason)
    const compiled: RegExp[] = []
    for (const [i, source] of (raw as string[]).entries()) {
      const re = jsRegExp(source)
      if (typeof re === "string") return fail(`정규식으로 읽혀야 한다(${re})`, `[${i}]`)
      compiled.push(re)
    }
    return ok(compiled)
  }
}

// 객체의 값마다 꼴을 돌린다. 틀린 값은 그 키를 at 으로 알린다
function mapOf<T>(reason: string, item: (value: unknown, key: string) => FormResult<T>): Form<Record<string, T>> {
  return (raw) => {
    if (!isObject(raw)) return fail(reason)
    const out: Record<string, T> = {}
    for (const [key, value] of Object.entries(raw)) {
      const result = item(value, key)
      if (!result.ok) return fail(result.reason, key)
      out[key] = result.value
    }
    return ok(out)
  }
}

// 끝 슬래시를 뗀 저장소 루트 기준 폴더
const repoDir = (value: unknown): FormResult<string> => {
  const dir = typeof value === "string" ? value.replace(/\/+$/, "") : ""
  return dir ? ok(dir) : fail("저장소 루트 기준 폴더여야 한다")
}

// 읽는 곳: core/heavy.ts 의 compileHeavy(slot/heavy-slot.ts, slot/remote-run.ts). 정규식은 JS 정규식이다
const HEAVY_LIST = "정규식 문자열 목록이어야 한다"

export const HEAVY = {
  exclusive: valued(jsRegExpList(HEAVY_LIST, false), [] as RegExp[], "혼자 돌아야 하는 검사 명령을 가리키는 JS 정규식 목록"),
  normal: valued(jsRegExpList(HEAVY_LIST, false), [] as RegExp[], "일반 검사 명령을 가리키는 JS 정규식 목록. 어디에도 맞지 않는 명령도 일반이다"),
  light: valued(jsRegExpList(HEAVY_LIST, false), [] as RegExp[], "대기열을 거치지 않아도 되는 가벼운 명령의 JS 정규식 목록"),
  wait_idle: valued(jsRegExpList(HEAVY_LIST, false), [] as RegExp[], "자리를 잡기 전에 명령줄이 이 정규식에 맞는 프로세스가 끝나기를 기다린다"),
  // 맥 공용 대기열은 쓰지 않지만 heavy-slot 이 고정 자리 수 방식에서 경고에 읽고 틀린 값을 거절한다
  slots: { ...optional(positiveSafeInt, "읽지 않는다", "맥 공용 대기열은 자리 수를 맥 상태와 머신 설정으로 정해 이 값을 읽지 않는다. 지운다"), status: "legacy" as const },
  // 값은 원본 객체다. 정규식은 꼴이 컴파일해 보고 compileHeavy 가 다시 만든다
  weights: valued(
    mapOf("정규식에서 양의 정수로 가는 객체여야 한다", (value, source) => {
      if (!isSafePositive(value)) return fail("양의 안전한 정수여야 한다")
      const re = jsRegExp(source)
      return typeof re === "string" ? fail(`정규식으로 읽혀야 한다(${re})`) : ok(value)
    }),
    {} as Record<string, number>,
    "정규식에서 그 명령이 쓰는 자리 수로 가는 객체. 맞지 않는 명령은 1 이다",
  ),
  memory_gb: valued(
    mapOf("정규식에서 0 이상의 수로 가는 객체여야 한다", (value, source) => {
      if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return fail("0 이상의 수여야 한다")
      const re = jsRegExp(source)
      return typeof re === "string" ? fail(`정규식으로 읽혀야 한다(${re})`) : ok(value)
    }),
    {} as Record<string, number>,
    "정규식에서 그 명령에 필요한 메모리(GB)로 가는 객체. 메모리 한도(cgroup)가 있는 Linux 서버에서만 쓰고, 맞지 않는 명령은 머신 설정 capacity.min_mem 을 따른다",
  ),
  local_only: valued(
    jsRegExpList(HEAVY_LIST, false),
    [] as RegExp[],
    "macOS 전용 검사와 기준 브랜치나 앞 커밋을 읽는 검사 명령의 JS 정규식 목록. 맞으면 remote.commands 에 맞아도 원격으로 보내지 않는다",
  ),
  // 읽는 곳이 하나 더 있다. Bash 훅 hooks/block-unqueued-heavy.ts 가 light 와 함께 읽는다
  require_slot: valued(jsRegExpList(HEAVY_LIST, false), [] as RegExp[], "orch slot heavy 로 감싸야 하는 명령의 JS 정규식 목록. 맞는 명령을 감싸지 않고 부르면 Bash 훅이 막는다"),
  long: valued(jsRegExpList(HEAVY_LIST, false), [] as RegExp[], "로컬 스택 기동처럼 오래 걸리는 명령의 JS 정규식 목록. 맥 공용 대기열에서 모듈 검사와 다른 줄에 선다"),
} as const satisfies SectionKeys

// 읽는 곳: core/remote.ts 의 remoteSettings(slot/remote-run.ts, doctor/orch-doctor.ts). 키 설명은 core/remote.ts 머리 주석이 소유한다
export const REMOTE_SLOTS_DEFAULT = 2
export const ALIAS_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]*$/
export type RemoteWhen = "always" | "busy"
// 저장소 루트 기준 폴더. `.` 이거나, `.` 과 `..` 이 아니고 `-` 로 시작하지 않는 이름을 `/` 로 이은 것
const REPO_FOLDER_RE = /^(?:\.|(?!-)(?:(?!\.{1,2}(?:\/|$))[A-Za-z0-9_@+.-]+(?:\/(?!$)|$))+)$/

export const REMOTE = {
  host: optional(
    matching(ALIAS_RE, "ssh 별칭 하나여야 한다(영문이나 숫자로 시작하고 영문, 숫자, 밑줄, 점, 하이픈만 쓴다)"),
    "원격 실행이 꺼진다",
    "무거운 검사를 보낼 원격 호스트의 ssh 별칭. commands 와 함께 둔다",
  ),
  commands: optional(jsRegExpList("비지 않은 정규식 문자열의 비지 않은 목록이어야 한다", true), "원격 실행이 꺼진다", "원격으로 보낼 검사 명령의 JS 정규식 목록. host 와 함께 둔다"),
  when: valued(oneOf<RemoteWhen>(["always", "busy"], "always 나 busy 여야 한다"), "always" as RemoteWhen, "always 면 맥이 한가해도, busy 면 맥 상태가 닫혔을 때만 원격에서 돈다"),
  slots: valued(positiveSafeInt, REMOTE_SLOTS_DEFAULT, "그 호스트의 동시 실행 상한"),
  node: optional(matching(/^\d+(\.\d+){0,2}$/, "22 나 22.12 같은 node 버전 문자열이어야 한다"), "버전을 보지 않는다", "원격에 필요한 node 버전. 앞자리부터 맞지 않으면 맥에서 돈다"),
  secrets: valued(
    listMatching(/^[A-Za-z_][A-Za-z0-9_]*$/, "환경 변수 이름 문자열의 목록이어야 한다"),
    [] as string[],
    "원격 검사에 필요한 비밀값의 환경 변수 이름 목록. 값은 보내지 않고 orch doctor 준비 목록에만 쓴다",
  ),
  jdk: optional(
    matching(/^[1-9]\d*$/, "21 같은 JDK 주 버전 문자열이어야 한다"),
    "JDK 버전을 보지 않는다",
    "원격에 필요한 JDK 주 버전(21 처럼). 원격 java 의 주 버전이 다르거나 java 가 없으면 맥에서 돈다",
  ),
  browsers: valued(
    listMatching(/^[a-z][a-z0-9-]*$/, "chromium 같은 Playwright 브라우저 이름 문자열의 목록이어야 한다"),
    [] as string[],
    "원격에 필요한 Playwright 브라우저 이름 목록. 의존성의 playwright-core 가 정한 리비전이 원격에 없으면 맥에서 돈다",
  ),
  deps: valued(
    listMatching(REPO_FOLDER_RE, "web 이나 apps/web 같은 저장소 루트 기준 폴더의 목록이어야 한다(루트는 .). 앞뒤 슬래시와 .. 은 쓰지 않는다"),
    [] as string[],
    "원격에서 의존성을 설치할 폴더 목록. 폴더의 lock 파일로 npm 과 pnpm 을 구분한다. 비우면 저장소 루트의 package-lock.json 만 설치한다",
  ),
} as const satisfies SectionKeys

// 읽는 곳: core/reservations.ts 의 adrDirs(orch queue reserve --kind adr, spec-lint)
export const ADR = {
  dirs: optional(mapOf("객체여야 한다", repoDir), "ADR 번호를 예약하지 않는다", "이름에서 ADR 폴더로 가는 객체. orch queue reserve --kind adr 가 번호를 예약한다"),
} as const satisfies SectionKeys

// 읽는 곳: core/contracts.ts 의 contractSettings(lib/pr/contract-merge.ts). 두 키가 함께 있는지는 그 함수가 본다
export const CONTRACTS = {
  merge_command: optional<string>(
    (raw) => (typeof raw === "string" && raw.trim() !== "" ? ok(raw) : fail("비지 않은 문자열이어야 한다")),
    "자동으로 합치지 않는다",
    "계약 머리만 충돌한 PR 을 합치다 멈춘 워크트리에서 돌릴 명령. paths 와 함께 둔다",
  ),
  paths: optional(regexpSourceList("|"), "계약 파일이 없다", "계약 파일의 Python 정규식. merge_command 와 함께 둔다"),
} as const satisfies SectionKeys

// 읽는 곳: core/auto-merge.ts 의 autoMergeConfig(상주 루프의 자동 머지, 번호 예약, 머지 큐)
export const DEFAULT_BLOCKED_AFTER_SEC = 3600

const nonEmptyText = (value: unknown): FormResult<string> => (isNonEmpty(value) ? ok(value) : fail("비지 않은 문자열이어야 한다"))

export const MIGRATIONS = {
  dirs: optional(mapOf("객체여야 한다", repoDir), "마이그레이션을 보지 않는다", "모듈 이름에서 SQL 마이그레이션 폴더로 가는 객체. 번호 예약과 자동 머지가 쓴다"),
  watch: valued(
    mapOf("객체여야 한다", (value) => {
      if (!Array.isArray(value) || !value.every(isNonEmpty)) return fail("비지 않은 문자열 목록이어야 한다")
      const dirs: string[] = []
      for (const dir of value) {
        const result = repoDir(dir)
        if (!result.ok) return result
        dirs.push(result.value)
      }
      return ok(dirs)
    }),
    {} as Record<string, string[]>,
    "모듈 이름에서 추가로 감시할 폴더 목록으로 가는 객체(Java 마이그레이션)",
  ),
  before: optional(mapOf("객체여야 한다", nonEmptyText), "머지 전 명령을 붙이지 않는다", "모듈 이름에서 마이그레이션 PR 을 머지하기 전에 돌릴 명령으로 가는 객체"),
  blocked_after_sec: valued(positiveNumber, DEFAULT_BLOCKED_AFTER_SEC, "낮은 번호 마이그레이션에 막혀 기다린 시간이 이 초를 넘으면 MIGRATION-BLOCKED 를 낸다", nullMeans("기본값을 쓴다")),
  out_of_order: valued(bool, false, "true 면 base 최고보다 낮은 번호도 머지하고 같은 번호만 막는다. DB 도구가 낮은 번호를 나중에 적용하도록 켜 둔 저장소에서만 켠다"),
} as const satisfies SectionKeys

// 읽는 곳: core/docker.ts 의 dockerRules(lib/cleanup/docker.ts, cleanup/steps/docker.ts). 정규식은 전체 일치(^(?:…)$)로 컴파일한다
export const DEFAULT_KEEP = 1

export type ContainerRule = { label: string | null; name: RegExp | null; pattern: string | null }
export type ImageRule = { repository: RegExp; keep: number; source: string }

function wholeRegExp(pattern: unknown): FormResult<RegExp> {
  if (!isNonEmpty(pattern)) return fail("비지 않은 정규식 문자열이어야 한다")
  const re = jsRegExp(`^(?:${pattern})$`)
  return typeof re === "string" ? fail(`정규식으로 읽혀야 한다(${re})`) : ok(re)
}

// 객체 항목의 목록. 항목마다 모르는 하위 키를 막고 item 으로 판정한다. at 은 [번호] 나 [번호].<하위 키> 다
function rulesOf<T>(known: readonly string[], item: (raw: Record<string, unknown>) => FormResult<T>): Form<T[]> {
  return (raw) => {
    if (!Array.isArray(raw)) return fail("객체 목록이어야 한다")
    const out: T[] = []
    for (const [i, entry] of raw.entries()) {
      if (!isObject(entry)) return fail("객체여야 한다", `[${i}]`)
      const extra = Object.keys(entry)
        .filter((key) => !known.includes(key))
        .sort()
      if (extra.length > 0) return fail("모르는 키다", `[${i}].${extra[0]}`)
      const result = item(entry)
      if (!result.ok) return fail(result.reason, result.at === undefined ? `[${i}]` : `[${i}].${result.at}`)
      out.push(result.value)
    }
    return ok(out)
  }
}

const containerRules = rulesOf<ContainerRule>(["label", "name"], (raw) => {
  if (raw.label === undefined && raw.name === undefined) return fail("label 이나 name 이 있어야 한다")
  if (raw.label !== undefined && (!isNonEmpty(raw.label) || raw.label.startsWith("="))) return fail("`키` 나 `키=값` 꼴의 문자열이어야 한다", "label")
  let name: RegExp | null = null
  if (raw.name !== undefined) {
    const result = wholeRegExp(raw.name)
    if (!result.ok) return fail(result.reason, "name")
    name = result.value
  }
  return ok({ label: (raw.label as string | undefined) ?? null, name, pattern: (raw.name as string | undefined) ?? null })
})

const imageRules = rulesOf<ImageRule>(["repository", "keep"], (raw) => {
  const keep = raw.keep ?? DEFAULT_KEEP
  if (typeof keep !== "number" || !Number.isInteger(keep) || keep < 0) return fail("0 이상의 정수여야 한다", "keep")
  const repository = wholeRegExp(raw.repository)
  if (!repository.ok) return fail(repository.reason, "repository")
  return ok({ repository: repository.value, keep, source: String(raw.repository) })
})

// compose 프로젝트 이름만 받는다. 정규식이나 glob 을 쓰면 설정 오류로 알린다
const composeProjectNames: Form<string[]> = (raw) =>
  Array.isArray(raw) && raw.every((name) => typeof name === "string" && /^[a-z0-9][a-z0-9_-]*$/.test(name))
    ? ok([...raw] as string[])
    : fail("compose 프로젝트 이름(영문 소문자, 숫자, 밑줄, 하이픈) 목록이어야 한다")

export const DOCKER = {
  containers: valued(containerRules, [] as ContainerRule[], "정리가 지울 임시 컨테이너 규칙 목록({label, name})", nullMeans("빈 목록과 같다")),
  images: valued(imageRules, [] as ImageRule[], `정리가 지울 쌓인 이미지 규칙 목록({repository, keep}). keep 기본은 ${DEFAULT_KEEP}`, nullMeans("빈 목록과 같다")),
  shared_projects: valued(
    composeProjectNames,
    [] as string[],
    "여러 작업이 돌려 써서 머지 뒤 정리가 컨테이너, 네트워크, 이름 있는 볼륨을 지우지 않는 compose 프로젝트 이름 목록. 정확한 이름만 맞춘다",
    nullMeans("빈 목록과 같다"),
  ),
} as const satisfies SectionKeys

// 읽는 곳: core/test-times.ts 의 testTimesSettings(orch test-times, 상주 루프의 기록 단계). min_samples 와 samples 의 비교는 그 함수가 본다
export type TimesFormat = "run-tests" | "junit"

export const DEFAULT_TEST_TIMES = Object.freeze({
  workflow: null as string | null,
  branch: null as string | null,
  artifact: "test-times-*",
  format: "run-tests" as TimesFormat,
  fileSec: 120,
  totalSec: 900,
  slowdownPct: 30,
  samples: 5,
  minSamples: 3,
})

export const TEST_TIMES = {
  workflow: optional(textOrBlank, "기록 단계가 꺼진다", "테스트 시간 기록을 모을 .github/workflows 파일 이름", nullMeans("기록 단계가 꺼진다")),
  branch: computedBy(textOrBlank, "저장소 기본 브랜치", "기록을 모을 기준 브랜치", nullMeans("저장소 기본 브랜치를 쓴다")),
  artifact: valued(textOrBlank, DEFAULT_TEST_TIMES.artifact, "받을 결과 파일 artifact 이름의 glob", nullMeans("기본값을 쓴다")),
  format: valued(oneOf<TimesFormat>(["run-tests", "junit"], "run-tests 나 junit 이어야 한다"), DEFAULT_TEST_TIMES.format, "결과 파일 형식. run-tests 나 junit", nullMeans("기본값을 쓴다")),
  file_sec: valued(positiveNumber, DEFAULT_TEST_TIMES.fileSec, "묶음 하나의 중앙값이 이 초를 넘으면 느림으로 알린다"),
  total_sec: valued(positiveNumber, DEFAULT_TEST_TIMES.totalSec, "전체 중앙값이 이 초를 넘으면 느림으로 알린다"),
  slowdown_pct: valued(positiveNumber, DEFAULT_TEST_TIMES.slowdownPct, "4주 전 중앙값보다 이 퍼센트 넘게 느려지면 알린다"),
  samples: valued(positiveInt, DEFAULT_TEST_TIMES.samples, "중앙값에 쓰는 최근 기록 수"),
  min_samples: valued(positiveInt, DEFAULT_TEST_TIMES.minSamples, "절대 기준 판단을 시작하는 기록 수. samples 이하"),
} as const satisfies SectionKeys

// ---- board 절 -------------------------------------------------------------------------------------------------
// 읽는 곳: core/milestones.ts 의 boardSettingsFromConfig(steps, done_after, task_line), core/auto-advance.ts 의 autoAdvanceOf,
// core/task-adapters.ts 의 taskAdapterOf, core/wait-events.ts 의 waitEventsOf. 판정 함수는 이름과 반환 꼴을 지키고 이 표의 값을 조립한다.
// 모두 null 을 거절한다

// board.done_after 가 없을 때의 done 지점
export const DEFAULT_DONE_AFTER: StageKind = "merge"
// done_after 로 고를 수 있는 사건. pr 은 머지 전이라 업무를 끝낸 것으로 볼 수 없다
export const DONE_KINDS: readonly StageKind[] = ["merge", "deploy", "release"]

export const DEFAULT_WAIT_EVENT_TIMEOUT_SEC = 60
export const MAX_WAIT_EVENT_TIMEOUT_SEC = 600
export type WaitEvent = { command: string; timeoutSec: number }

export type TaskAdapter = { kind: "dooray"; name: "두레이"; host: string; webUrl: string; project: string } | { kind: "url-template"; name: string; host: string; url: string }
export const TASK_ADAPTER_KEYS = { dooray: ["adapter", "web_url", "project"], "url-template": ["adapter", "url", "name"] } as const

// 생략하면 판정 함수가 기본값을 따로 채우는 키. show --all 에는 그 기본값을 보여 준다
function shown<T, R>(def: KeyDef<T, R>, value: unknown): KeyDef<T, R> {
  return { ...def, default: { kind: "value", value: copy(value) } }
}

const boardSteps: Form<MilestoneStep[]> = (raw) => {
  if (!Array.isArray(raw) || raw.length === 0 || !raw.every((line) => typeof line === "string")) return fail("비지 않은 문자열 목록이어야 한다")
  try {
    return ok(parseSteps(raw))
  } catch (e) {
    return fail(`보드 단계로 읽혀야 한다(${(e as Error).message})`)
  }
}

const taskLine: Form<RegExp> = (raw) => {
  if (!isNonEmpty(raw)) return fail("비지 않은 정규식 문자열이어야 한다")
  let re: RegExp
  try {
    re = new RegExp(raw, "mu")
  } catch (e) {
    return fail(`정규식으로 읽혀야 한다(${(e as Error).message})`)
  }
  return /\(\?<number>/.test(raw) ? ok(re) : fail("이름 붙은 묶음 (?<number>...) 이 있어야 한다")
}

const adapterText = (value: unknown, key: string): FormResult<string> => (typeof value === "string" && value.trim() ? ok(value) : fail("비지 않은 문자열이어야 한다", key))

function adapterHost(value: string, key: string): FormResult<string> {
  try {
    const url = new URL(value)
    if (["http:", "https:"].includes(url.protocol) && url.host) return ok(url.host)
  } catch {}
  return fail("http 나 https 주소여야 한다", key)
}

// 어댑터마다 하위 키를 판정해 TaskAdapter 를 만든다. 하위 키를 판정하는 순서는 옮기기 전 코드와 같다
const taskAdapter: Form<TaskAdapter> = (raw) => {
  if (!isObject(raw)) return fail("객체여야 한다")
  const kind = raw.adapter
  if (typeof kind !== "string" || !Object.hasOwn(TASK_ADAPTER_KEYS, kind)) return fail(`${Object.keys(TASK_ADAPTER_KEYS).join(" 나 ")} 여야 한다`, "adapter")
  const keys: readonly string[] = TASK_ADAPTER_KEYS[kind as keyof typeof TASK_ADAPTER_KEYS]
  const extra = Object.keys(raw)
    .filter((key) => !keys.includes(key))
    .sort()
  if (extra.length > 0) return fail("모르는 키다", extra[0])
  if (kind === "dooray") {
    const web = adapterText(raw.web_url, "web_url")
    if (!web.ok) return web
    const webUrl = web.value.replace(/\/+$/, "")
    const host = adapterHost(webUrl, "web_url")
    if (!host.ok) return host
    const project = adapterText(raw.project, "project")
    if (!project.ok) return project
    return ok({ kind: "dooray", name: "두레이", host: host.value, webUrl, project: project.value })
  }
  const url = adapterText(raw.url, "url")
  if (!url.ok) return url
  if (!url.value.includes("{number}")) return fail("{number} 가 있어야 한다", "url")
  const name = raw.name === undefined ? ok("업무") : adapterText(raw.name, "name")
  if (!name.ok) return name
  const host = adapterHost(url.value, "url")
  if (!host.ok) return host
  return ok({ kind: "url-template", name: name.value, host: host.value, url: url.value })
}

// 사건 이름에서 { command, timeout_sec } 로 가는 객체. 이름 규칙은 core/step-ready.ts 의 WAIT_EVENT_NAME 이다
const waitEvents: Form<Record<string, WaitEvent>> = (raw) => {
  if (!isObject(raw)) return fail("사건 이름에서 { command, timeout_sec } 로 가는 객체여야 한다")
  const events: Record<string, WaitEvent> = {}
  for (const [name, entry] of Object.entries(raw)) {
    if (!WAIT_EVENT_NAME.test(name)) return fail("사건 이름은 영문 소문자나 숫자로 시작하고 영문 소문자, 숫자, 하이픈만 쓰는 32자 이하여야 한다", name)
    if (!isObject(entry)) return fail("객체여야 한다", name)
    const extra = Object.keys(entry)
      .filter((key) => key !== "command" && key !== "timeout_sec")
      .sort()
    if (extra.length > 0) return fail("모르는 키다", `${name}.${extra[0]}`)
    if (typeof entry.command !== "string" || !entry.command.trim()) return fail("비지 않은 문자열이어야 한다", `${name}.command`)
    const timeout = entry.timeout_sec ?? DEFAULT_WAIT_EVENT_TIMEOUT_SEC
    if (typeof timeout !== "number" || !Number.isInteger(timeout) || timeout < 1 || timeout > MAX_WAIT_EVENT_TIMEOUT_SEC) {
      return fail(`1 이상 ${MAX_WAIT_EVENT_TIMEOUT_SEC} 이하의 정수여야 한다`, `${name}.timeout_sec`)
    }
    events[name] = { command: entry.command, timeoutSec: timeout }
  }
  return ok(events)
}

export const BOARD = {
  task: optional(taskAdapter, "업무 주소를 만들지 않는다", "보드 항목의 업무 번호를 맞추고 주소를 만드는 어댑터", {
    fields: {
      adapter: { text: "dooray 나 url-template", default: { kind: "none", note: "필수" } },
      web_url: { text: "dooray 의 웹 주소", default: { kind: "none", note: "dooray 에서 필수" } },
      project: { text: "dooray 의 기본 프로젝트", default: { kind: "none", note: "번호만 쓴다" } },
      url: { text: "url-template 의 주소 틀({number} 포함)", default: { kind: "none", note: "url-template 에서 필수" } },
      name: { text: "칩에 보일 도구 이름", default: { kind: "computed", note: "어댑터 이름" } },
    },
  }),
  // 생략하면 판정 함수가 null 을 돌려주고 부르는 쪽이 DEFAULT_STEPS 를 쓴다
  steps: shown(optional(boardSteps, "", "띄울 때 만드는 보드 마일스톤 단계. 지시서의 ## 보드 단계 절이 앞선다"), DEFAULT_STEP_LINES),
  // 생략하면 판정 함수가 null 을 돌려주고 부르는 쪽이 DEFAULT_DONE_AFTER 를 쓴다
  done_after: shown(
    optional(oneOf(DONE_KINDS, `${DONE_KINDS.join(", ")} 중 하나여야 한다`), "", "마지막 PR 이 이 사건 단계에 이르면 보드 항목을 done 으로 바꾼다. merge, deploy, release"),
    DEFAULT_DONE_AFTER,
  ),
  task_line: computedBy(taskLine, '"두레이 업무: <프로젝트>/<번호>" 줄을 읽는 내장 정규식', "지시서에서 업무 번호(?<number>)와 제목(?<title>)을 읽는 정규식"),
  auto_advance: valued(bool, true, "false 면 STEP-READY 를 끄고 orch board auto-check 가 거절한다"),
  wait_events: optional(waitEvents, "사건 대기 줄을 확인하지 않는다", `사건 이름에서 {command, timeout_sec} 로 가는 객체. timeout_sec 기본은 ${DEFAULT_WAIT_EVENT_TIMEOUT_SEC}`),
} as const satisfies SectionKeys

// ---- finish 절 ------------------------------------------------------------------------------------------------
// 값을 판정하며 읽는 곳: queue/finish-pr.ts 의 parse(모든 키), loop/steps/context.ts 의 context(run, specs_dir),
// queue/merge-with-finish.ts 의 configRun(run). 명령줄 값이 있는 키는 지금처럼 설정 값을 보지 않는다.
// 모르는 키만 막고 값은 문자열일 때만 쓰는 곳(readKeys(config, 'finish', []) 뒤 원본 값을 읽는다): status/orch-status.ts, loop/stalled-workers.ts,
// loop/steps/followups.ts, lib/coordinator/context.ts, lib/board/board.ts 의 prTaskRef, board/board-sync.ts 의 lastPrRules, request/orch-request.ts, core/milestones.ts.
// 표 밖 읽기(모르는 키를 보지 않고 원본 값을 바로 읽는다): lib/board/board-file.ts, lib/pr/spec-targets.ts, lib/pr/feature-evidence.ts, doctor/, core/init.ts, lib/setup/init-evidence.ts.
// 시간 키는 수나 Number() 로 읽히는 글자를 받고 음수도 받는다. 양수 같은 범위는 검사표의 zod 만 본다

const SAME_AS_ABSENT = { nullIsAbsent: true, nullNote: "생략과 같다" }

// 문자열 목록. 빈 문자열도 받는다
const stringList: Form<string[]> = (raw) => (Array.isArray(raw) && raw.every((item) => typeof item === "string") ? ok([...raw]) : fail("문자열 목록이어야 한다"))

// 수나 Number() 가 유한한 수로 읽는 비지 않은 글자. 범위는 보지 않는다
export const finiteNumberLike: Form<number> = (raw) => {
  const n = typeof raw === "number" ? raw : typeof raw === "string" && raw.trim() ? Number(raw) : Number.NaN
  return Number.isFinite(n) ? ok(n) : fail("수나 수로 읽히는 문자열이어야 한다")
}

// 업무 번호를 뽑는 Python 정규식. 빈 문자열은 생략과 같다. 잡는 그룹이 하나 이상이어야 한다
const taskNumberPattern: Form<RegExp> = (raw) => {
  if (typeof raw !== "string") return fail("문자열이어야 한다")
  if (raw === "") return ok(undefined as unknown as RegExp)
  let re: RegExp
  try {
    re = pyRegExp(raw)
  } catch (e) {
    return fail(`정규식으로 읽혀야 한다(${(e as Error).message})`)
  }
  return groupCount(re) >= 1 ? ok(re) : fail("업무 번호를 담을 그룹이 있어야 한다")
}

const finishText = text("문자열이어야 한다")

export const FINISH = {
  repo: computedBy(finishText, "명령의 --repo 나 작업 폴더", "마무리할 저장소 경로", SAME_AS_ABSENT),
  gh_host: computedBy(finishText, "gh 의 기본 호스트", "gh 에 줄 호스트. github.com 이 아닌 저장소에서만", SAME_AS_ABSENT),
  base_branch: computedBy(finishText, "origin/HEAD", "머지 뒤 정리의 기준 브랜치", SAME_AS_ABSENT),
  board_id: computedBy(finishText, "PR 번호나 브랜치로 찾는다", "마무리할 보드 항목 id", SAME_AS_ABSENT),
  // 옵션(--board-bin)이 없어져 읽지 않지만, 예전 설정이 모르는 키로 멈추지 않게 받는다(보드 저장소 PR3). 지금 설명을 지키려고 legacy 로 두지 않는다
  board_bin: computedBy(anything, "없음", "쓰지 않는다. 예전 설정을 읽을 수 있게 남긴 키다", SAME_AS_ABSENT),
  pid_file: optional(finishText, "PID 파일을 쓰지 않는다", "마무리 프로세스의 PID 파일", SAME_AS_ABSENT),
  run: computedBy(finishText, "지금 등록된 Run", "worker 를 찾을 Orca Run id", SAME_AS_ABSENT),
  deploy_workflow: optional(finishText, "배포를 기다리지 않는다", "배포 워크플로 파일 이름. deploy_branch 와 함께 둔다", SAME_AS_ABSENT),
  deploy_branch: optional(finishText, "배포를 기다리지 않는다", "배포 워크플로가 도는 브랜치. deploy_workflow 와 함께 둔다", SAME_AS_ABSENT),
  task_pattern: optional(taskNumberPattern, "업무 번호를 뽑지 않는다", "PR 제목에서 업무 번호를 뽑는 Python 정규식", SAME_AS_ABSENT),
  spec_task_pattern: optional(taskNumberPattern, "남은 지시서를 찾지 않는다", "지시서의 줄에서 업무 번호를 뽑는 Python 정규식", SAME_AS_ABSENT),
  // 읽는 쪽은 null 을 생략으로 보지만 검사표는 null 을 거절한다. nullNote 가 없어 검사표만 꼴로 거절한다
  specs_dir: computedBy(finishText, "orch 루트의 specs/", "지시서 폴더", { nullIsAbsent: true }),
  board: computedBy(finishText, "Git 루트나 홈의 .orch/board.json", "보드 파일 경로", { nullIsAbsent: true }),
  sweep_arg: valued(stringList, [] as string[], "정리 명령에 넘길 인자 목록"),
  complete: valued(bool, false, "true 면 모든 PR 을 판정 없이 업무의 마지막 PR 로 본다"),
  intermediate: valued(bool, false, "true 면 모든 PR 을 판정 없이 업무의 중간 PR 로 본다"),
  merge_timeout: valued(finiteNumberLike, 180, "머지 대기 한도(분)", SAME_AS_ABSENT),
  deploy_timeout: valued(finiteNumberLike, 120, "배포 대기 한도(분)", SAME_AS_ABSENT),
  poll_interval: valued(finiteNumberLike, 60, "확인 간격(초)", SAME_AS_ABSENT),
  worker_done_timeout: valued(finiteNumberLike, 10, "머지 뒤 worker 의 dispatch 가 끝나기를 기다리는 한도(분). 0 이면 알리기만 한다", SAME_AS_ABSENT),
} as const satisfies SectionKeys

// 주인 없는 워크트리의 판정(rebuildable, cleanup/steps/orphan-collect.ts), 삭제(delete, cleanup/steps/orphan-delete.ts), 커밋 보관(bundle_local, lib/cleanup/orphan-bundle.ts)의 설정
type OrphanSettings = { rebuildable?: string[]; delete?: boolean; bundle_local?: boolean }
const ORPHAN_KEYS = ["rebuildable", "delete", "bundle_local"]

const orphanSettings: Form<OrphanSettings> = (raw) =>
  isObject(raw) &&
  Object.keys(raw).every((key) => ORPHAN_KEYS.includes(key)) &&
  (raw.rebuildable === undefined || stringList(raw.rebuildable).ok) &&
  (raw.delete === undefined || typeof raw.delete === "boolean") &&
  (raw.bundle_local === undefined || typeof raw.bundle_local === "boolean")
    ? ok({ ...(raw as OrphanSettings) })
    : fail("rebuildable 문자열 목록과 delete, bundle_local 참거짓만 담은 객체여야 한다")

// ---- cleanup 절 -----------------------------------------------------------------------------------------------
// 읽는 곳: cleanup/handoff-cleanup.ts 의 cleanupSettings(명령줄 값이 있는 키는 지금처럼 설정 값을 보지 않는다),
// cleanup/steps/state.ts 의 sweepRetention(queue_days, state_days, gh_log_days, handoff_days, folder_days), cleanup/steps/specs.ts 의 cleanupSpecs(specs_days).
// 일수 키는 정기 정리(state.ts)가 0 이상만 받고, handoff-cleanup 은 음수도 받는다(읽는 명령 꼴 handoff-cleanup).
// 표 밖 읽기(모르는 키를 보지 않고 원본 값을 바로 읽는다): lib/board/board.ts 의 보드 절 안내, doctor/orch-doctor.ts

// 정기 정리가 읽는 일수 키의 기본값. core/config.ts 가 지금 이름으로 다시 내보낸다
export const SWEEP_RETENTION_DAYS = { state_days: 3, gh_log_days: 1, handoff_days: 3, specs_days: 3 } as const
// lib/queue/queue-logs.ts 의 QUEUE_DAYS, lib/cleanup/folder-retention.ts 의 FOLDER_DAYS 가 다시 내보낸다
export const DEFAULT_QUEUE_DAYS = 1
export const DEFAULT_FOLDER_DAYS = 3

// 수나 Number() 가 읽는 비지 않은 글자이고 0 이상인 유한한 수
const nonNegativeNumberLike: Form<number> = (raw) => {
  const result = finiteNumberLike(raw)
  return result.ok && result.value >= 0 ? result : fail("0 이상의 수나 그렇게 읽히는 문자열이어야 한다")
}

// Number() 가 0 이상의 유한한 수로 읽는 값. 참거짓, 빈 글자, 빈 목록도 받는다(cleanup/steps/specs.ts 의 지금 기준)
const nonNegativeNumberOf: Form<number> = (raw) => {
  const n = Number(raw)
  return Number.isFinite(n) && n >= 0 ? ok(n) : fail("Number() 로 0 이상의 수로 읽혀야 한다")
}

// 문자열이나 null. null 은 생략과 달리 그 폴더를 보지 않는다는 뜻이라 값으로 돌려준다
const textOrNullValue: Form<string | null> = (raw) => (raw === null || typeof raw === "string" ? ok(raw) : fail("문자열이나 null 이어야 한다"))

const cleanupText = text("문자열이어야 한다")
const HANDOFF_CLEANUP = { "handoff-cleanup": finiteNumberLike }

export const CLEANUP = {
  repo: computedBy(cleanupText, "명령의 --repo 나 작업 폴더", "정리할 저장소", SAME_AS_ABSENT),
  gh_host: computedBy(cleanupText, "gh 의 기본 호스트", "GitHub 호스트", SAME_AS_ABSENT),
  run: computedBy(cleanupText, "지금 등록된 Run", "Orca Run id", SAME_AS_ABSENT),
  orch_dir: computedBy(cleanupText, "orch 루트", "orch 작업 폴더", SAME_AS_ABSENT),
  previews: computedBy(textOrNullValue, "orch 루트의 previews/", "함께 정리할 미리보기 폴더. null 이면 보지 않는다", { nullNote: "미리보기 폴더를 보지 않는다" }),
  trash: computedBy(cleanupText, "~/.Trash/orch-cleanup-<날짜>", "휴지통 폴더", SAME_AS_ABSENT),
  board: computedBy(cleanupText, "Git 루트나 홈의 .orch/board.json", "보드 파일", SAME_AS_ABSENT),
  // 빈 문자열은 지금처럼 확장자 없음이다. 생략으로 보지 않는다
  data_ext: valued(cleanupText, "csv,tsv", "정리할 데이터 파일 확장자(쉼표로 잇는다)", SAME_AS_ABSENT),
  state_days: valued(
    nonNegativeNumberLike,
    SWEEP_RETENTION_DAYS.state_days,
    "끝난 일의 상태 파일을 남기는 일수. 띄우기 기록, 마무리 표시, 자동 머지 로그, 요청, 인계, 재개, 리뷰 요청 표시, 검사 대기, Run 별 알림 기록에 함께 적용한다",
    SAME_AS_ABSENT,
  ),
  gh_log_days: valued(nonNegativeNumberLike, SWEEP_RETENTION_DAYS.gh_log_days, "GitHub 조회 로그의 기준 일수", SAME_AS_ABSENT),
  handoff_days: { ...valued(nonNegativeNumberLike, SWEEP_RETENTION_DAYS.handoff_days, "handoff 파일의 기준 일수", SAME_AS_ABSENT), readers: HANDOFF_CLEANUP },
  specs_days: valued(nonNegativeNumberOf, SWEEP_RETENTION_DAYS.specs_days, "지시서의 기준 일수", SAME_AS_ABSENT),
  queue_days: { ...valued(nonNegativeNumberLike, DEFAULT_QUEUE_DAYS, "큐 로그의 기준 일수", SAME_AS_ABSENT), readers: HANDOFF_CLEANUP },
  folder_days: { ...valued(nonNegativeNumberLike, DEFAULT_FOLDER_DAYS, "orch 루트 아래 폴더의 기준 일수", SAME_AS_ABSENT), readers: HANDOFF_CLEANUP },
  // 읽는 곳이 handoff-cleanup 하나라 그 기준(음수도 받는다)이 공통 꼴이다
  data_days: valued(finiteNumberLike, 1, "데이터 파일의 기준 일수", SAME_AS_ABSENT),
  apply: valued(bool, false, "true 면 미리보기 없이 정리를 적용한다"),
  orphan: optional(
    orphanSettings,
    "이름을 더하지 않고 지운다",
    "주인 없는 워크트리와 브랜치의 설정. rebuildable 에 지워도 다시 만들 수 있는 산출물 이름을 더한다. delete 가 false 면 지우지 않고 판정만 기록한다. bundle_local 이 true 면 이 컴퓨터에만 있는 커밋도 휴지통에 보관하고 지운다",
    SAME_AS_ABSENT,
  ),
} as const satisfies SectionKeys

// ---- queue 절 -------------------------------------------------------------------------------------------------
// 공통 꼴은 머지 큐 옵션을 만드는 lib/queue/queue-defaults.ts 의 queueDefaults 기준이다(merge-with-finish, orch queue gate).
// 명령별 꼴: refresh 는 core/refresh.ts 의 refreshSettings, required-names 는 lib/github/gh.ts 의 requiredNames 다.
// 나머지 읽는 곳: core/queue-settings.ts(allow_no_checks, block_skipped_required, required_rules, verification_carry_over, batch), core/auto-merge.ts 의 autoMergeConfig(auto_merge, auto_review),
// core/bot-prs.ts 의 botPrRules, core/integration-evidence.ts 의 integrationRules.
// auto_review 의 하위 키는 표 밖에서 판정한다. 표는 객체인지만 보고 core/auto-merge.ts 의 reviewRule 이 configError 로 판정한다.
// 옛 문구 판정 키를 하위 경로로 받는 knownPath 결과를 지키려고 검사표도 autoMergeConfig 를 그대로 부른다.
// 표 밖 읽기(모르는 키를 보지 않고 원본 값을 바로 읽는다): doctor/orch-doctor.ts, doctor/migrate-hooks.ts, core/init.ts,
// lib/board-queries/board-merge-queue.ts. loop/steps/context.ts 는 sweep_args 를 rawSection 으로 원본 그대로 넘긴다.
// queue/steps/options.ts 가 머지 큐 옵션과 설정을 합쳐 다시 판정하므로(method 의 이름 같은 것) 공통 꼴은 그 판정을 옮기지 않는다.

// queue.auto_merge 가 없을 때의 값. core/auto-merge.ts 가 다시 내보낸다
export const DEFAULT_AUTO_MERGE = false
// queue.auto_review 하위 키의 기본값. core/auto-merge.ts 가 다시 내보낸다
export type ReviewCapHandling = "human" | "coordinator"
export const DEFAULT_REVIEW_ON_CAP: ReviewCapHandling = "human"
export const DEFAULT_REVIEW_REQUEST_AFTER_SEC = 180
export const DEFAULT_GATE_REVIEW_REQUEST_AFTER_SEC = 360
// 믿는 봇 영수증이 가리키는 서로 다른 커밋 수의 상한. 첫 리뷰를 포함한다
export const DEFAULT_REVIEW_MAX_ROUNDS = 5

// 머지 큐 옵션 --up-to-date-when 과 최신화 판정의 값
export type UpToDateWhen = "always" | "overlap" | "risky"

// 명령별 꼴에서 null 을 생략으로 본다. 공통 꼴은 null 을 거절해 검사표도 지금처럼 거절한다
function nullAsAbsent<T>(form: Form<T>): Form<T> {
  return (raw) => (raw === null ? ({ ok: true, value: undefined } as unknown as FormResult<T>) : form(raw))
}

const nonEmptyQueueText: Form<string> = (raw) => (isNonEmpty(raw) ? ok(raw) : fail("비지 않은 문자열이어야 한다"))

// 비지 않은 문자열이나 비지 않은 문자열만 든 비지 않은 목록. 목록은 구분을 지켜 돌려준다(목록은 이름마다 --required-check 로 넘긴다)
const requiredChecks: Form<string | string[]> = (raw) => {
  if (Array.isArray(raw) && raw.length > 0 && raw.every(isNonEmpty)) return ok([...raw])
  return isNonEmpty(raw) ? ok(raw) : fail("비지 않은 문자열이나 비지 않은 문자열만 든 비지 않은 목록이어야 한다")
}

// requiredNames 의 꼴. 문자열 목록은 빈 이름을 빼고 이름이 하나는 있어야 한다. 문자열은 비지 않으면 받는다
const requiredNames: Form<string | string[]> = (raw) => {
  if (Array.isArray(raw) && raw.every((name) => typeof name === "string")) {
    const names = (raw as string[]).filter((name) => name)
    return names.length > 0 ? ok(names) : fail("이름이 하나 이상 든 문자열 목록이어야 한다")
  }
  return isNonEmpty(raw) ? ok(raw) : fail("비지 않은 문자열이나 문자열 목록이어야 한다")
}

// 문자열 목록이면 glue 로 잇는다. 이은 값이 비지 않은 문자열이어야 한다(머지 큐 옵션 하나로 넘긴다)
function joinedText(glue: string): Form<string> {
  return (raw) => {
    const value = Array.isArray(raw) && raw.every((item) => typeof item === "string") ? raw.join(glue) : raw
    return isNonEmpty(value) ? ok(value) : fail("비지 않은 문자열이나 문자열 목록이어야 한다")
  }
}

// 비지 않은 문자열이나 비지 않은 문자열만 든 비지 않은 목록을 glue 로 잇는다. compile 이면 파이썬 정규식으로 읽혀야 한다
function strictJoined(glue: string, compile: boolean): Form<string> {
  return (raw) => {
    let source: string
    if (isNonEmpty(raw)) source = raw
    else if (Array.isArray(raw) && raw.length > 0 && raw.every(isNonEmpty)) source = raw.join(glue)
    else return fail("비지 않은 문자열이나 그 목록이어야 한다")
    if (compile) {
      try {
        pyRegExp(source)
      } catch (e) {
        return fail(`정규식으로 읽혀야 한다(${(e as Error).message})`)
      }
    }
    return ok(source)
  }
}

// 이름에서 비지 않은 정규식 문자열이나 그 목록으로 가는 비지 않은 객체. 목록은 | 로 잇는다
const sharedGroups: Form<SharedGroup[]> = (raw) => {
  const shape = "이름(영문, 숫자, _, -)에서 비지 않은 정규식 문자열이나 그 목록으로 가는 비지 않은 객체여야 한다"
  if (!isObject(raw) || Object.keys(raw).length === 0) return fail(shape)
  const groups: SharedGroup[] = []
  for (const [name, pattern] of Object.entries(raw)) {
    const source = isNonEmpty(pattern) ? pattern : Array.isArray(pattern) && pattern.length > 0 && pattern.every(isNonEmpty) ? pattern.join("|") : null
    if (source === null) return fail(shape)
    try {
      groups.push(parseSharedGroup(`${name}=${source}`))
    } catch (e) {
      return fail(`읽히지 않는다(${(e as Error).message})`, name)
    }
  }
  return ok(groups)
}

// 단위 이름이 둘 이상인 문자열 목록의 목록. 이름은 비지 않고 쉼표가 없다. nonEmpty 면 빈 목록을 거절한다
function unitGroups(nonEmpty: boolean): Form<string[][]> {
  return (raw) => {
    const ok_ =
      Array.isArray(raw) && (!nonEmpty || raw.length > 0) && raw.every((group) => Array.isArray(group) && group.length >= 2 && group.every((member) => isNonEmpty(member) && !member.includes(",")))
    return ok_ ? ok((raw as string[][]).map((group) => [...group])) : fail("단위 이름이 둘 이상인 문자열 목록의 목록이어야 한다")
  }
}

// 비지 않은 한 줄의 체크 이름. 값은 적힌 그대로다

// queue.bot_prs 의 규칙. 작성자는 core/bot-prs.ts 의 matchesRule 이 비교할 수 있게 다듬는다
export type BotPrRule = { author: string; head: RegExp; headText: string; afterMin: number }
const BOT_PR_KEYS = ["author", "head", "after_min"]

// 앞의 `app/` 와 뒤의 `[bot]` 을 뗀다. gh pr list 는 GitHub App 작성자를 `app/<이름>` 으로, REST 는 `<이름>[bot]` 으로 낸다
export function botLogin(login: string): string {
  return login
    .trim()
    .replace(/^app\//, "")
    .replace(/\[bot\]$/, "")
}

// `*` 만 아무 글자로 읽고 나머지 글자는 그대로 비교한다
function globRegExp(glob: string): RegExp {
  return new RegExp(
    `^${glob
      .split("*")
      .map((part) => part.replace(/[.+?^${}()|[\]\\]/g, "\\$&"))
      .join(".*")}$`,
  )
}

const botPrRules: Form<BotPrRule[]> = (raw) => {
  if (!Array.isArray(raw) || raw.length === 0) return fail("비지 않은 목록이어야 한다")
  const rules: BotPrRule[] = []
  for (const [i, entry] of raw.entries()) {
    if (!isObject(entry)) return fail("객체여야 한다", `[${i}]`)
    const extra = Object.keys(entry)
      .filter((key) => !BOT_PR_KEYS.includes(key))
      .sort()
    if (extra.length > 0) return fail("모르는 키다", `[${i}].${extra[0]}`)
    const { author, head, after_min } = entry
    if (typeof author !== "string" || !author.trim()) return fail("비지 않은 문자열이어야 한다", `[${i}].author`)
    if (typeof head !== "string" || !head.trim()) return fail("비지 않은 문자열이어야 한다", `[${i}].head`)
    const afterMin = after_min ?? 60
    if (typeof afterMin !== "number" || !Number.isInteger(afterMin) || afterMin < 0) return fail("0 이상의 정수여야 한다", `[${i}].after_min`)
    rules.push({ author: botLogin(author), head: globRegExp(head), headText: head, afterMin })
  }
  return ok(rules)
}

// queue.integration_tests 의 규칙. 꼴의 뜻은 core/integration-evidence.ts 머리 주석이 소유한다
export const MODULE_MARK = "<모듈>"
export type IntegrationRule = { paths: RegExp[]; command: string; modules?: ReadonlySet<string> }
const INTEGRATION_KEYS = ["paths", "command", "modules"]

// 경로 glob 조각을 정규식 원문으로 바꾼다. `**/` 는 0개 이상의 폴더, `**` 는 `/` 를 넘는 아무 글자, `*` 는 조각 안의 아무 글자, `?` 는 조각 안의 한 글자다
function globPart(value: string): string {
  return value.replace(/\*\*\/|\*\*|[*?]|[.+^${}()|[\]\\]/g, (match) => {
    if (match === "**/") return "(?:.*/)?"
    if (match === "**") return ".*"
    if (match === "*") return "[^/]*"
    if (match === "?") return "[^/]"
    return `\\${match}`
  })
}

// `<모듈>` 이 꼭 하나 든 glob 을 정규식 원문으로 바꾼다. 모듈 이름이 첫 캡처 그룹이다
function globSource(glob: string): string | null {
  const pieces = glob.split(MODULE_MARK)
  if (pieces.length !== 2) return null
  return `^${globPart(pieces[0])}([^/]+)${globPart(pieces[1])}$`
}

const integrationRules: Form<IntegrationRule[]> = (raw) => {
  if (!Array.isArray(raw)) return fail("{ paths, command, modules? } 규칙의 목록이어야 한다")
  const rules: IntegrationRule[] = []
  for (const [i, rule] of raw.entries()) {
    if (!isObject(rule)) return fail("{ paths, command, modules? } 객체여야 한다", `[${i}]`)
    const extra = Object.keys(rule)
      .filter((name) => !INTEGRATION_KEYS.includes(name))
      .sort()
    if (extra.length > 0) return fail("모르는 키다", `[${i}].${extra[0]}`)
    const paths = typeof rule.paths === "string" ? [rule.paths] : rule.paths
    if (!Array.isArray(paths) || paths.length === 0 || !paths.every(isNonEmpty)) return fail("비지 않은 glob 문자열이나 그 목록이어야 한다", `[${i}].paths`)
    const command = rule.command
    if (typeof command !== "string" || !command.trim()) return fail("비지 않은 문자열이어야 한다", `[${i}].command`)
    const sources: string[] = []
    for (const path of paths) {
      const source = globSource(path)
      if (source === null) return fail(`${MODULE_MARK} 가 꼭 하나 있어야 한다`, `[${i}].paths`)
      sources.push(source)
    }
    const parsed: IntegrationRule = { paths: sources.map((source) => new RegExp(source)), command: command.trim() }
    const modules = rule.modules
    if (modules === undefined) {
      rules.push(parsed)
      continue
    }
    if (!Array.isArray(modules) || modules.length === 0 || !modules.every((name) => isNonEmpty(name) && !/[/\s]/.test(name))) {
      return fail("슬래시와 공백이 없는 모듈 이름의 비지 않은 목록이어야 한다", `[${i}].modules`)
    }
    rules.push({ ...parsed, modules: new Set(modules) })
  }
  return ok(rules)
}

// queue.required_rules 의 규칙. 조건(when)이 맞으면 require 의 체크를 필수로 더한다. 판정은 core/checks.ts 의 rulesRequire 다.
// label 은 PR 에 그 라벨이 있다, paths 는 바뀐 파일 가운데 glob(integration_tests 의 paths 와 같은 문법, `<모듈>` 없음)에 맞는 것이 있다는 뜻이다.
// 둘 다 적으면 둘 다 맞아야 하고 하나만 적어도 된다
export type RequiredRule = { label: string | null; paths: RegExp[] | null; require: string[] }
const REQUIRED_RULE_KEYS = ["when", "require"]
const REQUIRED_WHEN_KEYS = ["label", "paths"]
const REQUIRED_RULE_SHAPE = "{ when: { label?, paths? }, require } 규칙의 목록이어야 한다"

const requiredRules: Form<RequiredRule[]> = (raw) => {
  if (!Array.isArray(raw)) return fail(REQUIRED_RULE_SHAPE)
  const rules: RequiredRule[] = []
  for (const [i, rule] of raw.entries()) {
    if (!isObject(rule)) return fail("{ when, require } 객체여야 한다", `[${i}]`)
    const extra = Object.keys(rule)
      .filter((name) => !REQUIRED_RULE_KEYS.includes(name))
      .sort()
    if (extra.length > 0) return fail("모르는 키다", `[${i}].${extra[0]}`)
    const when = rule.when
    if (!isObject(when)) return fail("{ label?, paths? } 객체여야 한다", `[${i}].when`)
    const whenExtra = Object.keys(when)
      .filter((name) => !REQUIRED_WHEN_KEYS.includes(name))
      .sort()
    if (whenExtra.length > 0) return fail("모르는 키다", `[${i}].when.${whenExtra[0]}`)
    if (when.label === undefined && when.paths === undefined) return fail("label 과 paths 가운데 하나는 있어야 한다", `[${i}].when`)
    if (when.label !== undefined && !(typeof when.label === "string" && when.label.trim())) return fail("비지 않은 문자열이어야 한다", `[${i}].when.label`)
    const paths = typeof when.paths === "string" ? [when.paths] : when.paths
    if (paths !== undefined && (!Array.isArray(paths) || paths.length === 0 || !paths.every(isNonEmpty))) return fail("비지 않은 glob 문자열이나 그 목록이어야 한다", `[${i}].when.paths`)
    const require = typeof rule.require === "string" ? [rule.require] : rule.require
    if (!Array.isArray(require) || require.length === 0 || !require.every(isNonEmpty)) return fail("비지 않은 체크 이름이나 그 목록이어야 한다", `[${i}].require`)
    rules.push({
      label: typeof when.label === "string" ? when.label : null,
      paths: paths === undefined ? null : (paths as string[]).map((glob) => new RegExp(`^${globPart(glob)}$`)),
      require: [...(require as string[])],
    })
  }
  return ok(rules)
}

// 경로 glob 하나나 그 목록. 비었거나 문자열이 아니면 null 이다
function globsOf(value: unknown): string[] | null {
  const list = typeof value === "string" ? [value] : value
  return Array.isArray(list) && list.length > 0 && list.every(isNonEmpty) ? list : null
}

// 지키려는 경로로 쓸 수 없는 glob 이면 그 까닭. 이런 경로는 어떤 파일과도 맞지 않아 지키려던 경로를 조용히 놓친다
function guardGlobProblem(paths: string[]): string | null {
  // 저장소 최상위에서 시작하지 않는 경로
  if (paths.some((glob) => /^(?:\/|\.\.?\/)/.test(glob))) return "저장소 최상위 기준 경로여야 한다. 앞의 /, ./, ../ 를 뗀다"
  // git 이 주는 파일 이름에는 . 과 .. 조각이 없고 폴더는 / 로 나뉜다
  if (paths.some((glob) => /(?:^|\/)\.\.?(?:\/|$)|\\/.test(glob))) return "경로 조각 ., .. 과 백슬래시는 쓸 수 없다. git 이 보여 주는 파일 경로처럼 / 로 나눠 적는다"
  if (paths.some((glob) => glob !== glob.trim() || glob.startsWith("!") || /\/\/|[{}]/.test(glob)))
    return "앞뒤 공백, 앞의 !, 이어진 //, 중괄호는 쓸 수 없다. 쓸 수 있는 glob 은 **, *, ? 이고 여러 경로는 목록으로 나눠 적는다"
  return null
}

// 폴더 이름만 적어도 그 아래 파일이 모두 맞는다
const guardPath = (glob: string): RegExp => new RegExp(`^${globPart(glob.replace(/\/+$/, ""))}(?:/.*)?$`, "s")

// queue.verification_carry_over 의 값. 기준 브랜치가 PR 과 같은 파일을 바꿨을 때 앞 독립 검증의 통과를 이어 쓰는 조건이다(독립 검증 스펙 DECISION23).
// 끄거나 없으면 null 이다. 라벨은 소문자로 바꿔 둔다. GitHub 의 라벨 이름은 대소문자를 구분하지 않는다
// botOverlap 은 다시 검증할 경로와 라벨의 예외다(DECISION26). bots 는 봇 계정을 `app/<이름>` 꼴로 바꿔 둔 것이다
export type BotOverlap = { paths: RegExp[]; bots: string[] }
export type VerificationCarryOver = { paths: RegExp[]; labels: string[]; withoutBaseMerge?: true; botOverlap?: BotOverlap }
const CARRY_OVER_KEYS = ["enabled", "reverify_paths", "reverify_labels", "without_base_merge", "bot_overlap"]
const BOT_OVERLAP_KEYS = ["paths", "bots"]

const botOverlap: Form<BotOverlap> = (raw) => {
  if (!isObject(raw)) return fail("{ paths, bots } 객체여야 한다", "bot_overlap")
  const extra = Object.keys(raw)
    .filter((name) => !BOT_OVERLAP_KEYS.includes(name))
    .sort()
  if (extra.length > 0) return fail("모르는 키다", `bot_overlap.${extra[0]}`)
  const paths = globsOf(raw.paths)
  if (paths === null) return fail("비지 않은 glob 문자열이나 그 목록이어야 한다", "bot_overlap.paths")
  const problem = guardGlobProblem(paths)
  if (problem) return fail(problem, "bot_overlap.paths")
  const names = globsOf(raw.bots)?.map((name) => name.replace(/^app\//, "").replace(/\[bot\]$/, ""))
  if (!names || names.some((name) => !/^[A-Za-z0-9_-]+$/.test(name))) return fail("봇 계정 이름(app/이름, 이름[bot], 이름)이나 그 목록이어야 한다", "bot_overlap.bots")
  return ok({ paths: paths.map(guardPath), bots: names.map((name) => `app/${name.toLowerCase()}`) })
}

const verificationCarryOver: Form<VerificationCarryOver | null> = (raw) => {
  if (!isObject(raw)) return fail("{ enabled, reverify_paths, reverify_labels?, without_base_merge?, bot_overlap? } 객체여야 한다")
  const extra = Object.keys(raw)
    .filter((name) => !CARRY_OVER_KEYS.includes(name))
    .sort()
  if (extra.length > 0) return fail("모르는 키다", extra[0])
  if (typeof raw.enabled !== "boolean") return fail("true 나 false 여야 한다", "enabled")
  if (raw.without_base_merge !== undefined && typeof raw.without_base_merge !== "boolean") return fail("true 나 false 여야 한다", "without_base_merge")
  const paths = raw.reverify_paths === undefined ? [] : globsOf(raw.reverify_paths)
  if (paths === null) return fail("비지 않은 glob 문자열이나 그 목록이어야 한다", "reverify_paths")
  const problem = guardGlobProblem(paths)
  if (problem) return fail(problem, "reverify_paths")
  const labels = raw.reverify_labels === undefined ? [] : globsOf(raw.reverify_labels)
  if (labels === null) return fail("비지 않은 라벨 이름이나 그 목록이어야 한다", "reverify_labels")
  const bots = raw.bot_overlap === undefined ? null : botOverlap(raw.bot_overlap)
  if (bots && !bots.ok) return bots
  if (!raw.enabled) return ok(null)
  if (paths.length === 0) return fail("켤 때는 다시 검증할 로그인, 결제, 권한 경로를 적어야 한다", "reverify_paths")
  return ok({
    paths: paths.map(guardPath),
    labels: labels.map((label) => label.toLowerCase()),
    ...(raw.without_base_merge === true ? { withoutBaseMerge: true } : {}),
    ...(bots ? { botOverlap: bots.value } : {}),
  })
}

// queue.batch 의 값. 여러 PR 을 한 번의 CI 로 머지하는 묶기의 설정이다(묶음 머지 스펙 REQ3, REQ8). 끄거나 없으면 null 이다.
// 위험 경로를 적지 않은 저장소에서는 켤 수 없다. 끈 값에도 경로의 꼴은 본다
export type BatchSetting = { riskyPaths: RegExp[] }
const BATCH_KEYS = ["enabled", "risky_paths"]

const batch: Form<BatchSetting | null> = (raw) => {
  if (!isObject(raw)) return fail("{ enabled, risky_paths } 객체여야 한다")
  const extra = Object.keys(raw)
    .filter((name) => !BATCH_KEYS.includes(name))
    .sort()
  if (extra.length > 0) return fail("모르는 키다", extra[0])
  if (typeof raw.enabled !== "boolean") return fail("true 나 false 여야 한다", "enabled")
  const paths = raw.risky_paths === undefined ? [] : globsOf(raw.risky_paths)
  if (paths === null) return fail("비지 않은 glob 문자열이나 그 목록이어야 한다", "risky_paths")
  const problem = guardGlobProblem(paths)
  if (problem) return fail(problem, "risky_paths")
  if (!raw.enabled) return ok(null)
  if (paths.length === 0) return fail("켤 때는 묶지 않고 혼자 검사할 로그인, 결제, 권한 경로를 적어야 한다", "risky_paths")
  return ok({ riskyPaths: paths.map(guardPath) })
}

const REFRESH = "refresh"

export const QUEUE = {
  required: { ...computedBy(requiredChecks, "GitHub 브랜치 보호와 규칙의 필수 체크", "머지 전에 통과해야 하는 필수 CI 체크 이름"), readers: { "required-names": requiredNames } },
  verify_merged_when: valued(nonEmptyQueueText, "overlap", "합친 사본 검사를 언제 할지. overlap, code, always"),
  docs_glob: { ...optional(joinedText(","), "문서 PR 도 다른 PR 과 같게 검사한다", "검사 없이 머지할 문서 파일 glob"), readers: { [REFRESH]: strictJoined(",", false) } },
  method: valued(nonEmptyQueueText, "merge", "머지 방식. merge, squash, rebase"),
  up_to_date_when: {
    ...valued<string>(nonEmptyQueueText, "always", "base 최신화를 요구할 때. always, overlap, risky(require_up_to_date 가 true 일 때)"),
    readers: { [REFRESH]: nullAsAbsent(oneOf<UpToDateWhen>(["always", "overlap", "risky"], "always, overlap, risky 중 하나여야 한다")) },
  },
  shared_paths: { ...optional(joinedText("|"), "공용 파일이 없다", "overlap 판정에서 모든 단위가 함께 쓰는 파일의 Python 정규식"), readers: { [REFRESH]: strictJoined("|", true) } },
  shared_groups: optional(sharedGroups, "묶음이 없다", "이름에서 정규식으로 가는 객체. PR 과 base 가 같은 묶음을 바꿨을 때만 겹침이다"),
  unit_prefix: { ...valued(nonEmptyQueueText, "modules/", "overlap 판정에서 폴더 하나를 단위로 보는 경로 접두"), readers: { [REFRESH]: nullAsAbsent(nonEmptyQueueText) } },
  skipped_is_missing: legacy("읽지 않는 옛 키다. 지운다"),
  update_docs_on_overlap: valued(bool, false, "true 면 겹친 문서 PR 에 base 를 합친 뒤 필수 CI 로 확인한다"),
  require_up_to_date: { ...valued(bool, false, "true 면 머지 전에 PR 이 base 최신을 품어야 한다"), readers: { [REFRESH]: nullAsAbsent(bool) } },
  sweep_args: valued(listOfNonEmptyStrings, [] as string[], "머지 뒤 정리(cleanup-sweep)에 넘길 인자 목록"),
  unit_groups: { ...optional(unitGroups(true), "묶지 않는다", "한 단위로 셀 단위 이름의 목록의 목록"), readers: { [REFRESH]: nullAsAbsent(unitGroups(false)) } },
  poll_min_sec: valued(positiveInt, 60, "진행 중인 체크를 다시 보는 첫 간격(초). 두 배씩 늘린다"),
  poll_max_sec: valued(positiveInt, 300, "체크를 다시 보는 간격의 상한(초)"),
  ci_expected_sec: optional(positiveInt, "CI 시간을 가정하지 않는다", "이 저장소의 보통 PR CI 시간(초). 그 시각을 넘겨 자지 않는다"),
  allow_no_checks: valued(bool, false, "true 면 CI 체크가 없는 HEAD 도 체크를 통과로 본다. CI 없는 저장소용"),
  block_skipped_required: valued(bool, false, "true 면 필수 체크가 SKIPPED 로 끝났을 때 통과로 보지 않고 막는다. 끄면 GitHub 브랜치 보호처럼 통과로 본다"),
  required_rules: optional(
    requiredRules,
    "규칙으로 더하는 필수 체크가 없다",
    "라벨과 바뀐 경로 조건(when: {label, paths})이 맞으면 require 의 체크를 필수로 더하는 규칙 목록. 더한 체크는 SKIPPED 도 막는다",
  ),
  verification_carry_over: optional(
    verificationCarryOver,
    "기준 브랜치가 PR 과 같은 파일을 바꾸면 늘 다시 검증한다",
    "기준 브랜치가 같은 파일을 바꿔도 PR 의 변경이 그대로면 앞 독립 검증의 통과를 이어 쓰는 설정",
    {
      fields: {
        enabled: { text: "true 면 이어 쓴다. 켤 때는 reverify_paths 가 꼭 있어야 한다", default: { kind: "none", note: "꼭 적는다" } },
        reverify_paths: { text: "PR 이 고쳤으면 이어 쓰지 않고 다시 검증할 경로 glob 목록. 로그인, 결제, 권한 경로를 적는다", default: { kind: "none", note: "켤 때는 꼭 적는다" } },
        reverify_labels: { text: "PR 에 있으면 이어 쓰지 않고 다시 검증할 라벨 이름 목록", default: { kind: "none", note: "라벨을 보지 않는다" } },
        without_base_merge: {
          text: "true 면 다른 조건을 모두 만족할 때 PR HEAD 의 CI 로 이어 쓴다. queue.require_up_to_date 와 queue.up_to_date_when 이 요구하는 최신화를 먼저 따른다",
          default: { kind: "value", value: false },
        },
        bot_overlap: {
          text: "{paths, bots}. 기준 브랜치에서 겹친 파일이 모두 paths 에 맞고 bots 의 봇이 연 PR 로만 바뀌었으면, reverify_paths 와 reverify_labels 에 맞는 PR 도 이어 쓴다",
          default: { kind: "none", note: "예외를 두지 않는다" },
        },
      },
    },
  ),
  batch: optional(batch, "PR 을 묶지 않는다", "겹치지 않는 PR 여러 개를 한 번의 CI 로 머지하는 묶기의 설정({enabled, risky_paths})", {
    fields: {
      enabled: { text: "true 면 코디네이터가 PR 을 묶을 수 있다. 켤 때는 risky_paths 가 꼭 있어야 한다", default: { kind: "none", note: "꼭 적는다" } },
      risky_paths: { text: "PR 이 고쳤으면 묶지 않고 혼자 검사할 경로 glob 목록. 로그인, 결제, 권한 경로를 적는다", default: { kind: "none", note: "켤 때는 꼭 적는다" } },
    },
  }),
  // 읽는 쪽은 null 을 생략으로 보지만 검사표는 null 을 거절한다. nullNote 가 없어 검사표만 꼴로 거절한다
  auto_merge: valued(bool, DEFAULT_AUTO_MERGE, "true 면 상주 루프가 머지할 수 있는 PR 을 스스로 머지 큐에 건다", { nullIsAbsent: true }),
  auto_review: optional(objectOf('{"trusted_bots": [...]} 나 {"review_checks": [...]} 객체여야 한다'), "리뷰 조건을 보지 않는다", "상주 루프의 자동 머지와 머지 전 검사가 확인할 독립 리뷰 조건", {
    fields: {
      review_checks: { text: "지금 HEAD 에서 success 여야 하는 리뷰 CI 체크 이름 목록", default: { kind: "none", note: "리뷰 체크를 보지 않는다" } },
      review_workflows: { text: "리뷰 체크 이름에서 그 체크를 내는 .github/workflows 파일 이름으로 가는 객체. 판정에는 쓰지 않는다", default: { kind: "none", note: "워크플로를 연결하지 않는다" } },
      skip_authors: {
        text: "리뷰 체크가 SKIPPED 로 끝나도 커밋이 모두 그 봇의 것이면 리뷰 조건을 통과시킬 봇 작성자 목록. 사람 계정은 통과시키지 않는다",
        default: { kind: "none", note: "건너뛴 리뷰 체크를 인정하지 않는다" },
      },
      trusted_bots: { text: "영수증으로 리뷰를 인정할 봇 목록({login, receipt_marker, reviewed_commit, request_comment})", default: { kind: "none", note: "봇 영수증을 보지 않는다" } },
      request_after_sec: { text: "믿는 봇에게 리뷰를 다시 요청하기까지 기다리는 초", default: { kind: "value", value: DEFAULT_REVIEW_REQUEST_AFTER_SEC } },
      gate_request_after_sec: { text: "머지 전 검사가 믿는 봇에게 리뷰를 다시 요청하기까지 기다리는 초", default: { kind: "value", value: DEFAULT_GATE_REVIEW_REQUEST_AFTER_SEC } },
      max_rounds: { text: "믿는 봇 영수증으로 세는 리뷰 회차 상한. 첫 리뷰를 포함한다", default: { kind: "value", value: DEFAULT_REVIEW_MAX_ROUNDS } },
      on_cap: {
        text: "상한과 같은 회차에 새 지적이 있을 때 넘기는 쪽. human 은 사람 판단(--review-cap-ack)을 기다리고, coordinator 는 지적을 고치고 스레드를 해결한 뒤 지금 HEAD 를 가리키는 코디네이터 확인 댓글이 있으면 넘긴다",
        default: { kind: "value", value: DEFAULT_REVIEW_ON_CAP },
      },
    },
  }),
  hold_check: legacy("Draft 로 머지 보류를 판단하므로 읽지 않는다. 지운다"),
  bot_prs: optional(botPrRules, "봇 PR 을 머지 큐에 넣지 않는다", "상주 루프가 머지 큐에 넣을 봇 PR 규칙 목록({author, head, after_min})"),
  integration_tests: optional(integrationRules, "통합 테스트 기록을 보지 않는다", "바뀐 모듈의 통합 테스트 기록을 확인하는 규칙 목록({paths, command, modules})"),
} as const satisfies SectionKeys

// 꼴이 알린 하위 경로를 키 경로에 붙인다. [번호] 로 시작하면 점 없이 붙인다
export function atPath(path: string, at: string | undefined): string {
  if (at === undefined) return path
  return /^\[\d+\]/.test(at) ? `${path}${at}` : `${path}.${at}`
}

// 꼴이 알린 하위 경로의 값. 찾지 못하면 키의 값 전체다
export function valueAt(raw: unknown, at: string | undefined): unknown {
  if (at === undefined) return raw
  if (isObject(raw) && Object.hasOwn(raw, at)) return raw[at]
  // 객체 안의 객체(wait_events 의 <이름>.command 같은 것)
  const dot = at.indexOf(".")
  if (isObject(raw) && dot > 0 && !at.startsWith("[") && Object.hasOwn(raw, at.slice(0, dot))) return valueAt(raw[at.slice(0, dot)], at.slice(dot + 1))
  const match = /^\[(\d+)\](?:\.(.+))?$/.exec(at)
  if (!match || !Array.isArray(raw)) return raw
  const item = raw[Number(match[1])]
  return match[2] !== undefined && isObject(item) && Object.hasOwn(item, match[2]) ? item[match[2]] : item
}

// 목록의 항목마다 받을 수 있는 값인지 본다. 틀린 항목을 at 으로 알린다
function listWhere(accept: (item: unknown) => boolean, reason: string): Form<string[]> {
  return (raw) => {
    if (!Array.isArray(raw)) return fail("문자열 목록이어야 한다")
    const bad = raw.findIndex((item) => !accept(item))
    return bad < 0 ? ok([...raw]) : fail(reason, `[${bad}]`)
  }
}

// 읽는 곳: hooks/lib/approval-config.ts(Bash 훅 hooks/block-unapproved.ts). 머신 설정의 approval 절도 같은 키와 꼴을 쓰고, 두 설정의 목록을 합친다
export const APPROVAL = {
  commands: valued(
    listWhere((item) => shapeWords(item) !== null, "명령과 하위 명령을 공백 하나로 이은 글이어야 한다"),
    [] as string[],
    "사용자 승인 기록이 있어야 실행할 명령의 꼴 목록. 기록 없이 부르면 Bash 훅이 막는다",
  ),
  skip_options: valued(listWhere(isOptionName, "- 로 시작하는 옵션 이름이어야 한다"), [] as string[], `있으면 승인 없이 통과시킬 옵션 목록. ${DEFAULT_SKIP_OPTIONS.join(", ")} 에 더한다`),
} as const satisfies SectionKeys

// 모든 절의 표다. core/config.ts 의 SECTIONS 와 같은 절을 갖는다(config-zone.spec.ts 가 본다)
export const CONFIG_KEYS = {
  queue: QUEUE,
  board: BOARD,
  finish: FINISH,
  cleanup: CLEANUP,
  heavy: HEAVY,
  remote: REMOTE,
  adr: ADR,
  contracts: CONTRACTS,
  migrations: MIGRATIONS,
  docker: DOCKER,
  test_times: TEST_TIMES,
  hooks: HOOKS,
  pipeline: PIPELINE,
  plugin: PLUGIN,
  review: REVIEW,
  feedback: FEEDBACK,
  routing: ROUTING,
  worker: WORKER,
  issues: ISSUES,
  distribute: DISTRIBUTE,
  knowledge: KNOWLEDGE,
  cloud: CLOUD,
  approval: APPROVAL,
} as const satisfies Readonly<Record<string, SectionKeys>>

// 키의 설명과 기본값. 검사표의 docOf 와 show --all 이 쓰는 꼴이다
export function keyDocOf(def: KeyDef<any, any>): KeyDoc {
  return {
    text: def.text,
    default: def.default,
    ...(def.status === undefined ? {} : { status: def.status }),
    ...(def.fields === undefined ? {} : { fields: def.fields }),
    ...(def.nullNote === undefined ? {} : { nullNote: def.nullNote }),
  }
}
