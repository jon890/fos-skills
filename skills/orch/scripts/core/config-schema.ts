// 설정 파일(<orch 루트>/config.json)의 키 검사표. 아는 키마다 값 검사를 두고, 파일 전체의 문제를 모은다.
//
// 부르는 곳은 orch doctor 의 설정 검사(doctor/orch-doctor.ts), `orch config`(config/orch-config.ts), 설정 초기화(core/init.ts, lib/init-apply.ts)와 참고 파일(lib/config-reference.ts)이다.
// zod 는 이 파일만 import 한다(docs/features/orch-config-cli/design.md 「zod 와 의존 설치」). 그래서 의존 설치가 실패한 머신에서도
// 다른 명령은 돈다. 이 파일은 파일을 읽지 않고 오류를 던지지 않는다. 틀린 곳은 모두 Problem 으로 돌려준다.
//
// 기준: 「그 키를 읽는 모든 곳이 오류 없이 뜻대로 쓰는 값」. 키별 기준과 근거는 design.md 「키별 검사 기준」 이 소유한다.
//   읽는 쪽이 조용히 무시하거나 뜻과 다르게 도는 값(0 이하의 대기 시간, Node 타이머 상한 초과)도 받지 않는다.
//   읽는 쪽과 어긋나지 않는지는 skills/orch/tests/config-schema-readers.spec.ts 가 본다.
//   옮긴 절(core/config-keys.ts 의 CONFIG_KEYS)은 fromKeys 로 키 정의 표의 값 꼴을 먼저 돌리고 엄격한 검사만 더한다.
//   그 절의 키, 설명, 기본값은 표가 갖는다(docs/features/config-zone/design.md 「검사표와의 관계」).
//
// 내보내는 것
//   Problem          { path, reason, kind }. kind 는 structure(최상위·절의 꼴), unknown(모르는 절·키·이름), removed(옛 설정 칸),
//                    value(키별 검사), pair(짝 규칙)다
//   KEYS             절에서 키에서 검사로. 검사는 zod 스키마이거나 기존 core 판정이다
//   PAIRS            절마다 짝 규칙. 키 하나라도 자기 검사에서 틀렸으면 그 규칙은 건너뛴다
//   problems(raw)    파일 전체의 문제. 차례는 최상위, 절 이름, 절의 꼴, 옛 칸, 모르는 키, 키별 검사, 짝 규칙이다.
//                    키와 규칙은 서로 독립으로 돈다(한 키가 틀려도 다른 키와 규칙은 돈다)
//   knownPath(names) 경로가 아는 이름인지. known, unknown, removed
//   RESTART_KEYS     바꾸면 상주 루프를 다시 띄워야 반영되는 키
//   docOf, activeKeys 키의 설명과 기본값(아래 「키 설명과 기본값」). show --all 과 참고 파일이 읽는다
//
// 거절 이유는 zod 의 한국어 로케일(z.locales.ko())을 파싱마다 넘겨 만든다. 전역 z.config 는 부르지 않는다.
//
// core 경계: core 안의 상대 모듈, node:path, node:crypto 와 이 파일의 zod 만 import 한다(skills/orch/tests/core-boundary.spec.ts).

import * as z from 'zod'
import { taskAdapterOf } from './task-adapters.ts'
import { autoMergeConfig, DEFAULT_AUTO_MERGE, DEFAULT_BLOCKED_AFTER_SEC, DEFAULT_GATE_REVIEW_REQUEST_AFTER_SEC, DEFAULT_REVIEW_MAX_ROUNDS, DEFAULT_REVIEW_ON_CAP, DEFAULT_REVIEW_REQUEST_AFTER_SEC, LEGACY_REVIEW_KEYS, REVIEW_CONFIG_KEYS } from './auto-merge.ts'
import { autoAdvanceOf } from './auto-advance.ts'
import { botPrRules } from './bot-prs.ts'
import { DEFAULT_WAIT_EVENT_TIMEOUT_SEC, waitEventsOf } from './wait-events.ts'
import {
  DOCKER_KEYS,
  HEAVY_KEYS,
  HOOK_EVENT_NAMES,
  holdCheckOf,
  isFeedbackReviewer,
  MIGRATIONS_KEYS,
  REMOVED_CONFIG_KEYS,
  REMOVED_SECTIONS,
  REMOTE_KEYS,
  RETIRED_DRAFT_CI_EVENTS,
  SECTIONS,
  SWEEP_RETENTION_DAYS,
  TEST_TIMES_KEYS,
} from './config.ts'
import type { Config, Section } from './config.ts'
import { keyDocOf, PIPELINE } from './config-keys.ts'
import type { DefaultInfo, FieldDoc, Form, KeyDef, KeyDoc, SectionKeys } from './config-keys.ts'
import { contractSettings } from './contracts.ts'
import { DEFAULT_KEEP, dockerRules } from './docker.ts'
import { compileHeavy } from './heavy.ts'
import { integrationRules } from './integration-evidence.ts'
import { isObject } from './json.ts'
import { boardSettingsFromConfig, DEFAULT_DONE_AFTER, DEFAULT_STEP_LINES } from './milestones.ts'
import { groupMap } from './overlap.ts'
import { joined, sharedGroupsOf } from './refresh.ts'
import { pyRegExp } from './regexp.ts'
import { adrDirs } from './reservations.ts'
import { REMOTE_SLOTS_DEFAULT, remoteSettings } from './remote.ts'
import { DEFAULT_TEST_TIMES, testTimesSettings } from './test-times.ts'

export type ProblemKind = 'structure' | 'unknown' | 'removed' | 'value' | 'pair'
export type Problem = { path: string; reason: string; kind: ProblemKind }

// forms 는 키 정의 표(config-keys.ts)에서 온 꼴이다. 있으면 zod 보다 먼저 돌린다(fromKeys)
export type Check =
  | { kind: 'zod'; schema: z.ZodType; doc: KeyDoc; forms?: TableForms }
  | { kind: 'core'; check: (value: unknown) => Problem[]; names?: readonly string[] | 'free'; doc: KeyDoc }

// 표의 공통 꼴과 명령별 꼴. passNull 이면 null 을 꼴과 zod 없이 통과시킨다
type TableForms = { path: string; list: readonly Form<unknown>[]; passNull: boolean }

export type Pair = { keys: readonly string[]; check: (body: Record<string, unknown>) => string | null }

// Node 타이머의 최대 지연(초). 넘으면 1ms 로 바뀐다
export const TIMER_MAX_SEC = 2147483

// 바꾸면 상주 루프를 다시 띄워야 반영되는 키
export const RESTART_KEYS: readonly string[] = ['board.task', 'pipeline.tick_sec', 'pipeline.slow_sec', 'finish.run', 'finish.specs_dir']

const KO = { error: z.locales.ko().localeError }

// ---- 값 조각 ---------------------------------------------------------------------------------------------

const isString = (value: unknown): value is string => typeof value === 'string'
const isNonEmpty = (value: unknown): value is string => typeof value === 'string' && value !== ''
const isNonEmptyList = (value: unknown): value is string[] => Array.isArray(value) && value.length > 0 && value.every(isNonEmpty)

