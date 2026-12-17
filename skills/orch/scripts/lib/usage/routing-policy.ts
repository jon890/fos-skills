// 하루 재계산이 저장할 배정 비율과 기본 후보 변경.
// 계약은 docs/features/adaptive-routing/design.md 의 「배정 비율」과 「기본 후보」다.
// 순위 식은 core/routing-score.ts 가 소유한다. 이 파일은 순위 결과를 다시 해석하지 않는다.
//
// 스냅샷: 머신 폴더의 routing-policy.json. git 에 두지 않는다.
//     recalculated_at   성공한 재계산 시각(ms). 목록이나 단가, 모델 표, 순위 스냅샷을 읽지 못하면 파일을 쓰지 않아 시각이 그대로다.
//     account_id         목록을 읽은 Codex 계정 id. 시스템 기본은 null.
//     catalog            허용 후보 {agent, model, effort}. effort 가 없으면 null.
//     rows               모델 표 행마다 하나.
//     id                 모델 표 행 id.
//     calculated_at      그 행을 계산한 시각(ms). 순위를 읽지 못한 행은 이전 시각을 유지한다.
//     held_reason        그 행의 순위를 읽지 못한 이유. 계산에 성공하면 null.
//     size_weights       순위 입력의 크기 비중.
//     period             순위 입력의 기간.
//     candidates         agent, model, effort, ratio, rank, verdict, issues, weighted_cost, by_size, 전체 및 작업 구간의 실측.
//     distribution       ready 또는 withheld. 비율을 만들지 않으면 withheld 이고 ratio 는 null.
//     default_candidate  현재 기본 후보.
//     previous_default   직전에 바꾼 기본 후보. 한 번도 바꾸지 않았으면 null.
//     changed_at         기본 후보를 바꾼 시각(ms).
//     change_reason      기본 후보를 바꾼 이유.
//     history            {from, to, at, reason}. 바꿀 때만 뒤에 더한다.
//     policy_version     행 id, calculated_at, 후보 키와 비율과 순위, 기본 후보를 SHA-256 한 hex. 유지한 행은 이전 해시다.
// 쓰기는 routing-policy.json.lock 을 잡은 뒤 파일을 다시 읽고, 임시 파일에 쓴 다음 rename 한다.
// 재계산 시각부터 24시간이 지나기 전에는 단가, Codex 목록, 시작 기록, 순위 스냅샷을 읽지 않는다.
// 그 시각이 지나면 Codex 목록 캐시와 계정 홈 캐시를 비운 뒤 목록을 다시 읽는다.
// 단가 파일을 읽지 못하면 이전 스냅샷을 유지한다. 파일은 읽었는데 단가 절이 없으면 빈 단가로 계산한다.
// 시작 이력은 추천 스냅샷과 같이 저장소마다 ORCH_DIR 을 가른다. 홈이 아닌 저장소는 그 값을 지운 뒤 읽는다.
import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { withFileLock } from '../../../../../modules/file-lock.ts'
import { collectRoutingCohorts, type CohortCandidate, type RoutingCohorts, type Worker } from '../../core/routing-candidates.ts'
import { canonicalEffort, canonicalModel, compareGeneration, FAMILY_IDS, parseModel, sameCandidate } from '../../core/model-names.ts'
import { rankRoutingCohorts, type RankedCohort } from '../../core/routing-score.ts'
import type { Prices } from '../../core/task-cost.ts'
import { chooseGeneration, forgetCodexModels, isCurrent, readCodexModels, type CodexList, type CodexModel } from '../accounts/model-generation.ts'
import { launchLimits, SYSTEM_ACCOUNT } from '../accounts/launch-limits.ts'
import { readSelectionTable } from '../accounts/limit-table.ts'
import { selectedCodexAccount } from '../accounts/worker-account.ts'
import { launchHistory } from '../launch/launch-history.ts'
import { machineDir } from '../machine/machine.ts'
import { modelPolicies } from '../spec/selection.ts'
import { listRepos, recommendationSnapshot, withRepoEnv } from './dashboard-data.ts'
import { loadModelPrices } from './model-prices.ts'
import { WATCH_MS } from '../../loop/model-watch.ts'
import { log, oneLine } from '../../loop/steps/shared.ts'

