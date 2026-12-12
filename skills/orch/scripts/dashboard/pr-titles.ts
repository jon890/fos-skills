import { execFile } from 'node:child_process'
import { ghBin } from '../lib/gh.ts'
import type { tasksJson } from '../lib/dashboard-data.ts'

type Pull = { number: number; title: string }
type Lookup = number | string
type CacheEntry = { until: number; pull: Pull | null }
const BATCH_SIZE = 40
const ACTIVE_TTL_MS = 30_000
const FAILED_TTL_MS = 5 * 60_000

function pullOf(value: unknown): Pull | null {
  const p = value as Partial<Pull> | null
  if (!p || typeof p.title !== 'string' || !p.title.trim() || typeof p.number !== 'number' || !Number.isInteger(p.number) || p.number < 1) return null
  return { number: p.number, title: p.title.trim() }
}

// 등록된 저장소에서만 읽는다. 옛 기록은 번호로, 진행 중인 작업은 열린 PR 의 브랜치로 한꺼번에 조회한다.
function fetchBatch(repo: string, keys: Lookup[]): Promise<Array<Pull | null>> {
  const fields = keys.map((key, i) => typeof key === 'number'
    ? `p${i}:pullRequest(number:${key}){number title}`
    : `p${i}:pullRequests(headRefName:${JSON.stringify(key)},states:OPEN,first:1,orderBy:{field:CREATED_AT,direction:DESC}){nodes{number title}}`)
  const query = `query($owner:String!,$name:String!){ repository(owner:$owner,name:$name){${fields.join(' ')}}}`
  const env = { ...process.env }
  delete env.GH_REPO
  return new Promise(resolve => {
    // 비동기로 읽고 orch 의 디스크 캐시는 쓰지 않는다.
    execFile(ghBin(), ['api', 'graphql', '-F', 'owner={owner}', '-F', 'name={repo}', '-f', `query=${query}`],
      { cwd: repo, env, timeout: 2_500, killSignal: 'SIGKILL' }, (_error, stdout) => {
        let data
        try { data = JSON.parse(stdout)?.data?.repository } catch { /* 조회 실패 */ }
        resolve(keys.map((key, i) => {
          const field = data?.[`p${i}`]
          const pull = pullOf(typeof key === 'number' ? field : field?.nodes?.[0])
          return typeof key === 'number' && pull?.number !== key ? null : pull
        }))
      })
  })
}

export function createPrTitleReader() {
  const repos = new Map<string, { cache: Map<Lookup, CacheEntry>; pending: Map<Lookup, Promise<void>> }>()
  const workers = Array.from({ length: 4 }, () => Promise.resolve())
  let nextWorker = 0
  return async (groups: ReturnType<typeof tasksJson>): Promise<void> => {
    await Promise.all(groups.map(async group => {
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
        const job = workers[worker].then(() => fetchBatch(group.repo, batch)).then(pulls => {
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
      await Promise.all(new Set([...keys].map(key => pending.get(key))))
      for (const task of [...done, ...active]) {
        const pull = cache.get(task.pr ?? task.branch)?.pull
        if (pull) { task.title = task.pr_title = pull.title; task.pr = pull.number }
      }
    }))
  }
}
