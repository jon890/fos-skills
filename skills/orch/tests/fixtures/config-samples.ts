// 설정 키별 표본. good 은 검사표(core/config-schema.ts)가 받는 값이고, bad 는 그 키 경로나 그 아래에 value 문제를 내야 하는 값이다.
// core-config-schema.spec.ts 가 검사표의 판정을, config-schema-readers.spec.ts 가 good 값을 읽는 쪽이 받는지를 본다.
// 키를 더하면 표본도 함께 더한다(검사표의 모든 키가 이 표에 있는지 core-config-schema.spec.ts 가 본다).

export type Sample = { good: unknown[]; bad: unknown[] }

const flag: Sample = { good: [true, false], bad: ['true', 'yes', 0, null] }
const textOrNull: Sample = { good: ['x', null], bad: [1, true, ['x']] }
const texts: Sample = { good: ['x', '.orch/specs'], bad: [null, 1, true] }
const timer: Sample = { good: [1, 0.5, 2147483], bad: [0, -1, '60', 2147484, null] }
const wholeSec: Sample = { good: [1, 60, 2147483], bad: [0, 1.5, '5', 2147484, -1] }
const days: Sample = { good: [null, 0, '3', 1.5], bad: [-1, '-1', 'x', '', true] }
const regexList: Sample = { good: [[], ['^make ']], bad: ['x', [1], ['(']] }
const inboxAdapter: Sample = { good: [{}, { channel: ['a', 1] }], bad: ['x', { a: 'x' }, { a: [true] }] }