export type PolicyCandidate = { agent: string; model: string; effort: string | null }

export type RankedShare = PolicyCandidate & { rank: number | null }

export type RatioRow = { status: 'ready'; shares: Array<RankedShare & { ratio: number }> } | { status: 'withheld' }

export type DefaultChange = { from: PolicyCandidate; to: PolicyCandidate; at: number; reason: string }

const SOLE_FIRST_REASON = '품질 기준을 통과한 단독 1위'

const ranked = (rank: number | null): rank is number => rank !== null && Number.isInteger(rank) && rank >= 1

// 에이전트, 모델, effort 오름차순. effort 가 없으면 같은 모델의 다른 effort 뒤에 둔다.
function compareCandidate(a: PolicyCandidate, b: PolicyCandidate): number {
  if (a.agent !== b.agent) return a.agent < b.agent ? -1 : 1
  if (a.model !== b.model) return a.model < b.model ? -1 : 1
  if (a.effort === b.effort) return 0
  if (a.effort === null) return 1
  if (b.effort === null) return -1
  return a.effort < b.effort ? -1 : 1
}

// 허용 후보의 순위만으로 배정 비율을 만든다. 저장된 값을 합으로 나누지 않고, 마지막 후보에 나머지를 몰지 않는다.
export function assignRatios(candidates: RankedShare[], unrankedReceiver: PolicyCandidate | null): RatioRow {
  if (candidates.length === 0) return { status: 'withheld' }
  const shares = [...candidates].sort(compareCandidate)
  const explore = 0.1 / shares.length
  const weighted = shares.filter((candidate): candidate is RankedShare & { rank: number } => ranked(candidate.rank))
  if (weighted.length === 0) {
    if (!unrankedReceiver || !shares.some((candidate) => sameCandidate(candidate, unrankedReceiver))) return { status: 'withheld' }
    return {
      status: 'ready',
      shares: shares.map((candidate) => ({ ...candidate, ratio: explore + (sameCandidate(candidate, unrankedReceiver) ? 0.9 : 0) })),
    }
  }
  const weightSum = weighted.reduce((sum, candidate) => sum + 1 / candidate.rank, 0)
  return {
    status: 'ready',
    shares: shares.map((candidate) => ({
      ...candidate,
      ratio: explore + (ranked(candidate.rank) ? (0.9 * (1 / candidate.rank)) / weightSum : 0),
    })),
  }
}

// 품질 기준을 통과한 단독 1위만 기본 후보를 바꾼다. 공동 1위는 호출자가 soleFirst 에 null 을 넘긴다.
export function nextDefault(current: PolicyCandidate, soleFirst: PolicyCandidate | null, at: number): { default: PolicyCandidate; changed: DefaultChange | null } {
  if (!soleFirst || sameCandidate(soleFirst, current)) return { default: current, changed: null }
  return { default: soleFirst, changed: { from: current, to: soleFirst, at, reason: SOLE_FIRST_REASON } }
}

const GROK_SEED: PolicyCandidate = { agent: 'grok', model: 'grok-4.7', effort: 'high' }

export type StartRow = { agent: string; model: string; effort: string | null; account: string | null }

export type CatalogResult = { status: 'ready'; catalog: PolicyCandidate[] } | { status: 'keep-snapshot' }

// 하루 호출만 Claude 관측의 소속 키를 계열 정식 id 로 바꾼다. 단가 계산에 넘기기 전의 모델 문자열은 바꾸지 않는다.
export function claudeMembership(worker: Worker): Worker {
  if (worker.agent !== 'claude') return worker
  const parsed = parseModel(worker.model)
  if (!parsed || parsed.provider !== 'claude' || !FAMILY_IDS[parsed.family]) return worker
  return { ...worker, model: FAMILY_IDS[parsed.family] }
}

