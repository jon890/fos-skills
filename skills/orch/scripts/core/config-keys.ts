// 설정 키 정의 표. 옮긴 절의 키마다 값 꼴, null 처리, 기본값, 설명을 한 곳에 둔다(ADR-045, docs/features/config-zone/design.md).
//
// 이 표가 원본이고 나머지는 여기서 만든다.
//   - 명령은 core/config-zone.ts 의 readKeys 로 자기가 읽는 키만 받는다. 생략한 키에는 이 표의 기본값이 채워진다
//   - core/config.ts 의 <절>_KEYS(아는 키 목록)는 Object.keys(표) 다. 키 순서는 `orch config show --all` 의 행 순서다
//   - 검사표(core/config-schema.ts)는 fromKeys 로 이 표의 꼴을 먼저 돌리고 값 범위 같은 엄격한 zod 검사만 더한다
// 키를 더할 때는 이 표와 검사표의 fromKeys 두 번째 인자(엄격한 검사가 없으면 null 한 줄)만 고친다.
//
// 값 꼴은 그 키를 읽는 명령이 지금 거절하는 값만 거절한다. 던지지 않고 결과를 돌려준다. 던지는 일은 타입 구역이 한다.
// nullIsAbsent 가 true 면 null 을 생략과 같게 보고 기본값을 채운다. false 면 null 도 꼴이 판정한다(지금 거절한다).
// 설명과 기본값 설명은 show --all 출력이라 글자를 바꾸면 출력이 달라진다.
//
// core 경계: 아무것도 불러오지 않는 core 모듈(json.ts, regexp.ts)만 import 한다. config.ts 를 불러오면 순환이라 절 이름을 글자로 쓴다.
// zod 는 불러오지 않는다. 의존 설치가 실패한 머신에서도 설정을 읽는 명령이 돈다(스펙 REQ3).

import { isObject } from './json.ts'
import { pyRegExp } from './regexp.ts'

export type DefaultInfo = { kind: 'value'; value: unknown } | { kind: 'none'; note: string } | { kind: 'computed'; note: string }
export type FieldDoc = { text: string; default: DefaultInfo }
export type KeyDoc = { text: string; default: DefaultInfo; status?: 'legacy'; fields?: Readonly<Record<string, FieldDoc>>; nullNote?: string }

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
  status?: 'legacy'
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

function base(options: Options): Pick<KeyDef, 'nullIsAbsent' | 'nullNote' | 'fields'> {
  return {
    nullIsAbsent: options.nullIsAbsent ?? false,
    ...(options.nullNote === undefined ? {} : { nullNote: options.nullNote }),
    ...(options.fields === undefined ? {} : { fields: options.fields }),
  }
}

// 생략하면 fallback 을 쓰는 키
export function valued<T>(form: Form<T>, fallback: T, text: string, options: Options = {}): KeyDef<T, T> {
  return { form, default: { kind: 'value', value: copy(fallback) }, text, ...base(options), fill: (value) => (value === undefined ? copy(fallback) : value) }
}

// 생략하면 기본 동작 자체가 없는 키. note 가 생략했을 때의 동작이다
export function optional<T>(form: Form<T>, note: string, text: string, options: Options = {}): KeyDef<T, T | undefined> {
  return { form, default: { kind: 'none', note }, text, ...base(options), fill: (value) => value }
}

// 생략하면 저장소 정보나 실행 환경으로 정해지는 키. note 가 정하는 규칙이다
export function computedBy<T>(form: Form<T>, note: string, text: string, options: Options = {}): KeyDef<T, T | undefined> {
  return { form, default: { kind: 'computed', note }, text, ...base(options), fill: (value) => value }
}

// 읽지 않는 옛 키(스펙 DECISION8). 무엇이든 받고 값은 쓰지 않는다. 엄격한 검사는 검사표가 따로 둘 수 있다
export function legacy(text: string): KeyDef<unknown, undefined> {
  return { form: anything, nullIsAbsent: false, default: { kind: 'none', note: '읽지 않는다' }, text, status: 'legacy', fill: () => undefined }
}

// ---- 값 꼴 ----------------------------------------------------------------------------------------------------

const isNumber = (raw: unknown): raw is number => typeof raw === 'number' && Number.isFinite(raw)
const isNonEmpty = (raw: unknown): raw is string => typeof raw === 'string' && raw !== ''

export const anything: Form<unknown> = (raw) => ok(raw)

export const positiveNumber: Form<number> = (raw) => (isNumber(raw) && raw > 0 ? ok(raw) : fail('양수여야 한다'))

