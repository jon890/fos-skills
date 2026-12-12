// orch dashboard: 실측 기록과 세션 기록을 읽는 읽기 전용 로컬 화면(smart-routing 스펙 REQ6, REQ7, DECISION7, DECISION16).
// 계약은 docs/features/smart-routing/design.md 의 「화면 API」 와 「실패와 일관성」 이다. 탭마다 JSON 은 lib/dashboard-data.ts 가 만든다.
//
// 접속 제한(설계 결정 「로컬 화면 서버의 접속 제한」): 127.0.0.1 에만 묶어 다른 머신에서 열리지 않는다.
//     Host 머리가 127.0.0.1:<포트> 나 localhost:<포트> 가 아니면 403 이다. 다른 사이트가 이름을 이 맥 주소로 바꿔 붙여(DNS rebinding) 기록을 읽지 못하게 한다.
//     한도 판독(추천 탭의 한도 소진)은 띄우기와 같은 lib/launch-limits.ts 로 읽고 5분 기억한다.
//     GET 과 HEAD 밖의 메서드는 405 다. 서버는 파일을 쓰지 않고 GitHub 를 부르지 않는다. 요청마다 기록을 다시 읽는다.
// 사용법: orch dashboard [--port N]
//     명령을 친 터미널에서 전경으로 돌고 Ctrl+C(SIGINT, SIGTERM)로 끈다. 기본 포트는 7788 이다.
//     시작하면 `DASHBOARD http://127.0.0.1:<포트>/` 한 줄을 낸다.
//     포트가 이미 쓰이면 다른 포트를 고르지 않고 `DASHBOARD-PORT-BUSY <포트>` 와 --port 안내를 내고 1 로 끝난다.
// 종료 코드: 0 Ctrl+C 로 끔, 1 포트 사용 중이나 시작 실패, 2 사용법 오류.
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { readModelPrices } from '../lib/model-prices.ts'
import { mainCheckout } from '../lib/git.ts'
import { createCoordinatorReader } from '../lib/coordinator-tokens.ts'
import { launchLimits } from '../lib/launch-limits.ts'
import { candidatesJson, diagnosisJson, limitStateReader, overviewJson, PERIODS, reposJson, snapshot, taskLogJson, tasksJson, type Context, type Period } from '../lib/dashboard-data.ts'

const USAGE = 'orch dashboard [--port N]'
const PAGE = fileURLToPath(new URL('./page.html', import.meta.url))
// 한도 판독을 기억하는 시간(design 「실패와 일관성」)
const LIMIT_TTL_MS = 5 * 60_000
// 첫 화면 요청에서 코디네이터 세션을 처음 훑을 때 요청 하나가 넘기지 않을 시간(design 「실패와 일관성」)
const READ_BUDGET_MS = 10_000

function send(res: ServerResponse, status: number, body: string, type = 'application/json; charset=utf-8'): void {
  res.writeHead(status, { 'content-type': type, 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' })
  res.end(body)
}

export function allowedHost(host: string | undefined, port: number): boolean {
  return host === `127.0.0.1:${port}` || host === `localhost:${port}`
}

function main(): Promise<number> | number {
  let port: number
  try {
    const { values } = parseArgs({ args: process.argv.slice(2), options: { port: { type: 'string' }, help: { type: 'boolean', short: 'h' } } })
    if (values.help) { process.stdout.write(`${USAGE}\n`); return 0 }
    port = values.port === undefined ? 7788 : Number(values.port)
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('--port 는 1~65535 정수다')
  } catch (e) { process.stderr.write(`${USAGE}\n${(e as Error).message}\n`); return 2 }

  let home: string | null = null
  try { home = mainCheckout(process.cwd()) } catch { home = null }
  const coordinator = createCoordinatorReader()
  const memo = new Map<string, { at: number; value: unknown }>()
  const page = readFileSync(PAGE, 'utf8')
  let limits: { at: number; read: NonNullable<Context['limits']> } | null = null

  const handle = (req: IncomingMessage, res: ServerResponse) => {
    if (!allowedHost(req.headers.host, port)) return send(res, 403, JSON.stringify({ error: 'Host 머리가 이 맥 주소가 아니다' }))
    if (req.method !== 'GET' && req.method !== 'HEAD') return send(res, 405, JSON.stringify({ error: 'GET 만 받는다' }))
    const url = new URL(req.url ?? '/', `http://127.0.0.1:${port}`)
    if (url.pathname === '/') return send(res, 200, page, 'text/html; charset=utf-8')
    const repo = url.searchParams.get('repo') || 'all'
    const periodArg = url.searchParams.get('period') || 'this-week'
    if (!PERIODS.includes(periodArg as Period)) return send(res, 400, JSON.stringify({ error: `period 는 ${PERIODS.join(', ')} 중 하나다` }))
    const period = periodArg as Period
    const now = Date.now()
    if (!limits || now - limits.at >= LIMIT_TTL_MS) limits = { at: now, read: limitStateReader(launchLimits(false, now), now) }
    const ctx: Context = { now, prices: readModelPrices(), home, coordinator, memo, liveBudgetMs: READ_BUDGET_MS / 2, limits: limits.read }
    try {
      const s = snapshot(ctx)
      const deadline = Date.now() + READ_BUDGET_MS / 2
      let body: unknown
      if (url.pathname === '/api/repos') body = reposJson(s)
      else if (url.pathname === '/api/overview') body = overviewJson(s, ctx, repo, period)
      else if (url.pathname === '/api/candidates') body = candidatesJson(s, ctx, url.searchParams.get('row'))
      else if (url.pathname === '/api/tasks') body = tasksJson(s, ctx, repo, period, deadline)
      else if (url.pathname === '/api/tasks/log') body = taskLogJson(s, url.searchParams.get('repo') ?? '', url.searchParams.get('key') ?? '')
      else if (url.pathname === '/api/diagnosis') body = diagnosisJson(s, ctx, repo, period, deadline)
      else return send(res, 404, JSON.stringify({ error: '없는 경로' }))
      if (body === null) return send(res, 404, JSON.stringify({ error: '기록 없음' }))
      return send(res, 200, JSON.stringify(body))
    } catch (e) {
      return send(res, 500, JSON.stringify({ error: String((e as Error).message) }))
    }
  }

  const server = createServer(handle)
  return new Promise<number>(resolveCode => {
    server.once('error', (e: NodeJS.ErrnoException) => {
      if (e.code === 'EADDRINUSE') process.stderr.write(`DASHBOARD-PORT-BUSY ${port}\n다른 프로그램이 포트 ${port} 를 쓴다. --port 로 다른 포트를 준다: ${USAGE}\n`)
      else process.stderr.write(`DASHBOARD-FAIL ${e.message}\n`)
      resolveCode(1)
    })
    server.listen(port, '127.0.0.1', () => {
      process.stdout.write(`DASHBOARD http://127.0.0.1:${port}/\n`)
      const stop = () => { server.close(); server.closeAllConnections(); resolveCode(0) }
      process.once('SIGINT', stop)
      process.once('SIGTERM', stop)
    })
  })
}

if (import.meta.main) {
  // 열린 연결이 남아도 끄도록 바로 끝낸다
  Promise.resolve(main()).then(code => { setImmediate(() => process.exit(code)) },
    e => { process.stderr.write(`DASHBOARD-FAIL ${(e as Error).message}\n`); process.exit(1) })
}