function dedupe(candidates: PolicyCandidate[]): PolicyCandidate[] {
  const out: PolicyCandidate[] = []
  for (const candidate of candidates) {
    if (!candidate.agent || !candidate.model) continue
    if (out.some((existing) => sameCandidate(existing, candidate))) continue
    out.push({ agent: candidate.agent, model: candidate.model, effort: candidate.effort })
  }
  out.sort(compareCandidate)
  return out
}

// 현재 세대만 넣는다. 계열과 effort 마다 그 effort 를 지원하는 가장 새로운 slug 하나다.
function codexCandidates(models: CodexModel[]): PolicyCandidate[] {
  const out: PolicyCandidate[] = []
  const families = new Map<string, CodexModel[]>()
  for (const model of models.filter(isCurrent)) {
    const parsed = parseModel(model.slug)
    if (!parsed || parsed.provider !== 'codex') {
      for (const effort of model.efforts) out.push({ agent: 'codex', model: model.slug, effort: canonicalEffort(effort) })
      continue
    }
    const group = families.get(parsed.family) ?? []
    group.push(model)
    families.set(parsed.family, group)
  }
  for (const group of families.values()) {
    for (const effort of new Set(group.flatMap((model) => model.efforts))) {
      let best: { slug: string; generation: number[] | null } | null = null
      for (const model of group) {
        if (!model.efforts.includes(effort)) continue
        const generation = parseModel(model.slug)?.generation ?? null
        if (!best || compareGeneration(generation, best.generation) > 0) best = { slug: model.slug, generation }
      }
      if (best) out.push({ agent: 'codex', model: best.slug, effort: canonicalEffort(effort) })
    }
  }
  return out
}

function claudeSeed(table: string): PolicyCandidate[] {
  const out: PolicyCandidate[] = []
  for (const policy of modelPolicies(table).values()) {
    for (const worker of policy.workers) {
      if (worker.agent !== 'claude' || !worker.model) continue
      const parsed = parseModel(worker.model)
      if (!parsed || parsed.provider !== 'claude' || !FAMILY_IDS[parsed.family]) continue
      out.push({ agent: 'claude', model: FAMILY_IDS[parsed.family], effort: canonicalEffort(worker.effort) })
    }
  }
  return out
}

function keepAccount(row: StartRow, account: string): boolean {
  if (account === SYSTEM_ACCOUNT) return row.account == null || row.account === SYSTEM_ACCOUNT
  return row.account === account
}

function fromStart(row: StartRow): PolicyCandidate | null {
  if (row.agent === 'claude') {
    const parsed = parseModel(row.model)
    if (!parsed || parsed.provider !== 'claude' || !FAMILY_IDS[parsed.family]) return null
    return { agent: 'claude', model: FAMILY_IDS[parsed.family], effort: canonicalEffort(row.effort) }
  }
  if (row.agent === 'grok') {
    const model = canonicalModel(row.model)
    if (!model) return null
    return { agent: 'grok', model, effort: canonicalEffort(row.effort) }
  }
  return null
}

function matchedStarts(rows: StartRow[], agent: 'claude' | 'grok', account: string): PolicyCandidate[] {
  const out: PolicyCandidate[] = []
  for (const row of rows) {
    if (row.agent !== agent || !keepAccount(row, account)) continue
    const candidate = fromStart(row)
    if (candidate) out.push(candidate)
  }
  return out
}

// Codex 목록 실패만 이전 스냅샷 전체를 남긴다. 시작 기록 실패는 starts 가 null 이고 Claude 와 Grok 만 이전 후보를 쓴다.
export function buildCatalog(input: {
  table: string
  codex: CodexList
  starts: StartRow[] | null
  previous: PolicyCandidate[]
  selectedAccount: (agent: 'claude' | 'grok') => string | null
}): CatalogResult {
  if (input.codex.failure !== null || input.codex.models === null) return { status: 'keep-snapshot' }
  const previousClaude = input.previous.filter((candidate) => candidate.agent === 'claude')
  const previousGrok = input.previous.filter((candidate) => candidate.agent === 'grok')
  let claude = previousClaude
  const grok = [GROK_SEED, ...previousGrok]
  if (input.starts !== null) {
    const claudeAccount = input.selectedAccount('claude')
    claude = claudeAccount === null ? previousClaude : [...claudeSeed(input.table), ...matchedStarts(input.starts, 'claude', claudeAccount)]
    const grokAccount = input.selectedAccount('grok')
    if (grokAccount !== null) grok.push(...matchedStarts(input.starts, 'grok', grokAccount))
  }
  return { status: 'ready', catalog: dedupe([...claude, ...codexCandidates(input.codex.models), ...grok]) }
}