// 읽는 쪽이 받는 꼴을 직접 적는 검사. zod 의 이유 문구로는 뜻이 안 닿는 꼴(문자열이나 목록, 정규식)에 쓴다
function leaf(accept: (value: unknown) => boolean, message: string): z.ZodType {
  return z.unknown().refine(accept, { error: message })
}

function validRegExp(source: string): string | null {
  try {
    pyRegExp(source)
    return null
  } catch (e) {
    return (e as Error).message
  }
}

function groupCountOf(source: RegExp): number {
  return (new RegExp(`(?:${source.source})|`).exec('') as RegExpExecArray).length - 1
}

// 비지 않은 문자열이나 비지 않은 문자열만 든 비지 않은 목록. 목록은 glue 로 이어 정규식으로 읽는 키가 있다
const stringOrList = (name: string) => leaf((value) => isNonEmpty(value) || isNonEmptyList(value), `${name} 는 비지 않은 문자열이나 그 목록이어야 한다`)

// 문자열이나 목록을 glue 로 이어 파이썬 정규식으로 읽을 수 있는 값
function regexpSource(name: string, glue: string) {
  return leaf((value) => {
    if (!(isNonEmpty(value) || isNonEmptyList(value))) return false
    return validRegExp(joined(value, name, glue)) === null
  }, `${name} 는 비지 않은 문자열이나 그 목록이고 정규식으로 읽혀야 한다`)
}

const timer = z.number().positive().max(TIMER_MAX_SEC)
const wholeSec = z.number().int().min(1).max(TIMER_MAX_SEC)
const bool = z.boolean()
const text = z.string()
const textOrNull = z.string().nullable()
const nonEmptyText = z.string().min(1)
const stringList = z.array(nonEmptyText)

// 수나 Number() 가 읽는 문자열. null 은 「없음」 이다
function numberLike(name: string, min: 'positive' | 'nonnegative', max?: number): z.ZodType {
  const ok = (n: number) => Number.isFinite(n) && (min === 'positive' ? n > 0 : n >= 0) && (max === undefined || n <= max)
  const word = min === 'positive' ? '양수' : '0 이상의 수'
  return leaf((value) => {
    if (value === null) return true
    if (typeof value === 'number') return ok(value)
    return typeof value === 'string' && value.trim() !== '' && ok(Number(value))
  }, `${name} 는 null 이거나 ${word}(수 그대로나 그렇게 읽히는 문자열)여야 한다${max === undefined ? '' : `. ${max} 이하`}`)
}

// 캡처 묶음이 minGroups 개 이상인 정규식. finish 의 업무 번호 정규식은 파이썬 꼴(pyRegExp)이고 null 과 빈 문자열이 「없음」 이다.
// routing 의 정규식은 JS 정규식(m 플래그)이다
function capturePattern(name: string, minGroups: number, mode: 'py-or-none' | 'js'): z.ZodType {
  return leaf((value) => {
    if (mode === 'py-or-none' && (value === null || value === '')) return true
    if (typeof value !== 'string' || value === '') return false
    try {
      return groupCountOf(mode === 'js' ? new RegExp(value, 'm') : pyRegExp(value)) >= minGroups
    } catch {
      return false
    }
  }, `${name} 는 정규식이어야 하고 캡처 묶음이 ${minGroups}개 이상이어야 한다${mode === 'py-or-none' ? '(null 이나 빈 문자열은 쓰지 않는다는 뜻이다)' : ''}`)
}

// ---- 키 설명과 기본값 ---------------------------------------------------------------------------------------
//
// 키마다 설명과 기본값을 검사와 함께 둔다. `orch config show --all` 과 참고 파일(lib/config-reference.ts)이 이 값을 읽는다.
// 기본값은 그 키를 읽는 core 모듈의 이름 붙은 상수를 쓴다. core 밖(lib, 명령)이 읽는 키는 core 경계 때문에 import 하지 못해
// 값을 여기 적고, skills/orch/tests/config-defaults.spec.ts 가 읽는 쪽 상수와 인자 기본값에 맞는지 본다.
//   value     키를 생략했을 때 읽는 쪽이 쓰는 값
//   none      기본 동작 자체가 없다. note 가 생략했을 때의 동작이다
//   computed  저장소 정보나 실행 환경으로 정해진다. note 가 정하는 규칙이다
// nullNote 는 null 을 받는 키에서 명시한 null 의 뜻이다(대부분 생략과 같다)
// status 가 legacy 인 키는 호환 안내를 위해서만 받는다. 참고 파일에 넣지 않고, 값이 남아 있으면 show --all 이 note 의 조치를 보여 준다.

// 타입은 키 정의 표(config-keys.ts)가 갖고 지금 이름으로 다시 내보낸다(lib/config-reference.ts 가 여기서 불러온다)
export type { DefaultInfo, FieldDoc, KeyDoc } from './config-keys.ts'

const value = (v: unknown): DefaultInfo => ({ kind: 'value', value: v })
const none = (note: string): DefaultInfo => ({ kind: 'none', note })
const computed = (note: string): DefaultInfo => ({ kind: 'computed', note })
const doc = (text: string, def: DefaultInfo, fields?: Record<string, FieldDoc>): KeyDoc => (fields ? { text, default: def, fields } : { text, default: def })
// null 을 받는 키. note 는 명시한 null 의 뜻이고, show --all 이 현재 값 뒤에 붙인다
const SAME = '생략과 같다'
const orNull = (info: KeyDoc, note = SAME): KeyDoc => ({ ...info, nullNote: note })
const legacy = (text: string): KeyDoc => ({ text, default: none('읽지 않는다'), status: 'legacy' })

// ---- 기존 core 판정을 키 하나에 거는 꼴 -----------------------------------------------------------------------

function asProblem(path: string, e: unknown): Problem[] {
  return [{ path, reason: e instanceof Error ? e.message : String(e), kind: 'value' }]
}

// config 를 받는 core 판정을 그 키 하나만 담은 설정으로 부른다. 판정이 절의 모르는 키를 먼저 막거나 첫 오류만 던져도 다른 키에 가리지 않는다
function viaConfig(name: Section, key: string, judge: (config: Config) => unknown, info: KeyDoc, names?: readonly string[] | 'free', fill: Record<string, unknown> = {}): Check {
  const path = `${name}.${key}`
  return {
    kind: 'core',
    names,
    doc: info,
    check: (value) => {
      try {
        judge({ [name]: { ...fill, [key]: value } } as Config)
        return []
      } catch (e) {
        return asProblem(path, e)
      }
    },
  }
}