export const nonNegativeNumber: Form<number> = (raw) => (isNumber(raw) && raw >= 0 ? ok(raw) : fail('0 이상의 수여야 한다'))

export const nonNegativeInt: Form<number> = (raw) => (typeof raw === 'number' && Number.isInteger(raw) && raw >= 0 ? ok(raw) : fail('0 이상의 정수여야 한다'))

export const bool: Form<boolean> = (raw) => (typeof raw === 'boolean' ? ok(raw) : fail('true 나 false 여야 한다'))

// 빈 글자가 없는 문자열 목록. 빈 목록은 받는다
export const listOfNonEmptyStrings: Form<string[]> = (raw) =>
  Array.isArray(raw) && raw.every(isNonEmpty) ? ok([...raw]) : fail('빈 값이 없는 문자열 목록이어야 한다')

// 위와 같고 공백만 있는 글자도 거절한다
export const listOfTrimmedStrings: Form<string[]> = (raw) =>
  Array.isArray(raw) && raw.every((item) => typeof item === 'string' && item.trim() !== '') ? ok([...raw]) : fail('빈 값이 없는 문자열 목록이어야 한다')

export const positiveInt: Form<number> = (raw) => (typeof raw === 'number' && Number.isInteger(raw) && raw > 0 ? ok(raw) : fail('양의 정수여야 한다'))

// 문자열. 이유 글은 읽는 쪽의 뜻을 담는다(bash 명령 같은 것)
export function text(reason: string): Form<string> {
  return (raw) => (typeof raw === 'string' ? ok(raw) : fail(reason))
}

// 객체(배열과 null 제외). 하위 키는 읽는 쪽이 판정한다
export function objectOf(reason: string): Form<Record<string, unknown>> {
  return (raw) => (isObject(raw) ? ok({ ...raw }) : fail(reason))
}

// 앞뒤 공백을 지운 비지 않은 문자열
export const trimmedText: Form<string> = (raw) => (typeof raw === 'string' && raw.trim() !== '' ? ok(raw.trim()) : fail('비지 않은 문자열이어야 한다'))

// 빈 글자가 없는 비지 않은 문자열 목록
export const nonEmptyStringList: Form<string[]> = (raw) =>
  Array.isArray(raw) && raw.length > 0 && raw.every(isNonEmpty) ? ok([...raw]) : fail('빈 값이 없는 비지 않은 문자열 목록이어야 한다')

// 늘 통과한다. 목록이 아니면 빈 목록이고 문자열이 아닌 항목은 뺀다
export const stringItems: Form<string[]> = (raw) => ok(Array.isArray(raw) ? raw.filter((item): item is string => typeof item === 'string') : [])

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

// routing.review_sources 의 항목. 읽는 쪽은 lib/routing-log.ts 의 reviewSources 다
export type ReviewSourceConfig = { author: string; kind?: 'table' | 'badges'; pattern?: string; size_pattern?: string; clean_pattern?: string }

export const reviewSourceList: Form<ReviewSourceConfig[]> = (raw) => {
  if (!Array.isArray(raw)) return fail('목록이어야 한다')
  for (const item of raw) {
    if (!isObject(item) || typeof item.author !== 'string' || !item.author || !['table', 'badges', undefined].includes(item.kind as string | undefined) ||
      ['pattern', 'size_pattern', 'clean_pattern'].some((key) => item[key] !== undefined && typeof item[key] !== 'string')) {
      return fail('{author, kind, pattern, size_pattern, clean_pattern} 항목의 목록이어야 한다')
    }
  }
  return ok(raw.map((item) => ({ ...item }) as ReviewSourceConfig))
}

// 비지 않은 문자열이나 그 목록을 glue 로 이어 파이썬 정규식으로 컴파일한다. 값은 컴파일한 정규식이다
export function regexpSourceList(glue: string): Form<RegExp> {
  return (raw) => {
    let source: string
    if (isNonEmpty(raw)) source = raw
    else if (Array.isArray(raw) && raw.length > 0 && raw.every(isNonEmpty)) source = raw.join(glue)
    else return fail('비지 않은 문자열이나 그 목록이어야 한다')
    try {
      return ok(pyRegExp(source))
    } catch (e) {
      return fail(`정규식으로 읽혀야 한다(${(e as Error).message})`)
    }
  }
}

// ---- 기본값 상수 ---------------------------------------------------------------------------------------------
// 지금 이름(core/loop.ts, core/movement.ts, lib/notice-digest.ts, lib/stall-retry.ts, loop/steps/context.ts)은 이 값을 다시 내보낸다