export type StoredCandidate = {
  agent: string
  model: string
  effort: string | null
  ratio: number | null
  rank: number | null
  verdict: string | null
  issues: ReturnType<typeof rankRoutingCohorts>['candidates'][number]['issues']
  weighted_cost: number | null
  by_size: CohortCandidate['by_size']
} & Partial<Omit<RankedCohort, keyof PolicyCandidate | 'rank' | 'verdict' | 'issues' | 'weighted_cost' | 'by_size'>>

export type StoredRow = {
  id: string
  calculated_at: number | null
  held_reason: string | null
  size_weights: RoutingCohorts['size_weights'] | null
  period: RoutingCohorts['period'] | null
  candidates: StoredCandidate[] | null
  distribution: 'ready' | 'withheld'
  default_candidate: PolicyCandidate | null
  previous_default: PolicyCandidate | null
  changed_at: number | null
  change_reason: string | null
  history: DefaultChange[] | null
  policy_version: string | null
}

export type Snapshot = { recalculated_at: number; account_id: string | null; catalog: PolicyCandidate[]; rows: StoredRow[] }

type Ranked = ReturnType<typeof rankRoutingCohorts>

export type RefreshInput = {
  now?: number
  file?: string
  codexList?: () => CodexList
  starts?: () => StartRow[] | null
  prices?: () => Prices
  table?: () => string
  snapshot?: (now: number, prices: Prices, table: string) => ReturnType<typeof recommendationSnapshot>
  accountId?: () => string | null
  selectedAccount?: (agent: 'claude' | 'grok') => string | null
  rank?: (rowId: string, input: RoutingCohorts) => Ranked
  log?: (line: string) => void
  // 테스트가 목록 캐시 비우기를 센다. 없으면 forgetCodexModels 라 프로세스 캐시와 계정 홈을 비운다.
  resetCodex?: () => void
  // 테스트가 단가 파일 경로를 정한다. prices 가 있으면 그 함수를 쓰고 이 경로는 보지 않는다.
  priceFile?: string
}

function pricesOf(input: RefreshInput, writeLog: (line: string) => void): Prices | null {
  if (input.prices) return input.prices()
  const loaded = loadModelPrices(input.priceFile)
  if (loaded.ok) return loaded.prices
  writeLog('ROUTING-POLICY-FAIL 단가표를 읽지 못했다')
  return null
}

function isCandidate(value: unknown): value is PolicyCandidate {
  if (!value || typeof value !== 'object') return false
  const row = value as PolicyCandidate
  return typeof row.agent === 'string' && typeof row.model === 'string' && (row.effort === null || typeof row.effort === 'string')
}

export function readRoutingPolicy(file = join(machineDir(), 'routing-policy.json')): Snapshot | null {
  try {
    const raw = JSON.parse(readFileSync(file, 'utf8')) as unknown
    if (!raw || typeof raw !== 'object') return null
    const body = raw as Snapshot
    if (typeof body.recalculated_at !== 'number' || !Array.isArray(body.catalog) || !Array.isArray(body.rows)) return null
    return { ...body, catalog: body.catalog.filter(isCandidate) }
  } catch {
    return null
  }
}

