import { apiTarget } from '../github/gh.ts'
import { github } from '../github/port.ts'
import type { tasksJson } from './dashboard-data.ts'

type Pull = { number: number; title: string }
type Lookup = number | string
type CacheEntry = { until: number; pull: Pull | null }
type Target = NonNullable<ReturnType<typeof apiTarget>>
const BATCH_SIZE = 40
const ACTIVE_TTL_MS = 30_000
const FAILED_TTL_MS = 5 * 60_000

function pullOf(value: unknown): Pull | null {
  const p = value as Partial<Pull> | null
  if (!p || typeof p.title !== 'string' || !p.title.trim() || typeof p.number !== 'number' || !Number.isInteger(p.number) || p.number < 1) return null
  return { number: p.number, title: p.title.trim() }
}

async function repositoryTarget(repo: string): Promise<Target | null> {
  // gh 가 SSH 별칭까지 해석해 준 실제 저장소 주소를 쓴다. 비동기로 읽고 orch 의 디스크 캐시는 쓰지 않는다
  const url = await github().repos.urlAsync(repo)
  return url === null ? null : apiTarget(url)
}

// 옛 기록은 번호로, 진행 중인 작업은 열린 PR 의 브랜치로 한꺼번에 조회한다.
async function fetchBatch(repo: string, target: Target | null, keys: Lookup[]): Promise<Array<Pull | null>> {
  if (!target) return keys.map(() => null)
  const nodes = await github().pulls.titlesAsync(target, keys, repo)
  return keys.map((key, i) => {
    const pull = pullOf(nodes?.[i] ?? null)
    return typeof key === 'number' && pull?.number !== key ? null : pull
  })
}

export function createPrTitleReader() {
  const repos = new Map<string, { cache: Map<Lookup, CacheEntry>; pending: Set<Lookup>; target?: { until: number; value: Promise<Target | null> } }>()
  const workers = Array.from({ length: 4 }, () => Promise.resolve())
  let nextWorker = 0
  return (groups: ReturnType<typeof tasksJson>): boolean => {
    let reading = false
    for (const group of groups) {
      const done = group.done.filter((task) => task.pr && !task.pr_title)
      const active = group.active.filter((task) => task.branch)
      const keys = new Set<Lookup>([...done.map((task) => task.pr!), ...active.map((task) => task.branch)])
      if (!keys.size) continue
      let state = repos.get(group.repo)
      if (!state) {
        state = { cache: new Map(), pending: new Set() }
        repos.set(group.repo, state)
      }
      const { cache, pending } = state
      const now = Date.now()
      const missing = [...keys].filter((key) => (cache.get(key)?.until ?? 0) <= now && !pending.has(key))
      // 같은 저장소의 동시 요청도 이미 시작한 조회를 함께 기다린다.
      for (let i = 0; i < missing.length; i += BATCH_SIZE) {
        const batch = missing.slice(i, i + BATCH_SIZE)
        const worker = nextWorker++ % workers.length
        const repoState = state
        const job = workers[worker]
          .then(async () => {
            if (!repoState.target || Date.now() >= repoState.target.until) {
              const entry = { until: Infinity, value: repositoryTarget(group.repo) }
              repoState.target = entry
              entry.until = Date.now() + ((await entry.value) ? FAILED_TTL_MS : ACTIVE_TTL_MS)
            }
            return fetchBatch(group.repo, await repoState.target.value, batch)
          })
          .then((pulls) => {
            const at = Date.now()
            batch.forEach((key, index) => {
              const pull = pulls[index]
              const ttl = typeof key === 'string' ? ACTIVE_TTL_MS : pull ? Infinity : FAILED_TTL_MS
              cache.set(key, { pull, until: at + ttl })
              pending.delete(key)
            })
          })
        workers[worker] = job
        for (const key of batch) pending.add(key)
      }
      if ([...keys].some((key) => pending.has(key))) reading = true
      for (const task of [...done, ...active]) {
        const hit = cache.get(task.pr ?? task.branch)
        if (hit?.pull && hit.until > now) {
          task.title = task.pr_title = hit.pull.title
          task.pr = hit.pull.number
        }
      }
    }
    return reading
  }
}
