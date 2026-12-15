import { CLEANUP, SWEEP_RETENTION_DAYS } from './config-keys.ts'

export type Section =
  | 'finish'
  | 'cleanup'
  | 'queue'
  | 'hooks'
  | 'pipeline'
  | 'plugin'
  | 'heavy'
  | 'migrations'
  | 'adr'
  | 'contracts'
  | 'board'
  | 'review'
  | 'docker'
  | 'routing'
  | 'worker'
  | 'feedback'
  | 'test_times'
  | 'remote'
  | 'issues'
  | 'distribute'
  | 'knowledge'

export type Config = Partial<Record<Section, Record<string, unknown>>>

export const SECTIONS: readonly Section[] = [
  'finish',
  'cleanup',
  'queue',
  'hooks',
  'pipeline',
  'plugin',
  'heavy',
  'migrations',
  'adr',
  'contracts',
  'board',
  'review',
  'docker',
  'routing',
  'worker',
  'feedback',
  'test_times',
  'remote',
  'issues',
  'distribute',
  'knowledge',
]

export class ConfigError extends Error {}

export class RemovedConfigError extends ConfigError {}

// 절마다 아는 키는 키 정의 표(core/config-keys.ts 의 CONFIG_KEYS)가 갖고, 명령은 타입 구역(core/config-zone.ts)으로 읽는다.
// 아래 queue 목록은 아는 키 목록이 아니라 그 키를 어느 문서가 적는지 나눈 목록이다

// queue 절에서 상주 루프만 읽는 키. merge-with-finish 의 옵션 표(core/queue-options.ts)에는 없다
export const QUEUE_LOOP_KEYS: readonly string[] = ['auto_merge', 'auto_review', 'hold_check', 'bot_prs']

// queue 절에서 머지 전 검사(queue/steps/gate.ts)만 읽는 키. 머지 큐 옵션으로 바꾸지 않는다. 꼴은 core/integration-evidence.ts 가 판정한다
export const QUEUE_GATE_KEYS: readonly string[] = ['integration_tests']

// 머지 전 검사, 머지 큐, 상주 루프가 설정 파일에서 읽는 키. 머지 큐 옵션으로 바꾸지 않는다.
export const QUEUE_READINESS_KEYS: readonly string[] = ['allow_no_checks', 'block_skipped_required', 'required_rules']

// queue 절에서 머지 큐 옵션으로 바꾸지 않아 docs/data-schema.md 「config.json 에 더하는 절」 표에 적는 키.
// 나머지 queue 키는 overlay.md 「마무리 설정 파일」 표가 갖는다. 새 목록을 만들면 여기에 더한다(docs-refresh 의 check-drift.ts 가 읽는다)
export const QUEUE_SCHEMA_KEYS: readonly string[] = [...QUEUE_LOOP_KEYS, ...QUEUE_GATE_KEYS, ...QUEUE_READINESS_KEYS]

export function isFeedbackReviewer(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.:-]*$/.test(value)
}

// 폐기된 이벤트의 시간 제한은 설정 파일에서 읽지 않고 doctor 에서 알린다.
export const RETIRED_DRAFT_CI_EVENTS: readonly string[] = ['before-ready', 'pr-ready']

// 이벤트 핸들러의 이벤트 이름. lib/coordinator/events.ts 의 EVENTS 키와 같은 순서이고, skills/orch/scripts/lib/coordinator/events.spec.ts 가 두 목록이 같은지 본다.
// hooks.timeouts 의 아는 이름이다
export const HOOK_EVENT_NAMES: readonly string[] = [
  'before-launch',
  'worker-launched',
  'worker-question',
  'decision-pending',
  'worker-done',
  'worker-lost',
  'worker-stalled',
  'ci-passed',
  'ci-failed',
  'ci-missing',
  'pr-conflict',
  'before-merge',
  'verify-merged',
  'after-merge',
  'after-queue',
  'after-deploy',
  'before-cleanup',
  'after-cleanup',
  'tick',
  'session-resume',
]

// cleanup 절의 아는 키. 키 정의 표(core/config-keys.ts)에서 만든다. 키를 더할 때는 그 표를 고친다.
// handoff-cleanup.ts 의 OPTIONS 에서 옵션 이름의 하이픈을 밑줄로 바꾸고 config, help, not-main 을 뺀 것에 sweep 전용 키(SWEEP_RETENTION_KEYS)를 더한 것과 같다
export { SWEEP_RETENTION_DAYS }
export const SWEEP_RETENTION_KEYS = Object.keys(SWEEP_RETENTION_DAYS)
export const CLEANUP_KEYS: readonly string[] = Object.keys(CLEANUP)

// 지운 절. 다른 맥의 설정에 남아 있으면 모르는 절이 아니라 지우는 명령을 알린다. 옮길 곳이 없어 unset 은 막지 않는다
export const REMOVED_SECTIONS: ReadonlyArray<{ section: string; reason: string }> = [{ section: 'inbox', reason: '알림함 스킬을 지워 읽는 곳이 없는 절이다. orch config unset inbox 로 지운다' }]

// event 는 그 키가 하던 일을 옮겨 받을 핸들러의 이벤트 이름이다(<orch 루트>/hooks/<event>.ts).
export const REMOVED_CONFIG_KEYS: ReadonlyArray<{ section: Section; key: string; event: string }> = [
  { section: 'queue', key: 'before', event: 'before-merge' },
  { section: 'queue', key: 'verify_merged', event: 'verify-merged' },
  { section: 'queue', key: 'after_merged', event: 'after-queue' },
  { section: 'finish', key: 'complete_cmd', event: 'after-deploy' },
]