// 추천 탭과 명령은 저장된 행에서 순위를 읽는다. 공란인 이전 스냅샷의 집계는 그대로 둔다.
export function routingRecommendation(snapshot: Snapshot | null, row: string | null, table = readSelectionTable(), fallback = false) {
  const policies = modelPolicies(table)
  const rows = [...policies.keys()]
  const chosen = row && policies.has(row) ? row : row && !fallback ? null : (rows[0] ?? null)
  const stored = snapshot?.rows.find((entry) => entry?.id === chosen)
  const { id: _id, candidates: saved, ...policy } = stored ?? holdRow(chosen ?? '', undefined, null)
  const candidates = [...(saved ?? [])].sort((a, b) => (a.rank ?? Infinity) - (b.rank ?? Infinity) || compareCandidate(a, b))
  const recommendations = candidates.filter(({ rank }) => rank === 1)
  const tableDefault = chosen ? policies.get(chosen)!.workers[0] : null
  return {
    rows,
    row: chosen,
    ...policy,
    default_candidate: stored?.calculated_at != null ? policy.default_candidate : (tableDefault ?? null),
    candidates,
    recommendations,
    top: recommendations[0] ?? null,
  }
}

function writeSnapshot(file: string, snapshot: Snapshot): void {
  mkdirSync(dirname(file), { recursive: true })
  const tmp = `${file}.${process.pid}.tmp`
  writeFileSync(tmp, `${JSON.stringify(snapshot, null, 2)}\n`)
  renameSync(tmp, file)
}

function policyVersion(id: string, calculatedAt: number, candidates: StoredCandidate[], current: PolicyCandidate | null): string {
  const keys = [...candidates].sort(compareCandidate).map((candidate) => ({ agent: candidate.agent, model: candidate.model, effort: candidate.effort, ratio: candidate.ratio, rank: candidate.rank }))
  const currentKey = current ? { agent: current.agent, model: current.model, effort: current.effort } : null
  return createHash('sha256')
    .update(JSON.stringify({ id, calculated_at: calculatedAt, candidates: keys, default: currentKey }))
    .digest('hex')
}

function allowedFor(rowId: string, table: string, catalog: PolicyCandidate[]): PolicyCandidate[] {
  if (rowId !== 'security-review') return catalog
  const worker = modelPolicies(table)
    .get(rowId)
    ?.workers.find((item) => item.agent === 'claude' && parseModel(item.model)?.family === 'sonnet' && canonicalEffort(item.effort) === 'high')
  if (!worker) return []
  return [{ agent: 'claude', model: FAMILY_IDS.sonnet, effort: 'high' }]
}

// 이력이 없으면 표의 첫 후보를 세대와 정식 id 로 바꾼 값이다. Codex 는 chooseGeneration 이 null 이면 표 slug 를 쓴다.
function tableFirst(table: string, rowId: string, models: CodexModel[]): PolicyCandidate | null {
  const worker = modelPolicies(table).get(rowId)?.workers[0]
  if (!worker?.agent || !worker.model) return null
  const effort = canonicalEffort(worker.effort)
  if (worker.agent === 'claude') {
    const parsed = parseModel(worker.model)
    if (!parsed || parsed.provider !== 'claude' || !FAMILY_IDS[parsed.family]) return null
    return { agent: 'claude', model: FAMILY_IDS[parsed.family], effort }
  }
  if (worker.agent === 'codex') {
    const choice = chooseGeneration(worker.model, effort, models)
    return { agent: 'codex', model: choice ? choice.generation.to : worker.model, effort }
  }
  if (worker.agent === 'grok') {
    const model = canonicalModel(worker.model)
    return model ? { agent: 'grok', model, effort } : null
  }
  return null
}

function findRanked(candidates: Ranked['candidates'], key: PolicyCandidate): Ranked['candidates'][number] | undefined {
  return candidates.find((candidate) => candidate.agent && candidate.model && sameCandidate(candidate, key))
}

function storedOf(
  candidate: CohortCandidate | RankedCohort,
  ratio: number | null,
  rank: number | null,
  verdict: string | null,
  issues: StoredCandidate['issues'],
  weighted: number | null,
): StoredCandidate | null {
  if (!candidate.agent || !candidate.model) return null
  return { ...candidate, agent: candidate.agent, model: candidate.model, ratio, rank, verdict, issues, weighted_cost: weighted }
}

