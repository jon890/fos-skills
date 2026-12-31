// orch dashboard: 실측 기록과 세션 기록을 읽는 읽기 전용 로컬 화면(model-measurement 스펙 REQ8, DECISION16).
// 계약은 docs/features/routing/model-measurement/design.md 의 「화면 API」 와 「실패와 일관성」 이다. 탭마다 JSON 은 lib/usage/dashboard-data.ts 가 만든다.
//
// 접속 제한(스펙 DECISION16, 설계의 「실패와 일관성」): 127.0.0.1 에만 묶어 다른 머신에서 열리지 않는다.
//     Host 머리가 127.0.0.1:<포트> 나 localhost:<포트>(포트 80 이면 포트를 뗀 꼴도) 가 아니면 403 이다. 다른 사이트가 이름을 이 맥 주소로 바꿔 붙여(DNS rebinding) 기록을 읽지 못하게 한다.
//     GET 과 HEAD 밖의 메서드는 405 다. 서버는 파일을 쓰지 않는다. GitHub 에서 PR 제목과 작업보드의 연결 PR 상태를 읽는다.
// 사용법: orch dashboard [--port N]
//     명령을 친 터미널에서 전경으로 돌고 Ctrl+C(SIGINT, SIGTERM)로 끈다. 기본 포트는 7788 이다.
//     시작하면 `DASHBOARD http://127.0.0.1:<포트>/` 한 줄을 낸다.
//     포트가 이미 쓰이면 다른 포트를 고르지 않고 `DASHBOARD-PORT-BUSY <포트>` 와 --port 안내를 내고 1 로 끝난다.
// 종료 코드: 0 Ctrl+C 로 끔, 1 포트 사용 중이나 시작 실패, 2 사용법 오류.
import { createBoardHttp } from "./board-http/board-http.ts"
import { createServer, type IncomingMessage, type ServerResponse } from "node:http"
import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { parseArgs } from "node:util"
import { Worker } from "node:worker_threads"
import { modelPrices } from "../lib/usage/model-prices.ts"
import { mainCheckout } from "../lib/git.ts"
import { createCoordinatorReader } from "../lib/usage/coordinator-tokens.ts"
import { createSessionFileReader } from "../lib/usage/session-files.ts"
import { accountKey, createAccountNameReader } from "../lib/usage/account-names.ts"
import { createPrTitleReader } from "../lib/usage/dashboard-pr-titles.ts"
import { diagnosisJson, overviewJson, PERIODS, READING, reposJson, snapshot, taskCardsJson, taskLogJson, tasksJson, tasksReading, type Context, type Period } from "../lib/usage/dashboard-data.ts"
import { readRoutingPolicy, routingRecommendation } from "../lib/usage/routing-policy.ts"
import type { HistoryRequest, HistoryResult, TaskTokenRequest, TaskTokenResult } from "./task-tokens.ts"
import { renderHelp } from "../lib/help/format.ts"
import { DASHBOARD } from "../lib/help/tools.ts"

const USAGE = "orch dashboard [--port N]"
const PAGE = fileURLToPath(new URL("./page.html", import.meta.url))
const SNAPSHOT_TTL_MS = 30_000

const API_PATHS = new Set(["/api/repos", "/api/overview", "/api/candidates", "/api/tasks", "/api/tasks/cards", "/api/tasks/log", "/api/diagnosis"])

type DashboardSnapshot = {
  id: number
  readAt: number
  ctx: Context
  data: ReturnType<typeof snapshot>
  history: { sent: Set<string>; completedAt: number }
  tokensStarted: boolean
  tokenError?: Error
}

function send(res: ServerResponse, status: number, body: string, type = "application/json; charset=utf-8"): void {
  res.writeHead(status, { "content-type": type, "cache-control": "no-store", "x-content-type-options": "nosniff" })
  res.end(body)
}

export function allowedHost(host: string | undefined, port: number): boolean {
  // 80 은 HTTP 의 기본 포트라 브라우저가 Host 에서 포트를 뗀다
  return ["127.0.0.1", "localhost"].some((name) => host === `${name}:${port}` || (port === 80 && host === name))
}

// 서버를 끄는 함수를 받는 자리. 기본은 Ctrl+C(SIGINT)와 SIGTERM 에 건다. 테스트는 받은 함수를 직접 부른다
export type OnStop = (stop: () => void) => void

const onSignals: OnStop = (stop) => {
  process.once("SIGINT", stop)
  process.once("SIGTERM", stop)
}

