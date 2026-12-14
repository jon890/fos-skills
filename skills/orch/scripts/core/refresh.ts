import type { UpToDateWhen } from './config-keys.ts'
import { readKeys } from './config-zone.ts'
import type { Config } from './config.ts'
import { judge } from './overlap.ts'
import type { JudgeOptions, SharedGroup } from './overlap.ts'

export type RefreshSettings = {
  slots: number
  workerPaths: RegExp | null
  upToDate: boolean
  when: 'always' | 'overlap'
  judge: JudgeOptions & { sharedPaths: string; sharedGroups: SharedGroup[]; unitPrefix: string; docsGlobs: string[]; groups: string[][] }
}
export function refreshSettings(config: Config): RefreshSettings {
  const slots = readKeys(config, 'pipeline', ['refresh_slots']).refresh_slots
  const off: RefreshSettings = {
    slots: 0,
    workerPaths: null,
    upToDate: false,
    when: 'always',
    judge: { sharedPaths: '', sharedGroups: [], unitPrefix: 'modules/', docsGlobs: [], groups: [] },
  }
  // 끈 저장소에서는 나머지 키를 읽지 않는다. 다른 명령이 검사하는 키의 오류로 루프가 멈추지 않게 한다
  if (slots === 0) return off
  // queue 절의 모르는 키를 refresh_worker_paths 보다 먼저 본다(옮기기 전 순서)
  readKeys(config, 'queue', [])
  // slots 가 0 이 아닐 때만 읽는다(design.md 「명령마다 다른 너그러운 읽기」 의 1)
  const workerPaths = readKeys(config, 'pipeline', ['refresh_worker_paths']).refresh_worker_paths ?? null
  // 꼴은 키 정의 표의 refresh 꼴이다. null 을 기본값으로 보는 키가 머지 큐 옵션과 다르다
  const queue = readKeys(config, 'queue', ['require_up_to_date', 'up_to_date_when', 'shared_paths', 'unit_prefix', 'docs_glob', 'unit_groups', 'shared_groups'], { reader: 'refresh' })
  return {
    slots,
    workerPaths,
    upToDate: queue.require_up_to_date,
    when: queue.up_to_date_when as UpToDateWhen,
    judge: {
      sharedPaths: queue.shared_paths ?? '',
      sharedGroups: queue.shared_groups ?? [],
      unitPrefix: queue.unit_prefix,
      docsGlobs: (queue.docs_glob ?? '').split(',').filter((g) => g),
      groups: queue.unit_groups ?? [],
    },
  }
}

// PR 이 갈라진 뒤 양쪽에서 바뀐 파일. 이름 바꾸기는 옛 경로와 새 경로를 따로 센다(overlap_units.ts 와 같다).
// behind 는 head 가 base 를 품지 않는다는 뜻이다. 두 커밋은 로컬에 있어야 한다
export type ForkFiles = { behind: boolean; pr: string[]; base: string[] }

export type Verdict = { action: 'skip'; reason: string } | { action: 'update'; reason: string } | { action: 'worker'; reason: string; files: string[] }

export function verdict(files: ForkFiles, settings: RefreshSettings): Verdict {
  if (!files.behind) return { action: 'skip', reason: '최신' }
  let reason = 'base 에 뒤처졌다'
  if (settings.when === 'overlap') {
    const judged = judge(files.pr, files.base, settings.judge)
    if (!judged.update) return { action: 'skip', reason: '겹치지 않아 머지 큐가 바로 머지한다' }
    reason = judged.reason
  }
  const paths = settings.workerPaths
  if (paths) {
    const theirs = new Set(files.base)
    const both = [...new Set(files.pr)].filter((file) => theirs.has(file) && paths.test(file)).sort()
    if (both.length > 0) return { action: 'worker', reason: `양쪽이 바꾼 worker 판단 파일: ${both.join(', ')}`, files: both }
  }
  return { action: 'update', reason }
}

// 도는 큐에서 이 PR 보다 앞에 있고 겹치는 PR 의 번호. 없으면 null. queue 는 차례 기록의 남은 PR 이고, changed 는 그 PR 이 바꾼 파일이다
export function aheadInQueue(
  number: number,
  files: ForkFiles,
  queue: readonly number[],
  changed: (pr: number) => string[] | null,
  settings: RefreshSettings,
): number | null {
  const at = queue.indexOf(number)
  const ahead = at >= 0 ? queue.slice(0, at) : queue
  for (const other of ahead) {
    if (settings.when === 'always') return other
    const theirs = changed(other)
    // 읽지 못한 PR 은 겹친 것으로 본다. 미루는 쪽이 잃는 것은 한 틱이지만, 거는 쪽은 runner 를 쓴다
    if (theirs === null || judge(files.pr, theirs, settings.judge).update) return other
  }
  return null
}

// 기록 형식과 파일 읽기·쓰기는 lib/queue/refresh.ts 머리 주석의 「기록」 을 따른다.
export type RefreshRecord = { base: string; from: string; at: string; action: 'update' | 'worker'; value: string }
export function isRecord(value: unknown): value is RefreshRecord {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const row = value as Record<string, unknown>
  return (
    typeof row.base === 'string' && typeof row.from === 'string' && typeof row.at === 'string' &&
    (row.action === 'update' || row.action === 'worker') && typeof row.value === 'string'
  )
}

// 루프가 건 최신화 가운데 CI 가 아직 도는 것으로 셀 기록인지. head 는 그 PR 의 지금 HEAD, ci 는 이번 틱의 CI 상태다.
// update 를 건 뒤 HEAD 가 아직 그대로면 GitHub 가 합치는 중이다(10분까지). HEAD 가 바뀐 뒤에는 CI 가 pending 인 동안이다.
// 3시간 넘은 기록은 세지 않는다. CI 가 붙지 않은 채 남은 기록이 자리를 계속 쥐지 않게 한다
export const LANDING_MS = 10 * 60_000

export const IN_FLIGHT_MS = 3 * 60 * 60_000

export function inFlight(record: RefreshRecord, head: string, ci: 'passed' | 'failed' | 'pending' | null, nowMs: number): boolean {
  if (record.value === 'failed' || record.value === 'orphan') return false
  const age = nowMs - Date.parse(record.at)
  if (!Number.isFinite(age) || age > IN_FLIGHT_MS) return false
  if (head === record.from) return record.action === 'update' && age <= LANDING_MS
  return ci === 'pending' || ci === null
}