const REVIEW_ENTRY: Check = {
  kind: 'core',
  // 옛 문구 판정 키는 읽지 않지만 설정 오류로 막지 않는다. orch-doctor 가 LEGACY-REVIEW-KEY 로 지우라고 알린다
  names: [...REVIEW_CONFIG_KEYS, ...LEGACY_REVIEW_KEYS],
  doc: doc('상주 루프의 자동 머지와 머지 전 검사가 확인할 독립 리뷰 조건', none('리뷰 조건을 보지 않는다'), {
    review_checks: { text: '지금 HEAD 에서 success 여야 하는 리뷰 CI 체크 이름 목록', default: none('리뷰 체크를 보지 않는다') },
    review_workflows: { text: '리뷰 체크 이름에서 그 체크를 내는 .github/workflows 파일 이름으로 가는 객체. 판정에는 쓰지 않는다', default: none('워크플로를 연결하지 않는다') },
    trusted_bots: { text: '영수증으로 리뷰를 인정할 봇 목록({login, receipt_marker, reviewed_commit, request_comment})', default: none('봇 영수증을 보지 않는다') },
    request_after_sec: { text: '믿는 봇에게 리뷰를 다시 요청하기까지 기다리는 초', default: value(DEFAULT_REVIEW_REQUEST_AFTER_SEC) },
    gate_request_after_sec: { text: '머지 전 검사가 믿는 봇에게 리뷰를 다시 요청하기까지 기다리는 초', default: value(DEFAULT_GATE_REVIEW_REQUEST_AFTER_SEC) },
    max_rounds: { text: '믿는 봇 영수증으로 세는 리뷰 회차 상한. 첫 리뷰를 포함한다', default: value(DEFAULT_REVIEW_MAX_ROUNDS) },
    on_cap: { text: '상한과 같은 회차에 새 지적이 있을 때 넘기는 쪽. human 은 사람 판단(--review-cap-ack)을 기다리고, coordinator 는 지적을 고치고 스레드를 해결한 뒤 지금 HEAD 를 가리키는 코디네이터 확인 댓글이 있으면 넘긴다', default: value(DEFAULT_REVIEW_ON_CAP) },
  }),
  check: (value) => {
    try {
      autoMergeConfig({ queue: { auto_review: value } })
      return []
    } catch (e) {
      return asProblem('queue.auto_review', e)
    }
  },
}

function zodCheck(schema: z.ZodType, info: KeyDoc): Check {
  return { kind: 'zod', schema, doc: info }
}

// 표의 꼴을 모두 돌려 틀린 곳을 모은다. 같은 경로와 이유는 한 번만 낸다
function formProblems(forms: TableForms, value: unknown): Problem[] {
  if (value === null && forms.passNull) return []
  const found = new Map<string, Problem>()
  for (const form of forms.list) {
    const result = form(value)
    if (result.ok) continue
    const path = result.at === undefined ? forms.path : `${forms.path}.${result.at}`
    found.set(`${path}\n${result.reason}`, { path, reason: result.reason, kind: 'value' })
  }
  return [...found.values()]
}

// 옮긴 절의 항목을 키 정의 표에서 만든다(docs/features/config-zone/design.md 「검사표와의 관계」).
// strict 는 표의 꼴을 통과한 값에만 더 거는 zod 검사이고, 없으면 null 이다. 표와 strict 의 키 집합이 다르면 타입 검사가 실패한다.
// null 은 nullIsAbsent 이면서 nullNote 가 있는 키만 통과시킨다. 그래야 지금 검사표가 null 을 받던 키만 받는다
function fromKeys<T extends SectionKeys>(name: Section, table: T, strict: { readonly [K in keyof T]: z.ZodType | null }): Record<string, Check> {
  return Object.fromEntries(
    Object.entries(table).map(([key, def]: [string, KeyDef<any, any>]) => {
      const forms: TableForms = { path: `${name}.${key}`, list: [def.form, ...Object.values(def.readers ?? {})], passNull: def.nullIsAbsent && def.nullNote !== undefined }
      const schema = strict[key as keyof T]
      const info = keyDocOf(def)
      const check: Check = schema
        ? { kind: 'zod', schema, doc: info, forms }
        : { kind: 'core', doc: info, ...(def.fields ? { names: Object.keys(def.fields) } : {}), check: (value) => formProblems(forms, value) }
      return [key, check]
    }),
  )
}

// ---- 키별 검사 --------------------------------------------------------------------------------------------

const eventTimeouts = z.strictObject({
  ...Object.fromEntries(HOOK_EVENT_NAMES.map((name) => [name, timer.optional()])),
  ...Object.fromEntries(RETIRED_DRAFT_CI_EVENTS.map((name) => [name, z.unknown().optional()])),
})

const unitGroups = leaf((value) => {
  if (!Array.isArray(value) || value.length === 0) return false
  if (!value.every((group) => Array.isArray(group) && group.length >= 2 && group.every((member) => isNonEmpty(member) && !member.includes(',')))) return false
  try {
    groupMap(value as string[][])
    return true
  } catch {
    return false
  }
}, 'queue.unit_groups 는 단위 이름이 둘 이상인 문자열 목록의 목록이어야 하고 한 단위가 두 묶음에 들 수 없다')

const sharedGroups = leaf((value) => {
  try {
    sharedGroupsOf(value)
    return value !== undefined
  } catch {
    return false
  }
}, 'queue.shared_groups 는 이름(영문, 숫자, _, -)에서 비지 않은 정규식 문자열이나 그 목록으로 가는 비지 않은 객체여야 하고 정규식으로 읽혀야 한다')