export const DEFAULT_TICK_SEC = 300
export const DEFAULT_DIGEST_SEC = 1800
// 요청 받음 스펙 DECISION10 의 30분
export const DEFAULT_REQUEST_ACK_SEC = 1800
export const DEFAULT_STALL_ERROR_RETRIES = 3
export const DEFAULT_IDLE_MIN = 30
export const DEFAULT_REFRESH_SLOTS = 0

// pipeline.stall_ticks 의 키. loop/steps/shared.ts 의 StallState 와 같다(core 는 loop 를 import 하지 못한다)
export type StallTickState = 'error' | 'idle'

// pipeline.stall_ticks 의 기본값(stalls.ts 머리 주석의 「멈춤 확인」). idle 은 백그라운드 에이전트를 기다리는 정상 화면과 구분되지 않아 끈다
export const DEFAULT_STALL_TICKS: Readonly<Record<StallTickState, number>> = Object.freeze({ error: 2, idle: 0 })

// {"error": 0 이상의 정수, "idle": 0 이상의 정수}. 빠진 하위 키는 기본값으로 채운다. 모르는 하위 키는 이름 순 첫 키를 알린다
export const stallTicksForm: Form<Record<StallTickState, number>> = (raw) => {
  if (!isObject(raw)) return fail('{"error": 틱 수, "idle": 틱 수} 객체여야 한다')
  const unknown = Object.keys(raw).filter((key) => !Object.hasOwn(DEFAULT_STALL_TICKS, key)).sort()
  if (unknown.length > 0) return fail('모르는 키다', unknown[0])
  const ticks = { ...DEFAULT_STALL_TICKS }
  for (const key of Object.keys(DEFAULT_STALL_TICKS) as StallTickState[]) {
    const n = raw[key]
    if (n === undefined) continue
    if (typeof n !== 'number' || !Number.isInteger(n) || n < 0) return fail('0 이상의 정수여야 한다', key)
    ticks[key] = n
  }
  return ok(ticks)
}

// ---- pipeline 절 -------------------------------------------------------------------------------------------
// docs/data-schema.md 「config.json 에 더하는 절」 표의 pipeline 행이다. 읽는 곳과 null 기준은 design.md 「pipeline 절을 읽는 곳의 지금 기준」 이 소유한다.

const UNREAD = '읽는 코드가 없다. 지워도 동작이 같다'
const ABSENT = { nullIsAbsent: true }

export const PIPELINE = {
  enabled: legacy(UNREAD),
  tick_sec: valued(positiveNumber, DEFAULT_TICK_SEC, '상주 루프의 틱 간격(초)', ABSENT),
  slow_sec: optional(positiveNumber, '느린 단계도 틱마다 함께 돈다', '느린 단계(보드 동기화, 정리)를 따로 도는 주기(초)', ABSENT),
  digest_sec: valued(positiveNumber, DEFAULT_DIGEST_SEC, '안내성 루프 알림을 DIGEST 하나로 모아 보내는 주기(초)', ABSENT),
  request_ack_sec: valued(positiveNumber, DEFAULT_REQUEST_ACK_SEC, '받은 요청에 답이 없을 때 보낸 쪽에 알리기까지의 시간(초)', ABSENT),
  // 읽는 lib/main-coordinator.ts 의 coveredRepos 는 설정 오류를 내지 않고 틀린 항목만 빼므로 readKeys 로 읽지 않는다(표 밖 읽기).
  // 그래서 꼴은 무엇이든 받고, 비지 않은 문자열 목록인지는 검사표만 본다
  main_repos: valued(anything, [] as unknown, '이 저장소의 메인이 함께 맡는 다른 저장소 경로 목록. 그 저장소에 메인이 없으면 이 메인이 요청을 받는다', ABSENT),
  ready_slots: legacy('폐기된 draft CI 슬롯 키다. 지운다'),
  docs_merge: legacy(UNREAD),
  after_queue_interval_sec: legacy(UNREAD),
  ci_missing_after_sec: legacy(UNREAD),
  update_behind_drafts: legacy(UNREAD),
  authors: computedBy(listOfNonEmptyStrings, 'gh 의 현재 사용자', '"내 PR" 로 볼 작성자 목록'),
  watch_authors: optional(listOfTrimmedStrings, '외부 PR 을 감시하지 않는다', '상주 루프가 새 커밋과 작성자 답글을 알릴 외부 PR 작성자 목록. "*" 는 내 PR 이 아닌 모든 사람이다'),
  stall_ticks: valued(stallTicksForm, { ...DEFAULT_STALL_TICKS }, '같은 멈춤 화면을 몇 틱 보면 worker-stalled 를 낼지. 0 이면 그 상태를 보지 않는다', {
    fields: {
      error: { text: '모델 오류로 멈춘 화면', default: { kind: 'value', value: DEFAULT_STALL_TICKS.error } },
      idle: { text: '입력을 기다리는 화면', default: { kind: 'value', value: DEFAULT_STALL_TICKS.idle } },
    },
  }),
  stall_error_retries: valued(nonNegativeInt, DEFAULT_STALL_ERROR_RETRIES, 'worker-stalled 핸들러가 없을 때 오류로 멈춘 worker 에게 "계속 진행해" 를 보내는 최대 횟수', ABSENT),
  idle_min: valued(nonNegativeNumber, DEFAULT_IDLE_MIN, '워크트리와 화면이 이 분 넘게 그대로면 멈춘 worker 로 본다. 0 이면 보지 않는다', ABSENT),
  idle_exited: valued(bool, true, '프로세스가 끝난 열린 dispatch 를 멈춘 worker 로 볼지', ABSENT),
  refresh_slots: valued(nonNegativeInt, DEFAULT_REFRESH_SLOTS, '머지 차례 전에 뒤처진 PR 에 base 를 미리 합치는 최신화의 동시 상한. 0 이면 끈다', ABSENT),
  refresh_worker_paths: optional(regexpSourceList('|'), '모두 update-branch 로 합친다', '최신화 때 이 정규식에 맞는 파일은 update-branch 대신 worker 에게 합치기를 보낸다'),
} as const satisfies SectionKeys