export const SAMPLES: Record<string, Record<string, Sample>> = {
  hooks: {
    timeouts: { good: [{}, { 'after-queue': 600, tick: 1.5 }], bad: [{ 'after-queue': 0 }, { 'after-queue': 2147484 }, { tick: '5' }, 'x', []] },
  },
  queue: {
    required: { good: ['A,,B', 'ci/build', ['a', 'b,c']], bad: ['', ',', [], [''], 'a"b', ['a\\b'], 5] },
    verify_merged_when: { good: ['overlap', 'code', 'always'], bad: ['never', '', 1] },
    docs_glob: { good: ['docs/**', ['docs/**', '*.md']], bad: ['', [], [''], 1] },
    method: { good: ['merge', 'squash', 'rebase'], bad: ['fast', '', 1] },
    up_to_date_when: { good: ['always', 'overlap'], bad: ['sometimes', 1] },
    shared_paths: { good: ['^shared/', ['^a/', '^b/']], bad: ['(', '', [], 5] },
    shared_groups: { good: [{ migration: '^db/migration/' }, { contract: ['^docs/contract\\.md$', '^tests/contract/'], e2e: '^test/e2e/' }], bad: [{}, { 'a b': '^x/' }, { m: '(' }, { m: '' }, { m: [] }, ['^x/'], 5] },
    unit_prefix: { good: ['modules/'], bad: ['', 1] },
    skipped_is_missing: { good: [true, false, null], bad: [] },
    allow_no_checks: { good: [true, false], bad: ['true', 1, null] },
    update_docs_on_overlap: flag,
    require_up_to_date: flag,
    auto_merge: flag,
    hold_check: { good: ['merge-hold', 'CI / merge hold'], bad: ['', ' ', 'a\nb', 'a\rb', null, 1, ['merge-hold']] },
    sweep_args: { good: [[], ['--a', 'b']], bad: [[''], 'x', [1]] },
    unit_groups: { good: [[['a', 'b']], [['a', 'b'], ['c', 'd', 'e']]], bad: [[], [['a']], [['a,b', 'c']], [['a', 'b'], ['b', 'c']], 'x'] },
    poll_min_sec: wholeSec,
    poll_max_sec: wholeSec,
    ci_expected_sec: wholeSec,
    auto_review: {
      good: [{ review_checks: ['claude-review'] }, { pass: 'LGTM', block: 'BLOCK', require: ['verdict-on-head'], feature_head: false }],
      bad: ['x', { review_checks: [] }, { review_checks: 'claude-review' }, { review_checks: ['a'], hold: 'x' }, { request_after_sec: 0 }],
    },
    integration_tests: {
      good: [[], [{ paths: 'modules/<모듈>/src/main/**', command: './gradlew :<모듈>:integrationTest', modules: ['api'] }], [{ paths: ['a/<모듈>/**', 'b/<모듈>/*.kt'], command: 'make it' }]],
      bad: ['x', [{ paths: 'a/**', command: 'x' }], [{ paths: 'a/<모듈>/**', command: '' }], [{ paths: 'a/<모듈>/**', command: 'x', when: 'y' }], [{ paths: 'a/<모듈>/**', command: 'x', modules: [] }], ['x']],
    },
  },
  pipeline: {
    enabled: flag,
    docs_merge: flag,
    update_behind_drafts: flag,
    idle_exited: flag,
    tick_sec: timer,
    slow_sec: timer,
    digest_sec: timer,
    request_ack_sec: timer,
    ready_slots: { good: [1, 0, null], bad: [] },
    after_queue_interval_sec: { good: [0, 1.5, 600], bad: [-1, '1'] },
    ci_missing_after_sec: { good: [0, 1.5, 600], bad: [-1, '1'] },
    authors: { good: [[], ['someone']], bad: [[''], 'a', [1]] },
    stall_ticks: { good: [{}, { error: 3, idle: 0 }], bad: [{ error: -1 }, 'x', { error: 1.5 }, { other: 1 }] },
    stall_error_retries: { good: [0, 3], bad: [-1, 1.5, '1'] },
    idle_min: { good: [0, 30.5], bad: [-1, '30'] },
    refresh_slots: { good: [0, 2], bad: [-1, 1.5, '1'] },
    refresh_worker_paths: { good: ['^a/', ['^a/', '^b/']], bad: ['(', '', 5, []] },
  },
  plugin: { auto_update: flag },
  heavy: { exclusive: regexList, normal: regexList, light: regexList, wait_idle: regexList, slots: { good: [1, 2, Number.MAX_SAFE_INTEGER], bad: [0, -1, 1.5, "2", null, Number.MAX_SAFE_INTEGER + 1] }, weights: { good: [{}, { gradlew: 2 }], bad: [['gradlew'], { gradlew: 0 }, { '(': 1 }, null] }, local_only: regexList },
  migrations: {
    dirs: { good: [{}, { core: 'src/main/resources/db' }], bad: ['x', { core: '' }, { core: 1 }] },
    watch: { good: [{}, { core: ['a', 'b'] }], bad: [{ core: 'a' }, { core: [''] }, 'x'] },
    before: { good: [{ core: 'make check' }], bad: ['x', { core: '' }] },
    blocked_after_sec: { good: [1, 3600.5], bad: [0, -1, '1'] },
  },
  adr: { dirs: { good: [{}, { core: 'docs/adr/' }], bad: [{ core: '' }, 'x', { core: 1 }] } },
  contracts: {
    merge_command: { good: ['make merge'], bad: ['', ' ', 1] },
    paths: { good: ['a/.*\\.yaml', ['a/.*', 'b/.*']], bad: ['', ['('], 1, []] },
  },
  board: {
    task: { good: [{ adapter: 'dooray', web_url: 'https://x.dooray.com', project: 'P' }, { adapter: 'url-template', url: 'https://x/browse/{number}', name: 'Jira' }], bad: [{}, { adapter: 'jira' }, { adapter: 'dooray', web_url: 'https://x.dooray.com' }, { adapter: 'url-template', url: 'https://x/browse' }, 'dooray'] },
    steps: { good: [['[pr] PR', '[merge] 머지'], ['설계']], bad: [[], ['[x] a'], 'x', ['[pr] a', '[pr] b']] },
    done_after: { good: ['merge', 'deploy', 'release'], bad: ['pr', '', 1] },
    task_line: { good: ['(?<number>\\d+)'], bad: ['', 'abc', '(?<number>(', 1] },
    auto_advance: flag,
    wait_events: { good: [{}, { 'dev-eval': { command: 'node x.ts' } }, { a1: { command: 'true', timeout_sec: 600 } }], bad: ['x', [], { Bad: { command: 'x' } }, { a: { command: '' } }, { a: { command: 'x', timeout_sec: 0 } }, { a: { command: 'x', timeout_sec: 601 } }, { a: { command: 'x', other: 1 } }] },
  },
  review: { prepare: { good: ['', 'make prepare'], bad: [1, null, ['x']] } },
  feedback: { reviewer: { good: ['bot:feedback-bot', 'team.feedback-reviewer_1'], bad: ['', ' ', 'bot name', 'bot\n', 'bot\u001b', ':bot', 1, null] } },
  routing: {
    review_author: { good: ['review-bot'], bad: ['', 1] },
    review_pattern: { good: ['(\\d+)\\D+(\\d+)\\D+(\\d+)\\D+(\\d+)\\D+(\\d+)'], bad: ['(\\d+)', '(', '', 1] },
    usage_boost: { good: [true, false, 'old', 0, null], bad: [] },
    size_pattern: { good: ['Size: (\\w+)'], bad: ['size', '(', '', 1] },
    review_sources: { good: [[], [{ author: 'codex[bot]', kind: 'badges' }, { author: 'bot', size_pattern: 'Size: (\\w+)' }]],
      bad: ['x', [{}], [{ author: 'a', kind: 'other' }], [{ author: 'a', size_pattern: 'size' }]] },
  },
  docker: {
    containers: { good: [[], [{ label: 'a=b' }, { name: 'job-(?<pid>\\d+)' }]], bad: ['x', [{}], [{ label: 'x', extra: 1 }], [{ name: '(' }]] },
    images: { good: [[], [{ repository: 'app/.*', keep: 2 }]], bad: [[{ repository: '(' }], [{ repository: 'a', keep: -1 }], 'x'] },
  },
  finish: {
    repo: textOrNull,
    gh_host: textOrNull,
    base_branch: textOrNull,
    board_id: textOrNull,
    board_bin: textOrNull,
    pid_file: textOrNull,
    run: textOrNull,
    deploy_workflow: textOrNull,
    deploy_branch: textOrNull,
    task_pattern: { good: [null, '', '#(\\d+)'], bad: ['abc', '(', 1] },
    spec_task_pattern: { good: [null, '', '#(\\d+)'], bad: ['abc', '(', 1] },
    specs_dir: texts,
    board: texts,
    sweep_arg: { good: [[], ['--x']], bad: ['x', [1]] },
    complete: flag,
    intermediate: flag,
    merge_timeout: { good: [null, 30, '30', 0.5], bad: [0, '0', '', ' ', 'abc', -1, true] },
    deploy_timeout: { good: [null, 30, '30', 0.5], bad: [0, '0', '', ' ', 'abc', -1, true] },
    poll_interval: { good: [null, 5, '5'], bad: [0, 2147484, 'x', true] },
    worker_done_timeout: { good: [null, 0, '0', 10], bad: [-1, 'x', '', true] },
  },
  cleanup: {
    repo: textOrNull,
    gh_host: textOrNull,
    run: textOrNull,
    orch_dir: textOrNull,
    previews: textOrNull,
    trash: textOrNull,
    board: textOrNull,
    data_ext: { good: ['csv,tsv', null], bad: [1, ['csv']] },
    queue_days: days,
    state_days: days,
    gh_log_days: days,
    handoff_days: days,
    specs_days: days,
    folder_days: days,
    data_days: days,
    apply: flag,
  },
  worker: {
    commit_check: { good: [true, false], bad: ['false', 0, null] },
    readonly_tools: { good: [[], ['service-inspect', 'logs_read', 'status.v2']], bad: ['service-inspect', [''], ['  '], ['ssh host'], ['--flag'], ['bin/tool'], [1], null] },
    prefer_provider: { good: ['claude', 'codex'], bad: ['grok', '', 'Claude', 1, null] },
  },
  inbox: {
    enabled: { good: [true, false], bad: ['false', 0, null] },
    dooray: inboxAdapter,
    slack: inboxAdapter,
  },
  remote: {
    host: { good: ['homeserver', 'fos-ci.internal', 'h_1'], bad: ['', '-oProxyCommand=x', 'a b', 'user@host', 1, null] },
    commands: { good: [['run-tests\\.ts'], ['a', 'b']], bad: [[], 'run-tests', [''], ['('], [1]] },
    when: { good: ['always', 'busy'], bad: ['never', '', 1, null] },
    slots: { good: [1, 2, 8], bad: [0, -1, 1.5, '2', null] },
    node: { good: ['22', '22.12', '22.12.0'], bad: ['v22', '22.x', '', 22, null] },
    secrets: { good: [[], ['GH_TOKEN', '_X1']], bad: ['GH_TOKEN', ['1A'], ['A-B'], [1], null] },
  },
}
