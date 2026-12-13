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

// 옮긴 절만 더한다. 옮기지 않은 절은 core/config.ts 의 section 과 <절>_KEYS 로 읽는다
export const CONFIG_KEYS = { pipeline: PIPELINE } as const satisfies Readonly<Record<string, SectionKeys>>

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