// ---- 읽는 곳이 하나인 작은 절 --------------------------------------------------------------------------------
// 키마다 읽는 곳과 지금 거절하는 값을 꼴에 옮겼다. 「표 밖 읽기」 는 설정 오류를 내지 않는 읽기라 readKeys 로 읽지 않는다.
// 그 키의 꼴은 무엇이든 받고, 엄격한 판정은 검사표의 zod 만 한다(design.md 「명령마다 다른 너그러운 읽기」)

export const DEFAULT_KNOWLEDGE_SEARCH_TIMEOUT_SEC = 20
export const DEFAULT_KNOWLEDGE_STALE_DAYS = 365

// 읽는 곳: loop/lifecycle.ts 의 checkPluginUpdates
export const PLUGIN = {
  auto_update: valued(bool, true, '상주 루프가 fos-skills 새 버전을 확인하고 이 머신의 설치본을 갱신할지'),
} as const satisfies SectionKeys

// 읽는 곳: worker/launch-worker.ts 의 prepareReview
export const REVIEW = {
  prepare: optional(text('bash 명령 문자열이어야 한다'), '준비하지 않는다', '리뷰 worker 의 워크트리에서 한 번 돌릴 생성물 준비 명령'),
} as const satisfies SectionKeys

// 표 밖 읽기: doctor/orch-doctor.ts 가 원본 값을 isFeedbackReviewer 로만 보고, 틀리면 맡기지 않은 것으로 센다
export const FEEDBACK = {
  reviewer: optional(anything, '판정자를 정하지 않는다', '스킬 개선 후보의 판정을 맡는 이름'),
} as const satisfies SectionKeys

// 읽는 곳: commit_check 는 worker/launch-worker.ts, readonly_tools 는 lib/step-checks.ts, require_frontmatter 는 spec/spec-lint.ts.
// readonly_tools 와 require_frontmatter 는 틀린 값을 설정 오류로 막지 않는다
export const WORKER = {
  commit_check: valued(bool, true, 'worker 워크트리에 커밋 검사 훅(한국어, 비공개 낱말)을 걸지'),
  readonly_tools: valued(stringItems, [] as string[], 'worker 가 읽기 전용 호출만 직접 할 수 있는 도구 이름 목록'),
  // 교대를 없애며 읽지 않는 옛 키다. 값이 남아 있으면 launch-worker 의 decideSettings 가 지우라고 한 줄 알린다(worker-model-choice 스펙 REQ6)
  prefer_provider: legacy('교대가 없어져 읽지 않는 옛 키다. 지운다'),
  require_frontmatter: valued(trueOnly, false, 'true 면 처음 띄우는 지시서에 YAML 프론트매터를 요구한다. 이미 띄운 기록이 있는 줄 형식 지시서는 경고만 낸다'),
} as const satisfies SectionKeys

// 읽는 곳: lib/events.ts 의 timeoutSec. 표는 객체인지만 보고, 모르는 이벤트와 그 이벤트의 값은 읽는 쪽이 configError 로 판정한다.
// 표에서 모르는 이벤트를 막으면 검사표가 zod 의 unknown 문제 대신 value 문제를 내기 때문이다
export const HOOKS = {
  timeouts: computedBy(objectOf('이벤트 이름에서 초로 가는 객체여야 한다'), '이벤트마다 120초. before-merge, verify-merged, after-queue, after-deploy 는 1800초', '이벤트 이름에서 핸들러 시간 제한(초)으로 가는 객체'),
} as const satisfies SectionKeys

