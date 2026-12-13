import { ADR, CONTRACTS, DISTRIBUTE, DOCKER, FEEDBACK, HEAVY, HOOKS, ISSUES, KNOWLEDGE, MIGRATIONS, PIPELINE, PLUGIN, REMOTE, REVIEW, ROUTING, TEST_TIMES, WORKER } from './config-keys.ts'
import { isObject } from './json.ts'

export type Section = 'finish' | 'cleanup' | 'queue' | 'hooks' | 'pipeline' | 'plugin' | 'heavy' | 'migrations' | 'adr' | 'contracts' | 'board' | 'review' | 'docker' | 'routing' | 'worker' | 'feedback' | 'test_times' | 'remote' | 'issues' | 'distribute' | 'knowledge'

export type Config = Partial<Record<Section, Record<string, unknown>>>

export const SECTIONS: readonly Section[] = ['finish', 'cleanup', 'queue', 'hooks', 'pipeline', 'plugin', 'heavy', 'migrations', 'adr', 'contracts', 'board', 'review', 'docker', 'routing', 'worker', 'feedback', 'test_times', 'remote', 'issues', 'distribute', 'knowledge']

export class ConfigError extends Error {}

export class RemovedConfigError extends ConfigError {}

// hooks 절의 아는 키. timeouts 는 이벤트 이름에서 초로 가는 객체이고 이벤트 실행기가 읽는다.
// 키 정의 표(core/config-keys.ts)에서 만든다. 키를 더할 때는 그 표를 고친다
export const HOOKS_KEYS: readonly string[] = Object.keys(HOOKS)

// queue 절에서 상주 루프만 읽는 키. merge-with-finish 의 옵션 표(lib/queue-options.ts)에는 없다
export const QUEUE_LOOP_KEYS: readonly string[] = ['auto_merge', 'auto_review', 'hold_check', 'bot_prs']

// queue 절에서 머지 전 검사(queue/steps/gate.ts)만 읽는 키. 머지 큐 옵션으로 바꾸지 않는다. 꼴은 core/integration-evidence.ts 가 판정한다
export const QUEUE_GATE_KEYS: readonly string[] = ['integration_tests']

// 머지 전 검사, 머지 큐, 상주 루프가 설정 파일에서 읽는 키. 머지 큐 옵션으로 바꾸지 않는다.
export const QUEUE_READINESS_KEYS: readonly string[] = ['allow_no_checks']

// queue 절에서 머지 큐 옵션으로 바꾸지 않아 docs/data-schema.md 「config.json 에 더하는 절」 표에 적는 키.
// 나머지 queue 키는 overlay.md 「마무리 설정 파일」 표가 갖는다. 새 목록을 만들면 여기에 더한다(docs-refresh 의 check-drift.ts 가 읽는다)
export const QUEUE_SCHEMA_KEYS: readonly string[] = [...QUEUE_LOOP_KEYS, ...QUEUE_GATE_KEYS, ...QUEUE_READINESS_KEYS]

// queue 절의 아는 키 전부. skills/orch/references/overlay.md 「마무리 설정 파일」 표의 queue 행이다.
// merge-with-finish 가 머지 큐 옵션으로 바꾸고, orch-loop 는 필수 체크 판정에 required 를 읽는다
export const QUEUE_KEYS: readonly string[] = [
  'required',
  'verify_merged_when',
  'docs_glob',
  'method',
  'up_to_date_when',
  'shared_paths',
  'shared_groups',
  'unit_prefix',
  'skipped_is_missing', // 읽지 않는 옛 키. doctor 가 알린다.
  'update_docs_on_overlap',
  'require_up_to_date',
  'sweep_args',
  'unit_groups',
  'poll_min_sec',
  'poll_max_sec',
  'ci_expected_sec',
  ...QUEUE_SCHEMA_KEYS,
]

// pipeline 절의 아는 키 전부. 키 정의 표(core/config-keys.ts 의 PIPELINE)에서 만든다. 키를 더할 때는 그 표를 고친다.
// docs-refresh 의 check-drift.ts 가 이 이름을 읽으므로 모든 절을 옮길 때까지 남긴다(docs/features/config-zone/design.md 「실패와 일관성」).
export const PIPELINE_KEYS: readonly string[] = Object.keys(PIPELINE)

// plugin 절의 아는 키. 키 정의 표(core/config-keys.ts)에서 만든다
export const PLUGIN_KEYS: readonly string[] = Object.keys(PLUGIN)

// heavy 절의 아는 키. docs/data-schema.md 「config.json 에 더하는 절」 표의 heavy 행이다.
// 키 정의 표(core/config-keys.ts)에서 만든다. 키를 더할 때는 그 표를 고친다
export const HEAVY_KEYS: readonly string[] = Object.keys(HEAVY)

