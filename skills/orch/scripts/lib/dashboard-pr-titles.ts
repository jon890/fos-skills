import { execFile } from 'node:child_process'
import { apiTarget, ghBin } from './gh.ts'
import type { tasksJson } from './dashboard-data.ts'

type Pull = { number: number; title: string }
type Lookup = number | string
type CacheEntry = { until: number; pull: Pull | null }
type Target = NonNullable<ReturnType<typeof apiTarget>>
const BATCH_SIZE = 40
const TITLE_BUDGET_MS = 2_000
const ACTIVE_TTL_MS = 30_000
const FAILED_TTL_MS = 5 * 60_000

function pullOf(value: unknown): Pull | null {
  const p = value as Partial<Pull> | null
  if (!p || typeof p.title !== 'string' || !p.title.trim() || typeof p.number !== 'number' || !Number.isInteger(p.number) || p.number < 1) return null
  return { number: p.number, title: p.title.trim() }
}

function github<T>(repo: string, args: string[]): Promise<T | null> {
  const env = { ...process.env }
  delete env.GH_REPO
  delete env.GH_HOST
  // 비동기로 읽고 orch 의 디스크 캐시는 쓰지 않는다.
  return new Promise(resolve => {
    execFile(ghBin(), args, { cwd: repo, env, timeout: 2_500, killSignal: 'SIGKILL' }, (_error, stdout) => {
      try { resolve(JSON.parse(stdout)) } catch { resolve(null) }
    })
  })
}

async function repositoryTarget(repo: string): Promise<Target | null> {
  // gh 가 SSH 별칭까지 해석해 준 실제 저장소 주소를 쓴다.
  const info = await github<{ url?: string }>(repo, ['repo', 'view', '--json', 'url'])
  return typeof info?.url === 'string' ? apiTarget(info.url) : null
}

// 옛 기록은 번호로, 진행 중인 작업은 열린 PR 의 브랜치로 한꺼번에 조회한다.
async function fetchBatch(repo: string, target: Target | null, keys: Lookup[]): Promise<Array<Pull | null>> {
  if (!target) return keys.map(() => null)
  const fields = keys.map((key, i) => typeof key === 'number'
    ? `p${i}:pullRequest(number:${key}){number title}`
    : `p${i}:pullRequests(headRefName:${JSON.stringify(key)},states:OPEN,first:1,orderBy:{field:CREATED_AT,direction:DESC}){nodes{number title}}`)
  const query = `query($owner:String!,$name:String!){ repository(owner:$owner,name:$name){${fields.join(' ')}}}`
  const [owner, name] = target.slug.split('/')
  const result = await github<{ data?: { repository?: Record<string, { nodes?: unknown[] }> } }>(repo,
    ['api', 'graphql', '--hostname', target.host, '-f', `owner=${owner}`, '-f', `name=${name}`, '-f', `query=${query}`])
  return keys.map((key, i) => {
    const field = result?.data?.repository?.[`p${i}`]
    const pull = pullOf(typeof key === 'number' ? field : field?.nodes?.[0])
    return typeof key === 'number' && pull?.number !== key ? null : pull
  })
}

export function createPrTitleReader() {
  const repos = new Map<string, { cache: Map<Lookup, CacheEntry>; pending: Map<Lookup, Promise<void>>;
    target?: { until: number; value: Promise<Target | null> } }>()
  const workers = Array.from({ length: 4 }, () => Promise.resolve())
  let nextWorker = 0
  return async (groups: ReturnType<typeof tasksJson>, deadline = Infinity): Promise<void> => {
    const pendingJobs = new Set<Promise<void>>()
    const applyTitles = groups.map(group => {
      const done = group.done.filter(task => task.pr && !task.pr_title)
      const active = group.active.filter(task => task.branch)
      const keys = new Set<Lookup>([...done.map(task => task.pr!), ...active.map(task => task.branch)])
      if (!keys.size) return
      let state = repos.get(group.repo)
      if (!state) { state = { cache: new Map(), pending: new Map() }; repos.set(group.repo, state) }
      const { cache, pending } = state
      const now = Date.now()
      const missing = [...keys].filter(key => (cache.get(key)?.until ?? 0) <= now && !pending.has(key))
      // 같은 저장소의 동시 요청도 이미 시작한 조회를 함께 기다린다.
      for (let i = 0; i < missing.length; i += BATCH_SIZE) {
        const batch = missing.slice(i, i + BATCH_SIZE)
        const worker = nextWorker++ % workers.length
        const repoState = state
        const job = workers[worker].then(async () => {
          if (!repoState.target || Date.now() >= repoState.target.until) {
            const entry = { until: Infinity, value: repositoryTarget(group.repo) }
            repoState.target = entry
            entry.until = Date.now() + (await entry.value ? FAILED_TTL_MS : ACTIVE_TTL_MS)
          }
          return fetchBatch(group.repo, await repoState.target.value, batch)
        }).then(pulls => {
          const at = Date.now()
          batch.forEach((key, index) => {
            const pull = pulls[index]
            const ttl = typeof key === 'string' ? ACTIVE_TTL_MS : pull ? Infinity : FAILED_TTL_MS
            cache.set(key, { pull, until: at + ttl })
            pending.delete(key)
          })
        })
        workers[worker] = job
        for (const key of batch) pending.set(key, job)
      }
      for (const key of keys) {
        const job = pending.get(key)
        if (job) pendingJobs.add(job)
      }
      return () => {
        for (const task of [...done, ...active]) {
          const hit = cache.get(task.pr ?? task.branch)
          if (hit?.pull && hit.until > Date.now()) {
            task.title = task.pr_title = hit.pull.title
            task.pr = hit.pull.number
          }
        }
      }
    })
    // 늦게 도착한 제목은 캐시에 남겨 다음 요청에서 쓴다.
    const waitMs = Math.min(TITLE_BUDGET_MS, deadline - Date.now())
    if (pendingJobs.size && waitMs > 0) {
      let timer: ReturnType<typeof setTimeout> | undefined
      try {
        const timeout = new Promise<void>(resolve => { timer = setTimeout(resolve, waitMs) })
        await Promise.race([Promise.all(pendingJobs), timeout])
      } finally { clearTimeout(timer) }
    }
    for (const apply of applyTitles) apply?.()
  }
}