function storedCandidates(ranked: Ranked['candidates'], pre: CohortCandidate[], allowed: PolicyCandidate[], ratios: RatioRow): StoredCandidate[] {
  const ratioOf = (key: PolicyCandidate): number | null => {
    if (ratios.status !== 'ready' || !allowed.some((candidate) => sameCandidate(candidate, key))) return null
    return ratios.shares.find((candidate) => sameCandidate(candidate, key))?.ratio ?? null
  }
  const out: StoredCandidate[] = []
  const push = (candidate: StoredCandidate | null) => {
    if (candidate && !out.some((existing) => sameCandidate(existing, candidate))) out.push(candidate)
  }
  for (const candidate of ranked) {
    const key = candidate.agent && candidate.model ? { agent: candidate.agent, model: candidate.model, effort: candidate.effort } : null
    push(storedOf(candidate, key ? ratioOf(key) : null, candidate.rank, candidate.verdict, candidate.issues, candidate.weighted_cost))
  }
  for (const candidate of allowed) {
    if (out.some((existing) => sameCandidate(existing, candidate))) continue
    const base = pre.find((item) => item.agent && item.model && sameCandidate(item, candidate))
    if (!base) continue
    push(storedOf(base, ratioOf(candidate), null, null, [], null))
  }
  out.sort(compareCandidate)
  return out
}

function holdRow(id: string, previous: StoredRow | undefined, reason: string | null): StoredRow {
  if (previous) return { ...previous, id, held_reason: reason }
  return {
    id,
    calculated_at: null,
    held_reason: reason,
    size_weights: null,
    period: null,
    candidates: null,
    distribution: 'withheld',
    default_candidate: null,
    previous_default: null,
    changed_at: null,
    change_reason: null,
    history: null,
    policy_version: null,
  }
}

function finishRow(id: string, now: number, allowed: PolicyCandidate[], cohorts: RoutingCohorts, ranked: Ranked, previous: StoredRow | undefined, table: string, models: CodexModel[]): StoredRow {
  const history = previous?.history ?? []
  const current = history.length > 0 ? (previous?.default_candidate ?? null) : tableFirst(table, id, models)
  const receiver = current && allowed.some((candidate) => sameCandidate(candidate, current)) ? current : null
  const shares = allowed.map((candidate) => ({ ...candidate, rank: findRanked(ranked.candidates, candidate)?.rank ?? null }))
  const ratios = assignRatios(shares, receiver)
  const candidates = storedCandidates(ranked.candidates, cohorts.candidates, allowed, ratios)
  const firsts = ranked.candidates.filter(
    (candidate) => candidate.rank === 1 && candidate.verdict === null && candidate.agent && candidate.model && allowed.some((item) => sameCandidate(item, candidate)),
  )
  const winner = firsts[0]
  const sole = firsts.length === 1 && winner?.agent && winner.model ? { agent: winner.agent, model: winner.model, effort: winner.effort } : null
  let defaultCandidate = current
  let previousDefault = previous?.previous_default ?? null
  let changedAt = previous?.changed_at ?? null
  let changeReason = previous?.change_reason ?? null
  let nextHistory = [...history]
  if (current && sole) {
    const changed = nextDefault(current, sole, now)
    defaultCandidate = changed.default
    if (changed.changed) {
      nextHistory = [...nextHistory, changed.changed]
      previousDefault = changed.changed.from
      changedAt = changed.changed.at
      changeReason = changed.changed.reason
    }
  }
  return {
    id,
    calculated_at: now,
    held_reason: null,
    size_weights: cohorts.size_weights,
    period: cohorts.period,
    candidates,
    distribution: ratios.status,
    default_candidate: defaultCandidate,
    previous_default: previousDefault,
    changed_at: changedAt,
    change_reason: changeReason,
    history: nextHistory,
    policy_version: policyVersion(id, now, candidates, defaultCandidate),
  }
}