// remote 절의 아는 키. docs/data-schema.md 「config.json 에 더하는 절」 표의 remote 행이다. 값의 판정은 core/remote.ts 의 remoteSettings 가 소유한다.
// 무거운 검사를 저장소의 원격 호스트로 보낸다(slot/heavy-slot.ts, slot/remote-run.ts, docs/features/machine-load/spec.md REQ11)
// 키 정의 표(core/config-keys.ts)에서 만든다. 키를 더할 때는 그 표를 고친다
export const REMOTE_KEYS: readonly string[] = Object.keys(REMOTE)

// migrations 절의 아는 키. docs/data-schema.md 「config.json 에 더하는 절」 표의 migrations 행이다. 상주 루프의 자동 머지(lib/auto-merge.ts)가 읽는다.
// 키 정의 표(core/config-keys.ts)에서 만든다. 키를 더할 때는 그 표를 고친다
export const MIGRATIONS_KEYS: readonly string[] = Object.keys(MIGRATIONS)

// adr 절의 아는 키. docs/data-schema.md 「config.json 에 더하는 절」 표의 adr 행이다. reserve-migration.ts --kind adr 와 spec-lint 가 읽고, 자동 머지는 읽지 않는다.
// 키 정의 표(core/config-keys.ts)에서 만든다. 키를 더할 때는 그 표를 고친다
export const ADR_KEYS: readonly string[] = Object.keys(ADR)

// contracts 절의 아는 키. docs/data-schema.md 「config.json 에 더하는 절」 표의 contracts 행이다. lib/contract-merge.ts 가 읽는다.
// 키 정의 표(core/config-keys.ts)에서 만든다. 키를 더할 때는 그 표를 고친다
export const CONTRACTS_KEYS: readonly string[] = Object.keys(CONTRACTS)

// task 는 core/task-adapters.ts 의 taskAdapterOf 가 판정한다.
// board 절의 아는 키. docs/data-schema.md 「config.json 에 더하는 절」 표의 board 행이다. 값의 판정은 lib/milestones.ts 의 boardSettings 가 소유한다.
// wait_events 는 core/wait-events.ts 의 waitEventsOf 가 판정한다.
export const BOARD_KEYS: readonly string[] = ['steps', 'done_after', 'task_line', 'auto_advance', 'task', 'wait_events']

// review 절의 아는 키. docs/data-schema.md 「config.json 에 더하는 절」 표의 review 행이다. launch-worker 가 리뷰 worker 를 띄울 때 읽는다.
// 키 정의 표(core/config-keys.ts)에서 만든다. 키를 더할 때는 그 표를 고친다
export const REVIEW_KEYS: readonly string[] = Object.keys(REVIEW)

// PR 종료 관측값의 저장소별 읽기 규칙.
// 키 정의 표(core/config-keys.ts)에서 만든다. 키를 더할 때는 그 표를 고친다
export const ROUTING_KEYS: readonly string[] = Object.keys(ROUTING)

// 키 정의 표(core/config-keys.ts)에서 만든다. 키를 더할 때는 그 표를 고친다
export const FEEDBACK_KEYS: readonly string[] = Object.keys(FEEDBACK)

// test_times 절의 아는 키. docs/data-schema.md 「config.json 에 더하는 절」 표의 test_times 행이다. 값의 판정은 core/test-times.ts 의 testTimesSettings 가 소유한다
// 키 정의 표(core/config-keys.ts)에서 만든다. 키를 더할 때는 그 표를 고친다
export const TEST_TIMES_KEYS: readonly string[] = Object.keys(TEST_TIMES)

export function isFeedbackReviewer(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.:-]*$/.test(value)
}

// issues 절의 아는 키. 기능 이슈 추적(lib/issues.ts)이 읽는다. docs/data-schema.md 「config.json 에 더하는 절」 표의 issues 행이다
// 키 정의 표(core/config-keys.ts)에서 만든다. 키를 더할 때는 그 표를 고친다
export const ISSUES_KEYS: readonly string[] = Object.keys(ISSUES)

// distribute 절의 아는 키. 기다리는 기능을 다른 인스턴스로 넘긴다(lib/distribute.ts). docs/data-schema.md 「config.json 에 더하는 절」 표의 distribute 행이다.
// 값의 판정은 core/distribute.ts 의 repoDistribute 가 소유한다
// 키 정의 표(core/config-keys.ts)에서 만든다. 키를 더할 때는 그 표를 고친다
export const DISTRIBUTE_KEYS: readonly string[] = Object.keys(DISTRIBUTE)

// knowledge 절의 아는 키. 지식 후보(lib/knowledge.ts)가 읽는다. docs/data-schema.md 「config.json 에 더하는 절」 표의 knowledge 행이다.
// repo 는 맥락 문서 저장소, layers 는 적을 수 있는 층 이름, search 는 겹침 검색 argv, search_timeout_sec 는 검색 한 번의 시간 한도, stale_days 는 오래된 쪽으로 보는 날수다
// (docs/features/knowledge-candidates/design.md 「설정」)
// 키 정의 표(core/config-keys.ts)에서 만든다. 키를 더할 때는 그 표를 고친다
export const KNOWLEDGE_KEYS: readonly string[] = Object.keys(KNOWLEDGE)