// 읽는 곳: lib/knowledge.ts 의 configuredLayers, knowledgeSettings. 모두 틀린 값을 설정 오류로 막지 않는다.
// layers 는 틀리면 읽는 쪽이 경고 한 줄을 내므로 원본 값을 넘긴다
export const KNOWLEDGE = {
  repo: optional(orAbsent(trimmedText), '지식 후보는 모으기만 하고 넘기지 않는다', '맥락 문서 저장소의 경로나 이름. orch request send --to 와 같은 값이다'),
  layers: optional(anything, '층 값을 검사하지 않는다', '지식 후보에 적을 수 있는 층 이름 목록'),
  search: optional(orAbsent(nonEmptyStringList), '모든 후보가 겹침 확인 못 함이다', '겹침 검색 argv. 맨 뒤에 주제를 붙여 맥락 문서 저장소 주 checkout 에서 부른다. 출력 한 줄은 `<층>/<파일>\\t<마지막 확인 날짜 또는 ->` 다'),
  search_timeout_sec: valued(orAbsent(positiveInt), DEFAULT_KNOWLEDGE_SEARCH_TIMEOUT_SEC, '겹침 검색 한 번의 시간 한도(초)'),
  stale_days: valued(orAbsent(positiveInt), DEFAULT_KNOWLEDGE_STALE_DAYS, '겹침 검색에 걸린 쪽의 마지막 확인이 이 날수보다 오래면 묶음 단계가 고침 후보를 만든다'),
} as const satisfies SectionKeys

// 읽는 곳: lib/routing-log.ts 의 reviewSources. 옛 키 셋은 참인 값만 String() 으로 읽고, review_sources 는 null 이면 빈 목록이다
export const ROUTING = {
  review_author: optional(anything, '첫 리뷰와 크기 등급을 기록하지 않는다', '첫 자동 리뷰를 남기는 GitHub 계정'),
  review_pattern: computedBy(anything, 'P1~P5 머리의 Markdown 표를 읽는 내장 정규식', '첫 자동 리뷰 본문에서 P1~P5 지적 수를 읽는 JS 정규식'),
  size_pattern: optional(anything, '등급을 읽지 않는다', '리뷰 본문에서 크기 등급을 읽는 JS 정규식'),
  review_sources: optional(reviewSourceList, 'review_author 만 읽는다', '첫 리뷰를 읽을 출처 목록({author, kind, pattern, size_pattern, clean_pattern})', ABSENT),
  usage_boost: legacy('읽지 않는 옛 키다. 지운다'),
} as const satisfies SectionKeys

// 표 밖 읽기: lib/issues.ts 의 issuesConfig 는 설정 오류면 꺼짐으로 보고 절의 모르는 키를 보지 않는다(docs/features/issue-tracking/design.md 의 "저장소 설정")
export const ISSUES = {
  enabled: valued(anything, false as unknown, 'true 면 이 저장소의 새 보드 항목 중 scope 가 정한 항목에 GitHub 이슈를 만든다'),
  scope: valued(anything, 'feature' as unknown, '이슈를 자동으로 만드는 범위. feature 는 기능 항목, all 은 모든 새 작업 항목'),
  link_from_task: valued(anything, false as unknown, 'true 면 업무에 적힌 같은 저장소의 이슈를 연결하고 완료 시 닫는다'),
  project: optional(anything, 'Project 에 넣지 않는다', '새 이슈를 넣을 GitHub Project. <owner>/<번호>'),
} as const satisfies SectionKeys

// 표 밖 읽기: core/distribute.ts 의 repoDistribute 는 던지지 않고 문제 목록을 돌려준다(docs/features/instance-distribution/design.md 의 「분배 설정」).
// 인스턴스의 상한과 대기 시간은 머신 설정이 둔다
export const DISTRIBUTE = {
  enabled: valued(anything, false as unknown, 'true 면 이 맥에서 오래 기다린 기능을 다른 인스턴스로 넘긴다'),
  instances: optional(anything, '머신 설정의 인스턴스를 그 순서대로 쓴다', '넘길 인스턴스 id 와 순서. 머신 설정 distribute.instances 의 id 다'),
} as const satisfies SectionKeys

// 옮긴 절만 더한다. 옮기지 않은 절은 core/config.ts 의 section 과 <절>_KEYS 로 읽는다
export const CONFIG_KEYS = {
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