function rowsOf(
  table: string,
  catalog: PolicyCandidate[],
  models: CodexModel[],
  snap: ReturnType<typeof recommendationSnapshot>,
  now: number,
  prices: Prices,
  previous: StoredRow[],
  rank: (rowId: string, input: RoutingCohorts) => Ranked,
): StoredRow[] {
  const rows: StoredRow[] = []
  for (const id of modelPolicies(table).keys()) {
    const before = previous.find((row) => row.id === id)
    const allowed = allowedFor(id, table, catalog)
    try {
      const cohorts = collectRoutingCohorts(snap.records, snap.assignments, allowed, id, { now, prices, factor: snap.factor }, claudeMembership)
      rows.push(finishRow(id, now, allowed, cohorts, rank(id, cohorts), before, table, models))
    } catch (error) {
      rows.push(holdRow(id, before, oneLine(error)))
    }
  }
  return rows
}

type StartLaunch = Pick<ReturnType<typeof launchHistory>[number], 'effective' | 'account'>

// 홈이 아닌 저장소는 ORCH_DIR 을 지운 뒤 읽는다. 절대경로 ORCH_DIR 이 모든 저장소에 같게 적용되지 않게 한다.
export function collectStarts(repos: Array<{ path: string; home: boolean }>, read: (repo: string) => StartLaunch[]): StartRow[] {
  const rows: StartRow[] = []
  for (const repo of repos) {
    for (const launch of withRepoEnv(repo.home, () => read(repo.path))) {
      const effective = launch.effective
      const model = effective?.modelId ?? effective?.model
      if (!effective || effective.model_unverified || !model) continue
      if (effective.agent !== 'claude' && effective.agent !== 'grok') continue
      rows.push({ agent: effective.agent, model, effort: canonicalEffort(effective.effort), account: launch.account ?? null })
    }
  }
  return rows
}

function defaultStarts(): StartRow[] {
  return collectStarts(listRepos(null), launchHistory)
}

function readStarts(input: RefreshInput): StartRow[] | null {
  try {
    return input.starts ? input.starts() : defaultStarts()
  } catch {
    return null
  }
}

// 루프가 모델 감지 다음에 인자 없이 부른다. 실패는 로그한 뒤 삼키고 파일을 덮지 않는다.
export function refreshRoutingPolicy(input: RefreshInput = {}): void {
  const now = input.now ?? Date.now()
  const file = input.file ?? join(machineDir(), 'routing-policy.json')
  const writeLog = input.log ?? log
  try {
    withFileLock(file, () => {
      const previous = readRoutingPolicy(file)
      if (previous && now - previous.recalculated_at < WATCH_MS) return
      const resetCodex = input.resetCodex ?? forgetCodexModels
      resetCodex()
      const codex = (input.codexList ?? readCodexModels)()
      if (codex.failure !== null || codex.models === null) {
        writeLog('ROUTING-POLICY-FAIL Codex 목록을 읽지 못했다')
        return
      }
      const table = (input.table ?? readSelectionTable)()
      const prices = pricesOf(input, writeLog)
      if (!prices) return
      const snap = (input.snapshot ?? ((at, price, text) => recommendationSnapshot({ now: at, prices: price, home: null, table: text })))(now, prices, table)
      const catalog = buildCatalog({
        table,
        codex,
        starts: readStarts(input),
        previous: previous?.catalog ?? [],
        selectedAccount: input.selectedAccount ?? ((agent) => launchLimits(false, now).account(agent)),
      })
      if (catalog.status === 'keep-snapshot') {
        writeLog('ROUTING-POLICY-FAIL Codex 목록을 읽지 못했다')
        return
      }
      const rows = rowsOf(table, catalog.catalog, codex.models, snap, now, prices, previous?.rows ?? [], input.rank ?? ((_, cohorts) => rankRoutingCohorts(cohorts)))
      writeSnapshot(file, { recalculated_at: now, account_id: (input.accountId ?? (() => selectedCodexAccount().id))(), catalog: catalog.catalog, rows })
    })
  } catch (error) {
    writeLog(`ROUTING-POLICY-FAIL ${oneLine(error)}`)
  }
}