// worker 절의 아는 키. docs/data-schema.md 「config.json 에 더하는 절」 표의 worker 행이다. launch-worker 가 worker 를 띄울 때 읽는다.
// commit_check 가 false 면 그 저장소의 worker 워크트리에 한국어 커밋 검사를 걸지 않는다(lib/commit-check.ts)
// require_frontmatter 가 true 면 spec-lint 가 처음 띄우는 줄 형식 지시서를 막는다
// 키 정의 표(core/config-keys.ts)에서 만든다. 키를 더할 때는 그 표를 고친다
export const WORKER_KEYS: readonly string[] = Object.keys(WORKER)

// docker 절의 아는 키. 값의 판정은 core/docker.ts 의 dockerRules 가 소유한다.
// 키 정의 표(core/config-keys.ts)에서 만든다. 키를 더할 때는 그 표를 고친다
export const DOCKER_KEYS: readonly string[] = Object.keys(DOCKER)

// 폐기된 이벤트의 시간 제한은 설정 파일에서 읽지 않고 doctor 에서 알린다.
export const RETIRED_DRAFT_CI_EVENTS: readonly string[] = ['before-ready', 'pr-ready']

// 이벤트 핸들러의 이벤트 이름. lib/events.ts 의 EVENTS 키와 같은 순서이고, skills/orch/tests/lib-events.spec.ts 가 두 목록이 같은지 본다.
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

// cleanup 절의 아는 키. cleanup/handoff-cleanup.ts 의 OPTIONS 에서 옵션 이름의 하이픈을 밑줄로 바꾼 것이다(config 와 help 는 뺀다).
// sweep 전용 키는 SWEEP_RETENTION_KEYS 에 둔다
export const SWEEP_RETENTION_DAYS = { state_days: 3, gh_log_days: 1, handoff_days: 3, specs_days: 3 } as const
export const SWEEP_RETENTION_KEYS = Object.keys(SWEEP_RETENTION_DAYS)
export const CLEANUP_KEYS: readonly string[] = ['repo', 'gh_host', 'run', 'orch_dir', 'previews', 'board', 'trash', 'queue_days', 'folder_days', 'data_days', 'data_ext', 'apply', ...SWEEP_RETENTION_KEYS]

// 지운 절. 다른 맥의 설정에 남아 있으면 모르는 절이 아니라 지우는 명령을 알린다. 옮길 곳이 없어 unset 은 막지 않는다
export const REMOVED_SECTIONS: ReadonlyArray<{ section: string; reason: string }> = [
  { section: 'inbox', reason: '알림함 스킬을 지워 읽는 곳이 없는 절이다. orch config unset inbox 로 지운다' },
]

// event 는 그 키가 하던 일을 옮겨 받을 핸들러의 이벤트 이름이다(<orch 루트>/hooks/<event>.ts).
export const REMOVED_CONFIG_KEYS: ReadonlyArray<{ section: Section; key: string; event: string }> = [
  { section: 'queue', key: 'before', event: 'before-merge' },
  { section: 'queue', key: 'verify_merged', event: 'verify-merged' },
  { section: 'queue', key: 'after_merged', event: 'after-queue' },
  { section: 'finish', key: 'complete_cmd', event: 'after-deploy' },
]

export function allowNoChecksOf(config: Config): boolean {
  const { allow_no_checks } = section<{ allow_no_checks?: unknown }>(config, 'queue', QUEUE_KEYS)
  if (allow_no_checks === undefined) return false
  if (typeof allow_no_checks !== 'boolean') throw new ConfigError('설정 파일의 queue.allow_no_checks 는 true 나 false 여야 한다')
  return allow_no_checks
}

export function holdCheckOf(config: Config): string | null {
  const { hold_check } = section<{ hold_check?: unknown }>(config, 'queue', QUEUE_KEYS)
  if (hold_check === undefined) return null
  if (typeof hold_check !== 'string' || !hold_check.trim() || /[\r\n]/.test(hold_check)) {
    throw new ConfigError('설정 파일의 queue.hold_check 는 비지 않은 한 줄의 체크 이름이어야 한다')
  }
  return hold_check
}

// 절 하나를 꺼낸다. 절이 없으면 빈 객체다. 값의 타입은 부르는 쪽이 검사한다.
export function section<T>(config: Config, name: Section, known: readonly string[]): T {
  const body = config[name] ?? {}
  if (!isObject(body)) throw new ConfigError(`설정 파일의 "${name}" 절은 객체여야 한다`)
  const unknown = Object.keys(body)
    .filter((key) => !known.includes(key))
    .sort()
  if (unknown.length > 0) throw new ConfigError(`설정 파일의 ${name} 절에 모르는 키가 있다: ${unknown.join(', ')}`)
  return body as T
}
