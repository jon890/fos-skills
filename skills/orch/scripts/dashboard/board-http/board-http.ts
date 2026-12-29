import { randomUUID } from "node:crypto"
import { readFileSync } from "node:fs"
import type { IncomingMessage, ServerResponse } from "node:http"
import { stripTypeScriptTypes } from "node:module"
import { createLiveBoardRepos } from "../board-repos/board-repos.ts"
import { readBoardData, readPlan, type Part, type PlanFile } from "../board-data/board-data.ts"

const parts: Part[] = ["board", "live", "approvals", "prs", "cloud", "plan"]
const lifetime = 5 * 60_000
type Ticket = { key: string; version: string; plan: PlanFile; expires: number }

function asset(name: string) {
  return readFileSync(new URL("../board-view/" + name, import.meta.url), "utf8")
}

export function createBoardHttp(now: () => number, repos = createLiveBoardRepos(), read = readBoardData, open = readPlan) {
  const tickets = new Map<string, Ticket>()
  const assets = new Map([
    ["/board/board-view.ts", stripTypeScriptTypes(asset("board-view.ts"))],
    ["/board/state.ts", stripTypeScriptTypes(asset("state.ts"))],
    ["/board/board.css", asset("board.css")],
  ])

  function issue(key: string, version: string, plan: PlanFile) {
    const token = randomUUID()
    tickets.set(token, { key, version, plan, expires: now() + lifetime })
    setTimeout(() => tickets.delete(token), lifetime).unref()
    return "/board/plan/" + token
  }

  return async function board(req: IncomingMessage, res: ServerResponse, url: URL) {
    const h = req.headers
    const send = (status: number, data: unknown = { error: "작업보드를 열 수 없습니다." }) => {
      res.writeHead(status, { "content-type": "application/json; charset=utf-8" })
      res.end(JSON.stringify(data))
    }
    const { pathname, searchParams: params } = url
    if (req.method !== "GET") return send(405)
    if (req.url !== pathname + url.search || h["transfer-encoding"] || Number(h["content-length"] ?? 0) !== 0) return send(400)
    if ((h.origin !== undefined && h.origin !== new URL("http://" + h.host).origin) || (h["sec-fetch-site"] !== undefined && h["sec-fetch-site"] !== "same-origin")) return send(403)
    const source = assets.get(pathname)
    if (source !== undefined && !url.search) {
      res.writeHead(200, { "content-type": pathname.endsWith(".css") ? "text/css" : "text/javascript" })
      return void res.end(source)
    }

    const check = async (key: string, version: string) => {
      const target = await repos.resolve(key, version)
      if (target.ok) return target
      send({ missing: 404, changed: 409, unavailable: 503 }[target.kind])
      return null
    }

    try {
      const token = /^\/board\/plan\/([\w-]+)$/.exec(pathname)?.[1]
      if (token) {
        if (url.search) return send(400)
        if (h["sec-fetch-site"] !== "same-origin" || h["sec-fetch-mode"] !== "navigate" || h["sec-fetch-dest"] !== "document") return send(403)
        const ticket = tickets.get(token)
        tickets.delete(token)
        if (!ticket || ticket.expires <= now()) return send(404)
        const { key, version, plan } = ticket
        const target = await check(key, version)
        if (!target) return
        const bytes = await open(target.root, plan).catch(() => null)
        if (!(await check(key, version))) return
        if (!bytes) return send(404)
        res.writeHead(200, {
          "content-type": "text/html; charset=utf-8",
          "content-security-policy": "sandbox; default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
        })
        return void res.end(bytes)
      }
      if (pathname !== "/api/board/repos" && pathname !== "/api/board/view") return send(404)
      if (h["x-orch-board"] !== "1") return send(403)
      if (pathname === "/api/board/repos") {
        if (url.search) return send(400)
        const list = await repos.list()
        return list.ok ? send(200, list.repos) : send(503)
      }
      const key = params.get("key"),
        version = params.get("version")
      const part = parts.find((name) => name === params.get("part"))
      if (params.size !== 3 || !key || !version || !part || !/^[\w-]+$/.test(key) || !/^[\w-]+$/.test(version)) return send(400)
      const target = await check(key, version)
      if (!target) return
      const result = await read(target, part)
      if (!(await check(key, version))) return
      const { state } = result
      const at = state === "error" || state === "denied" ? null : new Date(now()).toISOString()
      const data = "plan" in result ? { href: result.plan ? issue(key, version, result.plan) : null } : result.data
      send(200, { key, version, part, state, data, at, message: "message" in result ? result.message : undefined })
    } catch {
      send(503)
    }
  }
}