export function main(argv: string[], onStop: OnStop = onSignals, currentTime = Date.now, readAccountNames = createAccountNameReader()): Promise<number> | number {
  let port: number
  try {
    const { values } = parseArgs({ args: argv, options: { port: { type: "string" }, help: { type: "boolean", short: "h" } } })
    if (values.help) {
      process.stdout.write(`${renderHelp(DASHBOARD)}\n`)
      return 0
    }
    port = values.port === undefined ? 7788 : Number(values.port)
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("--port 는 1~65535 정수다")
  } catch (e) {
    process.stderr.write(`${USAGE}\n${(e as Error).message}\n다음: orch dashboard --help 로 옵션을 확인한다\n`)
    return 2
  }

  let home: string | null = null
  try {
    home = mainCheckout(process.cwd())
  } catch {
    home = null
  }
  const coordinator = createCoordinatorReader()
  const readSessionFile = createSessionFileReader()
  const readPrTitles = createPrTitleReader()
  const memo = new Map<string, { at: number; value: unknown }>()
  const board = createBoardHttp(currentTime)
  const page = readFileSync(PAGE, "utf8")
  let recommendationCache: { readAt: number; data: ReturnType<typeof readRoutingPolicy> } | undefined
  let cached: DashboardSnapshot | null = null
  let snapshotId = 0
  let tokenWorker: Worker | undefined

  function startTaskTokens(current: DashboardSnapshot): void {
    if (current.tokensStarted) return
    current.tokensStarted = true
    if (!tokenWorker) {
      const worker = new Worker(new URL("./task-tokens.ts", import.meta.url))
      tokenWorker = worker
      worker.on("message", (message: TaskTokenResult | HistoryResult) => {
        if (!cached) return
        if ("results" in message) {
          for (const [key, value] of message.results) {
            if (!cached.history.sent.delete(key)) continue
            cached.data.measured.set(key, value)
            cached.data.pending.delete(key)
          }
          if (!cached.history.sent.size) cached.history.completedAt = currentTime()
          return
        }
        if (cached.id !== message.id) return
        const { active, coordinatorTurns } = message
        cached.data.setActiveRecords(active)
        for (const [repo, turns] of coordinatorTurns) cached.ctx.coordinatorTurns!.set(repo, turns)
      })
      worker.on("error", (error) => {
        if (cached?.tokensStarted) cached.tokenError = error
        tokenWorker = undefined
      })
    }
    const { now, home, prices, coordinatorTurns } = current.ctx
    tokenWorker.postMessage({ id: current.id, data: current.data.data, now, home, prices, coordinatorTurns: coordinatorTurns! } satisfies TaskTokenRequest)
  }

  function startHistory(current: DashboardSnapshot) {
    const jobs = current.data.pending
    if (!jobs.size) return false
    startTaskTokens(current)
    const next = new Map([...jobs].filter(([key]) => !current.history.sent.has(key)))
    if (next.size) {
      tokenWorker!.postMessage({ id: current.id, jobs: next } satisfies HistoryRequest)
      for (const key of next.keys()) current.history.sent.add(key)
    }
    return true
  }

  const handle = (req: IncomingMessage, res: ServerResponse) => {
    res.setHeader("cache-control", "no-store")
    res.setHeader("x-content-type-options", "nosniff")
    res.setHeader("referrer-policy", "no-referrer")
    res.setHeader("content-security-policy", "frame-ancestors 'none'")
    if (!allowedHost(req.headers.host, port)) return send(res, 403, JSON.stringify({ error: "Host 머리가 이 맥 주소가 아니다" }))
    if (req.method !== "GET" && req.method !== "HEAD") return send(res, 405, JSON.stringify({ error: "GET 과 HEAD 만 받는다" }))
    const url = URL.parse(req.url ?? "/", `http://127.0.0.1:${port}`)
    if (!url) return send(res, 400, JSON.stringify({ error: "주소를 읽을 수 없다" }))
    if (url.pathname.startsWith("/api/board/") || url.pathname.startsWith("/board/")) return void board(req, res, url)
    if (url.pathname === "/") return send(res, 200, page, "text/html; charset=utf-8")
    if (!API_PATHS.has(url.pathname)) return send(res, 404, JSON.stringify({ error: "없는 경로" }))
    const repo = url.searchParams.get("repo") || "all"
    const periodArg = url.searchParams.get("period") || "this-week"
    if (!PERIODS.includes(periodArg as Period)) return send(res, 400, JSON.stringify({ error: `period 는 ${PERIODS.join(", ")} 중 하나다` }))
    const period = periodArg as Period
    try {
      const now = currentTime()
      if (url.pathname === "/api/candidates") {
        if (!recommendationCache || now - recommendationCache.readAt >= SNAPSHOT_TTL_MS) {
          recommendationCache = { readAt: now, data: readRoutingPolicy() }
        }
        const { readAt, data } = recommendationCache
        const result = routingRecommendation(data, url.searchParams.get("row"), undefined, true)
        res.setHeader("x-orch-read-at", new Date(readAt).toISOString())
        return send(res, 200, JSON.stringify({ ...result, note: "하루 스냅샷은 등록 저장소의 최근 4주 기록과 같은 입력 크기 비중으로 후보를 비교해요." }))
      }
      if (!cached || now - cached.ctx.now >= SNAPSHOT_TTL_MS) {
        const ctx: Context = { now, prices: modelPrices(), home, coordinator, memo, readSessionFile, coordinatorTurns: new Map() }
        // 진행 중인 과거 기록은 새 스냅샷에서도 이어 읽는다. 마지막 결과가 도착한 뒤 한 주기까지 재사용한다.
        const previous: DashboardSnapshot | null = cached && !cached.tokenError && (cached.history.sent.size || now - cached.history.completedAt < SNAPSHOT_TTL_MS) ? cached : null
        const data = snapshot(ctx, undefined, previous?.data)
        cached = { id: ++snapshotId, readAt: Date.now(), ctx, data, history: previous?.history ?? { sent: new Set(), completedAt: -Infinity }, tokensStarted: false }
      }
      const { readAt, ctx, data: s } = cached
      let body: unknown
      if (url.pathname === "/api/repos") body = reposJson(s)
      else if (url.pathname === "/api/overview") {
        const overview = overviewJson(s, ctx, repo, period)
        const { limits } = overview
        if (Array.isArray(limits)) {
          // 이름을 읽는 동안에도 다른 요청에 답한다. 읽지 못해도 한도는 그대로 보인다
          void readAccountNames(now).then((names) => {
            res.setHeader("x-orch-read-at", new Date(readAt).toISOString())
            send(res, 200, JSON.stringify({ ...overview, limits: limits.map((limit) => ({ ...limit, account_name: names.get(accountKey(limit.provider, limit.account)) ?? null })) }))
          })
          return
        }
        body = overview
      } else if (url.pathname === "/api/tasks") {
        if (cached.tokenError) throw cached.tokenError
        const groups = tasksJson(s, ctx, repo, period, 0)
        if (req.method === "GET") {
          const reading = tasksReading(groups)
          if (reading) startTaskTokens(cached)
          const readingTitles = readPrTitles(groups.flatMap(({ active, done }) => [...active, ...done]))
          if (startHistory(cached) || reading || readingTitles) res.setHeader("x-orch-tasks-reading", "1")
        }
        body = groups
      } else if (url.pathname === "/api/tasks/cards") {
        if (cached.tokenError) throw cached.tokenError
        const cards = taskCardsJson(s, ctx, repo, period, url.searchParams.get("row"), 0)
        if (req.method === "GET") {
          const reading = cards.active.some((task) => "reason" in task.cost && task.cost.reason === READING)
          if (reading) startTaskTokens(cached)
          const readingTitles = readPrTitles([...cards.active, ...cards.cards.flatMap(({ tasks }) => tasks)])
          if (startHistory(cached) || reading || readingTitles) res.setHeader("x-orch-tasks-reading", "1")
        }
        body = cards
      } else if (url.pathname === "/api/tasks/log") body = taskLogJson(s, url.searchParams.get("repo") ?? "", url.searchParams.get("key") ?? "", ctx, req.method === "HEAD" ? 0 : undefined)
      else if (url.pathname === "/api/diagnosis") {
        // 메인 세션의 기록은 스레드가 읽는다. 여기서 읽으면 몇 초 동안 다른 화면에도 답하지 못한다
        if (cached.tokenError) throw cached.tokenError
        const diagnosis = diagnosisJson(s, ctx, repo, period, 0)
        if (req.method === "GET" && diagnosis.coordinator.some(({ share }) => "reason" in share && share.reason === READING)) {
          startTaskTokens(cached)
          res.setHeader("x-orch-tasks-reading", "1")
        }
        body = diagnosis
      } else return send(res, 404, JSON.stringify({ error: "없는 경로" }))
      if (body === null) return send(res, 404, JSON.stringify({ error: "기록 없음" }))
      res.setHeader("x-orch-read-at", new Date(readAt).toISOString())
      return send(res, 200, JSON.stringify(body))
    } catch (e) {
      return send(res, 500, JSON.stringify({ error: String((e as Error).message) }))
    }
  }

  const server = createServer(handle)
  return new Promise<number>((resolveCode) => {
    server.once("error", (e: NodeJS.ErrnoException) => {
      if (e.code === "EADDRINUSE") process.stderr.write(`DASHBOARD-PORT-BUSY ${port}\n다른 프로그램이 포트 ${port} 를 쓴다. --port 로 다른 포트를 준다: ${USAGE}\n`)
      else process.stderr.write(`DASHBOARD-FAIL ${e.message}\n`)
      resolveCode(1)
    })
    server.listen(port, "127.0.0.1", () => {
      process.stdout.write(`DASHBOARD http://127.0.0.1:${port}/\n`)
      const stop = () => {
        server.close()
        server.closeAllConnections()
        // 토큰 판독 스레드도 끝낸다. 직접 실행하면 곧 process.exit 로 끝나고, 함수로 부르면 스레드가 남아 프로세스가 끝나지 않는다
        void tokenWorker?.terminate()
        resolveCode(0)
      }
      onStop(stop)
    })
  })
}

if (import.meta.main) {
  // 열린 연결이 남아도 끄도록 바로 끝낸다
  Promise.resolve(main(process.argv.slice(2))).then(
    (code) => {
      setImmediate(() => process.exit(code))
    },
    (e) => {
      process.stderr.write(`DASHBOARD-FAIL ${(e as Error).message}\n`)
      process.exit(1)
    },
  )
}