const requiredChecks = leaf((value) => {
  if (typeof value === 'string') return value.split(',').some((piece) => piece) && !/["\\]/.test(value)
  return isNonEmptyList(value) && !value.some((name) => /["\\]/.test(name))
}, 'queue.required 는 쉼표로 이은 체크 이름이나 체크 이름 목록이어야 한다. 이름에 따옴표와 역슬래시를 넣을 수 없다')

const HEAVY_DOCS: Readonly<Record<string, KeyDoc>> = {
  exclusive: doc('혼자 돌아야 하는 검사 명령을 가리키는 JS 정규식 목록', value([])),
  normal: doc('일반 검사 명령을 가리키는 JS 정규식 목록. 어디에도 맞지 않는 명령도 일반이다', value([])),
  light: doc('대기열을 거치지 않아도 되는 가벼운 명령의 JS 정규식 목록', value([])),
  wait_idle: doc('자리를 잡기 전에 명령줄이 이 정규식에 맞는 프로세스가 끝나기를 기다린다', value([])),
  slots: legacy('맥 공용 대기열은 자리 수를 맥 상태와 머신 설정으로 정해 이 값을 읽지 않는다. 지운다'),
  weights: doc('정규식에서 그 명령이 쓰는 자리 수로 가는 객체. 맞지 않는 명령은 1 이다', value({})),
  local_only: doc('macOS 전용 검사 명령의 JS 정규식 목록. 맞으면 remote.commands 에 맞아도 원격으로 보내지 않는다', value([])),
}

const REMOTE_DOCS: Readonly<Record<string, KeyDoc>> = {
  host: doc('무거운 검사를 보낼 원격 호스트의 ssh 별칭. commands 와 함께 둔다', none('원격 실행이 꺼진다')),
  commands: doc('원격으로 보낼 검사 명령의 JS 정규식 목록. host 와 함께 둔다', none('원격 실행이 꺼진다')),
  when: doc('always 면 맥이 한가해도, busy 면 맥 상태가 닫혔을 때만 원격에서 돈다', value('always')),
  slots: doc('그 호스트의 동시 실행 상한', value(REMOTE_SLOTS_DEFAULT)),
  node: doc('원격에 필요한 node 버전. 앞자리부터 맞지 않으면 맥에서 돈다', none('버전을 보지 않는다')),
  secrets: doc('원격 검사에 필요한 비밀값의 환경 변수 이름 목록. 값은 보내지 않고 orch doctor 준비 목록에만 쓴다', value([])),
  jdk: doc('원격에 필요한 JDK 주 버전(21 처럼). 원격 java 의 주 버전이 다르거나 java 가 없으면 맥에서 돈다', none('JDK 버전을 보지 않는다')),
  browsers: doc('원격에 필요한 Playwright 브라우저 이름 목록. 의존성의 playwright-core 가 정한 리비전이 원격에 없으면 맥에서 돈다', value([])),
}

const MIGRATIONS_DOCS: Readonly<Record<string, KeyDoc>> = {
  dirs: doc('모듈 이름에서 SQL 마이그레이션 폴더로 가는 객체. 번호 예약과 자동 머지가 쓴다', none('마이그레이션을 보지 않는다')),
  watch: doc('모듈 이름에서 추가로 감시할 폴더 목록으로 가는 객체(Java 마이그레이션)', value({})),
  before: doc('모듈 이름에서 마이그레이션 PR 을 머지하기 전에 돌릴 명령으로 가는 객체', none('머지 전 명령을 붙이지 않는다')),
  blocked_after_sec: doc('낮은 번호 마이그레이션에 막혀 기다린 시간이 이 초를 넘으면 MIGRATION-BLOCKED 를 낸다', value(DEFAULT_BLOCKED_AFTER_SEC)),
}

const TEST_TIMES_DOCS: Readonly<Record<string, KeyDoc>> = {
  workflow: doc('테스트 시간 기록을 모을 .github/workflows 파일 이름', none('기록 단계가 꺼진다')),
  branch: doc('기록을 모을 기준 브랜치', computed('저장소 기본 브랜치')),
  artifact: doc('받을 결과 파일 artifact 이름의 glob', value(DEFAULT_TEST_TIMES.artifact)),
  format: doc('결과 파일 형식. run-tests 나 junit', value(DEFAULT_TEST_TIMES.format)),
  file_sec: doc('묶음 하나의 중앙값이 이 초를 넘으면 느림으로 알린다', value(DEFAULT_TEST_TIMES.fileSec)),
  total_sec: doc('전체 중앙값이 이 초를 넘으면 느림으로 알린다', value(DEFAULT_TEST_TIMES.totalSec)),
  slowdown_pct: doc('4주 전 중앙값보다 이 퍼센트 넘게 느려지면 알린다', value(DEFAULT_TEST_TIMES.slowdownPct)),
  samples: doc('중앙값에 쓰는 최근 기록 수', value(DEFAULT_TEST_TIMES.samples)),
  min_samples: doc('절대 기준 판단을 시작하는 기록 수. samples 이하', value(DEFAULT_TEST_TIMES.minSamples)),
}

const DOCKER_DOCS: Readonly<Record<string, KeyDoc>> = {
  containers: doc('정리가 지울 임시 컨테이너 규칙 목록({label, name})', value([])),
  images: doc(`정리가 지울 쌓인 이미지 규칙 목록({repository, keep}). keep 기본은 ${DEFAULT_KEEP}`, value([])),
}

export const KEYS: Readonly<Record<Section, Readonly<Record<string, Check>>>> = {
  hooks: {
    timeouts: zodCheck(eventTimeouts, doc('이벤트 이름에서 핸들러 시간 제한(초)으로 가는 객체', computed('이벤트마다 120초. before-merge, verify-merged, after-queue, after-deploy 는 1800초'))),
  },
  queue: {
    required: zodCheck(requiredChecks, doc('머지 전에 통과해야 하는 필수 CI 체크 이름', computed('GitHub 브랜치 보호와 규칙의 필수 체크'))),
    verify_merged_when: zodCheck(z.enum(['overlap', 'code', 'always']), doc('합친 사본 검사를 언제 할지. overlap, code, always', value('overlap'))),
    docs_glob: zodCheck(stringOrList('queue.docs_glob'), doc('검사 없이 머지할 문서 파일 glob', none('문서 PR 도 다른 PR 과 같게 검사한다'))),
    method: zodCheck(z.enum(['merge', 'squash', 'rebase']), doc('머지 방식. merge, squash, rebase', value('merge'))),
    up_to_date_when: zodCheck(z.enum(['always', 'overlap']), doc('base 최신화를 요구할 때. always 나 overlap(require_up_to_date 가 true 일 때)', value('always'))),
    shared_paths: zodCheck(regexpSource('queue.shared_paths', '|'), doc('overlap 판정에서 모든 단위가 함께 쓰는 파일의 Python 정규식', none('공용 파일이 없다'))),
    shared_groups: zodCheck(sharedGroups, doc('이름에서 정규식으로 가는 객체. PR 과 base 가 같은 묶음을 바꿨을 때만 겹침이다', none('묶음이 없다'))),
    unit_prefix: zodCheck(nonEmptyText, doc('overlap 판정에서 폴더 하나를 단위로 보는 경로 접두', value('modules/'))),
    skipped_is_missing: zodCheck(z.unknown(), legacy('읽지 않는 옛 키다. 지운다')),
    update_docs_on_overlap: zodCheck(bool, doc('true 면 겹친 문서 PR 에 base 를 합친 뒤 필수 CI 로 확인한다', value(false))),
    require_up_to_date: zodCheck(bool, doc('true 면 머지 전에 PR 이 base 최신을 품어야 한다', value(false))),
    sweep_args: zodCheck(stringList, doc('머지 뒤 정리(cleanup-sweep)에 넘길 인자 목록', value([]))),
    unit_groups: zodCheck(unitGroups, doc('한 단위로 셀 단위 이름의 목록의 목록', none('묶지 않는다'))),
    poll_min_sec: zodCheck(wholeSec, doc('진행 중인 체크를 다시 보는 첫 간격(초). 두 배씩 늘린다', value(60))),
    poll_max_sec: zodCheck(wholeSec, doc('체크를 다시 보는 간격의 상한(초)', value(300))),
    ci_expected_sec: zodCheck(wholeSec, doc('이 저장소의 보통 PR CI 시간(초). 그 시각을 넘겨 자지 않는다', none('CI 시간을 가정하지 않는다'))),
    allow_no_checks: zodCheck(bool, doc('true 면 CI 체크가 없는 HEAD 도 체크를 통과로 본다. CI 없는 저장소용', value(false))),
    auto_merge: zodCheck(bool, doc('true 면 상주 루프가 머지할 수 있는 PR 을 스스로 머지 큐에 건다', value(DEFAULT_AUTO_MERGE))),
    auto_review: REVIEW_ENTRY,
    hold_check: viaConfig('queue', 'hold_check', holdCheckOf, doc('PR 본문의 머지 보류 줄과 대조할 검사 이름', none('보류 검사를 따로 보지 않는다'))),
    bot_prs: viaConfig('queue', 'bot_prs', botPrRules, doc('상주 루프가 머지 큐에 넣을 봇 PR 규칙 목록({author, head, after_min})', none('봇 PR 을 머지 큐에 넣지 않는다'))),
    integration_tests: viaConfig('queue', 'integration_tests', integrationRules, doc('바뀐 모듈의 통합 테스트 기록을 확인하는 규칙 목록({paths, command, modules})', none('통합 테스트 기록을 보지 않는다'))),
  },
  // 키와 설명, 기본값은 키 정의 표(config-keys.ts 의 PIPELINE)가 갖는다. 여기는 표의 꼴 위에 더하는 엄격한 검사만 둔다
  pipeline: fromKeys('pipeline', PIPELINE, {
    enabled: bool,
    tick_sec: timer,
    slow_sec: timer,
    digest_sec: timer,
    request_ack_sec: timer,
    main_repos: stringList,
    ready_slots: null,
    docs_merge: bool,
    after_queue_interval_sec: z.number().min(0),
    ci_missing_after_sec: z.number().min(0),
    update_behind_drafts: bool,
    authors: null,
    watch_authors: stringList,
    stall_ticks: null,
    stall_error_retries: null,
    idle_min: null,
    idle_exited: null,
    refresh_slots: null,
    refresh_worker_paths: null,
  }),
  plugin: { auto_update: zodCheck(bool, doc('상주 루프가 fos-skills 새 버전을 확인하고 이 머신의 설치본을 갱신할지', value(true))) },
  heavy: Object.fromEntries(
    HEAVY_KEYS.map((key) => [
      key,
      {
        kind: 'core',
        doc: HEAVY_DOCS[key],
        check: (value: unknown) => {
          try {
            compileHeavy({ [key]: value })
            return []
          } catch (e) {
            return asProblem(`heavy.${key}`, e)
          }
        },
      } satisfies Check,
    ]),
  ),
  migrations: Object.fromEntries(
    MIGRATIONS_KEYS.map((key) => [key, viaConfig('migrations', key, autoMergeConfig, MIGRATIONS_DOCS[key], key === 'blocked_after_sec' ? undefined : 'free')]),
  ),
  adr: { dirs: viaConfig('adr', 'dirs', adrDirs, doc('이름에서 ADR 폴더로 가는 객체. orch queue reserve --kind adr 가 번호를 예약한다', none('ADR 번호를 예약하지 않는다')), 'free') },
  contracts: {
    // 두 키는 함께 있어야 판정한다. 키별 검사는 짝 키에 통과하는 값을 채워 부르고, 짝은 짝 규칙이 본다
    merge_command: viaConfig('contracts', 'merge_command', contractSettings, doc('계약 머리만 충돌한 PR 을 합치다 멈춘 워크트리에서 돌릴 명령. paths 와 함께 둔다', none('자동으로 합치지 않는다')), undefined, { paths: 'x' }),
    paths: viaConfig('contracts', 'paths', contractSettings, doc('계약 파일의 Python 정규식. merge_command 와 함께 둔다', none('계약 파일이 없다')), undefined, { merge_command: 'x' }),
  },
  board: {
    task: viaConfig('board', 'task', taskAdapterOf, doc('보드 항목의 업무 번호를 맞추고 주소를 만드는 어댑터', none('업무 주소를 만들지 않는다'), {
      adapter: { text: 'dooray 나 url-template', default: none('필수') },
      web_url: { text: 'dooray 의 웹 주소', default: none('dooray 에서 필수') },
      project: { text: 'dooray 의 기본 프로젝트', default: none('번호만 쓴다') },
      url: { text: 'url-template 의 주소 틀({number} 포함)', default: none('url-template 에서 필수') },
      name: { text: '칩에 보일 도구 이름', default: computed('어댑터 이름') },
    }), ['adapter', 'web_url', 'project', 'url', 'name']),
    steps: viaConfig('board', 'steps', boardSettingsFromConfig, doc('띄울 때 만드는 보드 마일스톤 단계. 지시서의 ## 보드 단계 절이 앞선다', value([...DEFAULT_STEP_LINES]))),
    done_after: viaConfig('board', 'done_after', boardSettingsFromConfig, doc('마지막 PR 이 이 사건 단계에 닿으면 보드 항목을 done 으로 바꾼다. merge, deploy, release', value(DEFAULT_DONE_AFTER))),
    task_line: viaConfig('board', 'task_line', boardSettingsFromConfig, doc('지시서에서 업무 번호(?<number>)와 제목(?<title>)을 읽는 정규식', computed('"두레이 업무: <프로젝트>/<번호>" 줄을 읽는 내장 정규식'))),
    auto_advance: viaConfig('board', 'auto_advance', autoAdvanceOf, doc('false 면 STEP-READY 를 끄고 orch board auto-check 가 거절한다', value(true))),
    wait_events: viaConfig('board', 'wait_events', waitEventsOf, doc(`사건 이름에서 {command, timeout_sec} 로 가는 객체. timeout_sec 기본은 ${DEFAULT_WAIT_EVENT_TIMEOUT_SEC}`, none('사건 대기 줄을 확인하지 않는다')), 'free'),
  },
  review: { prepare: zodCheck(text, doc('리뷰 worker 의 워크트리에서 한 번 돌릴 생성물 준비 명령', none('준비하지 않는다'))) },
  feedback: { reviewer: zodCheck(leaf(isFeedbackReviewer, 'feedback.reviewer 는 영문이나 숫자로 시작하고 영문, 숫자, 밑줄, 점, 콜론, 하이픈만 쓰는 문자열이어야 한다'), doc('스킬 개선 후보의 판정을 맡는 이름', none('판정자를 정하지 않는다'))) },
  routing: {
    review_author: zodCheck(nonEmptyText, doc('첫 자동 리뷰를 남기는 GitHub 계정', none('첫 리뷰와 크기 등급을 기록하지 않는다'))),
    review_pattern: zodCheck(capturePattern('routing.review_pattern', 5, 'js'), doc('첫 자동 리뷰 본문에서 P1~P5 지적 수를 읽는 JS 정규식', computed('P1~P5 머리의 Markdown 표를 읽는 내장 정규식'))),
    size_pattern: zodCheck(capturePattern('routing.size_pattern', 1, 'js'), doc('리뷰 본문에서 크기 등급을 읽는 JS 정규식', none('등급을 읽지 않는다'))),
    // 리뷰 출처 목록. 읽는 쪽은 lib/routing-log.ts 의 reviewSources 다
    review_sources: zodCheck(z.array(z.strictObject({
      author: nonEmptyText, kind: z.enum(['table', 'badges']).optional(),
      pattern: capturePattern('routing.review_sources[].pattern', 5, 'js').optional(),
      size_pattern: capturePattern('routing.review_sources[].size_pattern', 1, 'js').optional(),
      clean_pattern: leaf((value) => typeof value === 'string' && validRegExp(value) === null, 'routing.review_sources[].clean_pattern 는 정규식이어야 한다').optional(),
    })), doc('첫 리뷰를 읽을 출처 목록({author, kind, pattern, size_pattern, clean_pattern})', none('review_author 만 읽는다'))),
    usage_boost: zodCheck(z.unknown(), legacy('읽지 않는 옛 키다. 지운다')), // 옛 설정 파일을 열어 키를 지울 수 있게 받는다.
  },
  docker: Object.fromEntries(DOCKER_KEYS.map((key) => [key, viaConfig('docker', key, dockerRules, DOCKER_DOCS[key])])),
  finish: {
    repo: zodCheck(textOrNull, orNull(doc('마무리할 저장소 경로', computed('명령의 --repo 나 작업 폴더')))),
    gh_host: zodCheck(textOrNull, orNull(doc('gh 에 줄 호스트. github.com 이 아닌 저장소에서만', computed('gh 의 기본 호스트')))),
    base_branch: zodCheck(textOrNull, orNull(doc('머지 뒤 정리의 기준 브랜치', computed('origin/HEAD')))),
    board_id: zodCheck(textOrNull, orNull(doc('마무리할 보드 항목 id', computed('PR 번호나 브랜치로 찾는다')))),
    board_bin: zodCheck(textOrNull, orNull(doc('보드 명령', computed('플러그인의 work-board 명령')))),
    pid_file: zodCheck(textOrNull, orNull(doc('마무리 프로세스의 PID 파일', none('PID 파일을 쓰지 않는다')))),
    run: zodCheck(textOrNull, orNull(doc('worker 를 찾을 Orca Run id', computed('지금 등록된 Run')))),
    deploy_workflow: zodCheck(textOrNull, orNull(doc('배포 워크플로 파일 이름. deploy_branch 와 함께 둔다', none('배포를 기다리지 않는다')))),
    deploy_branch: zodCheck(textOrNull, orNull(doc('배포 워크플로가 도는 브랜치. deploy_workflow 와 함께 둔다', none('배포를 기다리지 않는다')))),
    task_pattern: zodCheck(capturePattern('finish.task_pattern', 1, 'py-or-none'), orNull(doc('PR 제목에서 업무 번호를 뽑는 Python 정규식', none('업무 번호를 뽑지 않는다')))),
    spec_task_pattern: zodCheck(capturePattern('finish.spec_task_pattern', 1, 'py-or-none'), orNull(doc('지시서의 줄에서 업무 번호를 뽑는 Python 정규식', none('남은 지시서를 찾지 않는다')))),
    specs_dir: zodCheck(text, doc('지시서 폴더', computed('orch 루트의 specs/'))),
    board: zodCheck(text, doc('보드 파일 경로', computed('Git 루트나 홈의 .orch/board.json'))),
    sweep_arg: zodCheck(z.array(z.string()), doc('정리 명령에 넘길 인자 목록', value([]))),
    complete: zodCheck(bool, doc('true 면 모든 PR 을 판정 없이 업무의 마지막 PR 로 본다', value(false))),
    intermediate: zodCheck(bool, doc('true 면 모든 PR 을 판정 없이 업무의 중간 PR 로 본다', value(false))),
    merge_timeout: zodCheck(numberLike('finish.merge_timeout', 'positive'), orNull(doc('머지 대기 한도(분)', value(180)))),
    deploy_timeout: zodCheck(numberLike('finish.deploy_timeout', 'positive'), orNull(doc('배포 대기 한도(분)', value(120)))),
    poll_interval: zodCheck(numberLike('finish.poll_interval', 'positive', TIMER_MAX_SEC), orNull(doc('확인 간격(초)', value(60)))),
    worker_done_timeout: zodCheck(numberLike('finish.worker_done_timeout', 'nonnegative'), orNull(doc('머지 뒤 worker 의 dispatch 가 끝나기를 기다리는 한도(분). 0 이면 알리기만 한다', value(10)))),
  },
  cleanup: {
    repo: zodCheck(textOrNull, orNull(doc('정리할 저장소', computed('명령의 --repo 나 작업 폴더')))),
    gh_host: zodCheck(textOrNull, orNull(doc('GitHub 호스트', computed('gh 의 기본 호스트')))),
    run: zodCheck(textOrNull, orNull(doc('Orca Run id', computed('지금 등록된 Run')))),
    orch_dir: zodCheck(textOrNull, orNull(doc('orch 작업 폴더', computed('orch 루트')))),
    previews: zodCheck(textOrNull, orNull(doc('함께 정리할 미리보기 폴더. null 이면 보지 않는다', computed('orch 루트의 previews/')), '미리보기 폴더를 보지 않는다')),
    trash: zodCheck(textOrNull, orNull(doc('휴지통 폴더', computed('~/.Trash/orch-cleanup-<날짜>')))),
    board: zodCheck(textOrNull, orNull(doc('보드 파일', computed('Git 루트나 홈의 .orch/board.json')))),
    data_ext: zodCheck(textOrNull, orNull(doc('정리할 데이터 파일 확장자(쉼표로 잇는다)', value('csv,tsv')))),
    state_days: zodCheck(numberLike('cleanup.state_days', 'nonnegative'), orNull(doc('상태 파일의 기준 일수', value(SWEEP_RETENTION_DAYS.state_days)))),
    gh_log_days: zodCheck(numberLike('cleanup.gh_log_days', 'nonnegative'), orNull(doc('GitHub 조회 로그의 기준 일수', value(SWEEP_RETENTION_DAYS.gh_log_days)))),
    handoff_days: zodCheck(numberLike('cleanup.handoff_days', 'nonnegative'), orNull(doc('handoff 파일의 기준 일수', value(SWEEP_RETENTION_DAYS.handoff_days)))),
    specs_days: zodCheck(numberLike('cleanup.specs_days', 'nonnegative'), orNull(doc('지시서의 기준 일수', value(SWEEP_RETENTION_DAYS.specs_days)))),
    queue_days: zodCheck(numberLike('cleanup.queue_days', 'nonnegative'), orNull(doc('큐 로그의 기준 일수', value(1)))),
    folder_days: zodCheck(numberLike('cleanup.folder_days', 'nonnegative'), orNull(doc('orch 루트 아래 폴더의 기준 일수', value(3)))),
    data_days: zodCheck(numberLike('cleanup.data_days', 'nonnegative'), orNull(doc('데이터 파일의 기준 일수', value(1)))),
    apply: zodCheck(bool, doc('true 면 미리보기 없이 정리를 적용한다', value(false))),
  },
  worker: {
    commit_check: zodCheck(bool, doc('worker 워크트리에 커밋 검사 훅(한국어, 비공개 낱말)을 걸지', value(true))),
    readonly_tools: zodCheck(z.array(z.string().regex(/^[A-Za-z0-9_][A-Za-z0-9_.-]*$/)), doc('worker 가 읽기 전용 호출만 직접 할 수 있는 도구 이름 목록', value([]))),
    // 교대를 없애며 읽지 않는 옛 키다. 값이 남아 있으면 launch-worker 의 decideSettings 가 지우라고 한 줄 알린다(worker-model-choice 스펙 REQ6)
    prefer_provider: zodCheck(z.unknown(), legacy('교대가 없어져 읽지 않는 옛 키다. 지운다')), // 옛 설정 파일을 열어 키를 지울 수 있게 받는다.
    // 읽는 쪽은 spec/spec-lint.ts 다. 켜면 띄운 기록이 없는 줄 형식 지시서의 시작을 막는다(docs/features/spec-frontmatter/spec.md 의 REQ5)
    require_frontmatter: zodCheck(bool, doc('true 면 처음 띄우는 지시서에 YAML 프론트매터를 요구한다. 이미 띄운 기록이 있는 줄 형식 지시서는 경고만 낸다', value(false))),
  },
  // samples 와 min_samples 의 크기 비교는 짝 규칙이 본다. 키별 검사는 짝 키에 통과하는 값을 채워 부른다
  test_times: Object.fromEntries(TEST_TIMES_KEYS.map((key) => [key, viaConfig('test_times', key, testTimesSettings, TEST_TIMES_DOCS[key], undefined,
    key === 'min_samples' ? { samples: Number.MAX_SAFE_INTEGER } : key === 'samples' ? { min_samples: 1 } : {})])),
  // 읽는 쪽은 lib/issues.ts 다(docs/features/issue-tracking/design.md 의 "저장소 설정")
  issues: {
    enabled: zodCheck(bool, doc('true 면 이 저장소의 새 보드 항목 중 scope 가 정한 항목에 GitHub 이슈를 만든다', value(false))),
    scope: zodCheck(z.enum(['feature', 'all']), doc('이슈를 자동으로 만드는 범위. feature 는 기능 항목, all 은 모든 새 작업 항목', value('feature'))),
    link_from_task: zodCheck(bool, doc('true 면 업무에 적힌 같은 저장소의 이슈를 연결하고 완료 시 닫는다', value(false))),
    project: zodCheck(z.string().regex(/^[\w.-]+\/[1-9]\d*$/, 'issues.project 는 <owner>/<번호> 꼴이다'), doc('새 이슈를 넣을 GitHub Project. <owner>/<번호>', none('Project 에 넣지 않는다'))),
  },
  // 읽는 쪽은 lib/distribute.ts 다(docs/features/instance-distribution/design.md 의 「분배 설정」). 인스턴스의 상한과 대기 시간은 머신 설정이 둔다
  distribute: {
    enabled: zodCheck(bool, doc('true 면 이 맥에서 오래 기다린 기능을 다른 인스턴스로 넘긴다', value(false))),
    instances: zodCheck(z.array(z.string().min(1)).refine((ids) => new Set(ids).size === ids.length, 'distribute.instances 에 같은 id 가 두 번 있다'), doc('넘길 인스턴스 id 와 순서. 머신 설정 distribute.instances 의 id 다', none('머신 설정의 인스턴스를 그 순서대로 쓴다'))),
  },
  // 읽는 쪽은 lib/knowledge.ts 다(docs/features/knowledge-candidates/design.md 의 「설정」)
  knowledge: {
    repo: zodCheck(z.string().trim().min(1, 'knowledge.repo 는 비지 않은 문자열이다'), doc('맥락 문서 저장소의 경로나 이름. orch request send --to 와 같은 값이다', none('지식 후보는 모으기만 하고 넘기지 않는다'))),
    layers: zodCheck(z.array(z.string().trim().min(1)).min(1).refine((names) => new Set(names).size === names.length, 'knowledge.layers 에 같은 층이 두 번 있다'), doc('지식 후보에 적을 수 있는 층 이름 목록', none('층 값을 검사하지 않는다'))),
    search: zodCheck(z.array(z.string().min(1)).min(1), doc('겹침 검색 argv. 맨 뒤에 주제를 붙여 맥락 문서 저장소 주 checkout 에서 부른다. 출력 한 줄은 `<층>/<파일>\\t<마지막 확인 날짜 또는 ->` 다', none('모든 후보가 겹침 확인 못 함이다'))),
    search_timeout_sec: zodCheck(wholeSec, doc('겹침 검색 한 번의 시간 한도(초)', value(20))),
    stale_days: zodCheck(z.number().int().min(1), doc('겹침 검색에 걸린 쪽의 마지막 확인이 이 날수보다 오래면 묶음 단계가 고침 후보를 만든다', value(365))),
  },
  // 키마다 짝 키(host, commands)에 통과하는 값을 채워 core/remote.ts 의 remoteSettings 로 판정한다. 둘이 함께 있는지는 짝 규칙이 본다
  remote: Object.fromEntries(
    REMOTE_KEYS.map((key) => [
      key,
      {
        kind: 'core',
        doc: REMOTE_DOCS[key],
        check: (value: unknown) => {
          try {
            remoteSettings({ host: 'h', commands: ['x'], [key]: value })
            return []
          } catch (e) {
            return asProblem(`remote.${key}`, e)
          }
        },
      } satisfies Check,
    ]),
  ),
}

// 키의 설명과 기본값. 모르는 키면 undefined
export function docOf(section: Section, key: string): KeyDoc | undefined {
  return Object.hasOwn(KEYS[section], key) ? KEYS[section][key].doc : undefined
}

// 참고 파일과 show --all 이 보여 줄 활성 키. 절 순서는 SECTIONS, 키 순서는 KEYS 의 선언 순서다
export function activeKeys(): { section: Section; key: string; doc: KeyDoc }[] {
  return SECTIONS.flatMap((section) => Object.entries(KEYS[section]).filter(([, check]) => check.doc.status !== 'legacy').map(([key, check]) => ({ section, key, doc: check.doc })))
}

// ---- 짝 규칙 ----------------------------------------------------------------------------------------------

const present = (body: Record<string, unknown>, key: string) => body[key] !== undefined
const filled = (body: Record<string, unknown>, key: string) => typeof body[key] === 'string' && body[key] !== ''

export const PAIRS: Readonly<Partial<Record<Section, readonly Pair[]>>> = {
  remote: [
    {
      keys: REMOTE_KEYS,
      check: (body) => (Object.keys(body).length > 0 && (!present(body, 'host') || !present(body, 'commands')) ? 'remote 절을 두면 host 와 commands 가 함께 있어야 한다' : null),
    },
  ],
  contracts: [
    {
      keys: ['merge_command', 'paths'],
      check: (body) => (present(body, 'merge_command') === present(body, 'paths') ? null : 'merge_command 와 paths 는 둘 다 있거나 둘 다 없어야 한다'),
    },
  ],
  finish: [
    {
      keys: ['deploy_workflow', 'deploy_branch'],
      check: (body) => (filled(body, 'deploy_workflow') === filled(body, 'deploy_branch') ? null : 'deploy_workflow 와 deploy_branch 는 둘 다 채우거나 둘 다 비워야 한다'),
    },
    {
      keys: ['complete', 'intermediate'],
      check: (body) => (body.complete === true && body.intermediate === true ? 'complete 와 intermediate 는 함께 true 일 수 없다' : null),
    },
  ],
  test_times: [
    {
      keys: ['samples', 'min_samples'],
      check: (body) => {
        const samples = (body.samples as number | undefined) ?? 5
        const min = (body.min_samples as number | undefined) ?? 3
        return min > samples ? `min_samples(${min}) 가 samples(${samples}) 보다 클 수 없다. 한쪽을 빼면 기본값 3, 5 와 비교한다` : null
      },
    },
  ],
  queue: [
    {
      keys: ['up_to_date_when', 'require_up_to_date'],
      check: (body) => (body.up_to_date_when === 'overlap' && body.require_up_to_date !== true ? 'up_to_date_when 이 overlap 이면 require_up_to_date 가 true 여야 한다' : null),
    },
    {
      keys: ['shared_paths', 'unit_groups', 'up_to_date_when'],
      check: (body) =>
        (present(body, 'shared_paths') || present(body, 'unit_groups')) && (body.up_to_date_when ?? 'always') !== 'overlap'
          ? 'shared_paths 와 unit_groups 는 up_to_date_when 이 overlap 일 때만 둘 수 있다'
          : null,
    },
    {
      keys: ['shared_groups', 'up_to_date_when'],
      check: (body) => (present(body, 'shared_groups') && (body.up_to_date_when ?? 'always') !== 'overlap' ? 'shared_groups 는 up_to_date_when 이 overlap 일 때만 둘 수 있다' : null),
    },
    {
      keys: ['update_docs_on_overlap', 'docs_glob'],
      check: (body) => (body.update_docs_on_overlap === true && !present(body, 'docs_glob') ? 'update_docs_on_overlap 이 true 이면 docs_glob 이 있어야 한다' : null),
    },
    {
      keys: ['poll_min_sec', 'poll_max_sec'],
      check: (body) => {
        const min = (body.poll_min_sec as number | undefined) ?? 60
        const max = (body.poll_max_sec as number | undefined) ?? 300
        return min > max ? `poll_min_sec(${min}) 가 poll_max_sec(${max}) 보다 클 수 없다. 한쪽을 빼면 기본값 60, 300 과 비교한다` : null
      },
    },
  ],
}

// ---- 문제 모으기 ------------------------------------------------------------------------------------------

function pathText(segments: readonly PropertyKey[]): string {
  return segments.reduce<string>((text, segment) => (typeof segment === 'number' ? `${text}[${segment}]` : text ? `${text}.${String(segment)}` : String(segment)), '')
}

function zodProblems(prefix: string, schema: z.ZodType, value: unknown): Problem[] {
  const result = schema.safeParse(value, KO)
  if (result.success) return []
  const found: Problem[] = []
  for (const issue of result.error.issues) {
    if (issue.code === 'unrecognized_keys') {
      for (const key of issue.keys) found.push({ path: pathText([...prefix.split('.'), ...issue.path, key]), reason: '모르는 키다', kind: 'unknown' })
    } else {
      found.push({ path: pathText([...prefix.split('.'), ...issue.path]), reason: issue.message, kind: 'value' })
    }
  }
  return found
}

function checkKey(name: Section, key: string, value: unknown): Problem[] {
  const entry = KEYS[name][key]
  if (entry.kind === 'zod') {
    if (entry.forms) {
      if (value === null && entry.forms.passNull) return []
      const own = formProblems(entry.forms, value)
      if (own.length > 0) return own
    }
    return zodProblems(`${name}.${key}`, entry.schema, value)
  }
  return entry.check(value)
}

const REMOVED_REASON = 'orch 5.2.0 에서 지운 설정이다. orch doctor migrate-hooks --apply 로 핸들러에 옮긴다'

const isSection = (name: string): name is Section => (SECTIONS as readonly string[]).includes(name)

export function problems(raw: unknown): Problem[] {
  if (!isObject(raw)) return [{ path: 'config.json', reason: '최상위는 객체여야 한다', kind: 'structure' }]
  const found: Problem[] = []
  for (const name of Object.keys(raw)) {
    if (isSection(name)) continue
    // 지운 절도 kind 는 unknown 이다. removed 는 핸들러로 옮길 키라 unset 을 막지만, 지운 절은 unset 으로 지워야 한다
    const gone = REMOVED_SECTIONS.find((entry) => entry.section === name)
    found.push({ path: name, reason: gone ? gone.reason : `모르는 절이다. ${SECTIONS.join(', ')} 중 하나다`, kind: 'unknown' })
  }
  for (const name of SECTIONS) {
    if (!Object.hasOwn(raw, name)) continue
    const body = raw[name]
    if (!isObject(body)) {
      found.push({ path: name, reason: '절은 객체여야 한다', kind: 'structure' })
      continue
    }
    const removed = REMOVED_CONFIG_KEYS.filter((entry) => entry.section === name && Object.hasOwn(body, entry.key)).map((entry) => entry.key)
    for (const key of removed) found.push({ path: `${name}.${key}`, reason: REMOVED_REASON, kind: 'removed' })
    const failed = new Set<string>()
    for (const key of Object.keys(body)) {
      if (removed.includes(key)) continue
      if (!Object.hasOwn(KEYS[name], key)) {
        found.push({ path: `${name}.${key}`, reason: '모르는 키다', kind: 'unknown' })
        continue
      }
      const own = checkKey(name, key, body[key])
      if (own.length > 0) failed.add(key)
      found.push(...own)
    }
    for (const pair of PAIRS[name] ?? []) {
      if (pair.keys.some((key) => failed.has(key))) continue
      const reason = pair.check(body)
      if (reason) found.push({ path: `${name}.${pair.keys[0]}`, reason, kind: 'pair' })
    }
  }
  return found
}

// ---- 경로 판정 --------------------------------------------------------------------------------------------

type ZodDef = { type: string; shape?: Record<string, z.ZodType>; innerType?: z.ZodType; element?: z.ZodType }

function defOf(schema: z.ZodType): ZodDef {
  return (schema as unknown as { _zod: { def: ZodDef } })._zod.def
}

function inZod(schema: z.ZodType, names: readonly string[]): boolean {
  if (names.length === 0) return true
  const def = defOf(schema)
  if (def.type === 'optional' || def.type === 'nullable') return inZod(def.innerType as z.ZodType, names)
  if (def.type === 'record') return true
  if (def.type === 'object') {
    const next = def.shape && Object.hasOwn(def.shape, names[0]) ? def.shape[names[0]] : undefined
    return next !== undefined && inZod(next, names.slice(1))
  }
  // 목록 항목은 경로로 고르지 않는다. 목록 전체를 set --json 으로 바꾼다.
  if (def.type === 'array') return false
  return false
}

export function knownPath(names: readonly string[]): 'known' | 'unknown' | 'removed' {
  if (names.length === 0) return 'known'
  if (REMOVED_CONFIG_KEYS.some((entry) => entry.section === names[0] && entry.key === names[1])) return 'removed'
  if (!isSection(names[0])) return 'unknown'
  if (names.length === 1) return 'known'
  if (!Object.hasOwn(KEYS[names[0]], names[1])) return 'unknown'
  const entry = KEYS[names[0]][names[1]]
  const rest = names.slice(2)
  if (entry.kind === 'zod') return inZod(entry.schema, rest) ? 'known' : 'unknown'
  if (rest.length === 0 || entry.names === 'free') return 'known'
  return entry.names !== undefined && rest.length === 1 && entry.names.includes(rest[0]) ? 'known' : 'unknown'
}
