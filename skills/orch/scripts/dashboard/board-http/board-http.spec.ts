import assert from "node:assert/strict"
import { createServer, request } from "node:http"
import { test, type TestContext } from "node:test"
import { createBoardHttp } from "./board-http.ts"
import { createBoardRepos } from "../board-repos/board-repos.ts"
import type { PlanFile, readBoardData } from "../board-data/board-data.ts"

const json = { "x-orch-board": "1" }
const navigation = { "sec-fetch-site": "same-origin", "sec-fetch-mode": "navigate", "sec-fetch-dest": "document" }
const file: PlanFile = { file: "/demo/private", dev: 1n, ino: 2n, ctime: 3n, mtime: 4n, size: 5n }

async function fixture(t: TestContext) {
  const data = {
    now: 0,
    roots: [{ root: "/demo", label: "주문", runs: ["run_private"] }],
    read: (async () => ({ state: "ok", data: null, plan: file })) as typeof readBoardData,
    open: async (root: string, plan: PlanFile) => {
      assert.equal(root, "/demo")
      assert.deepEqual(plan, file)
      return Buffer.from("<p>계획</p>")
    },
  }
  const repos = createBoardRepos(async () => ({ ok: true, repos: data.roots }))
  const handle = createBoardHttp(
    () => data.now,
    repos,
    (...args) => data.read(...args),
    (...args) => data.open(...args),
  )
  const server = createServer((req, res) => void handle(req, res, new URL(req.url!, "http://localhost")))
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  t.after(() => {
    server.close()
  })
  const address = server.address()
  assert.ok(address && typeof address !== "string")
  const port = address.port
  function call(path: string, headers: Record<string, string> = json, method = "GET") {
    return new Promise<{ status: number; body: string; type?: string; csp?: string }>((resolve, reject) => {
      const req = request({ host: "127.0.0.1", port, path, headers, method }, (res) => {
        let body = ""
        res.setEncoding("utf8").on("data", (chunk) => {
          body += chunk
        })
        res.on("end", () => resolve({ status: res.statusCode!, body, type: res.headers["content-type"], csp: res.headers["content-security-policy"] }))
      })
      req.on("error", reject)
      req.end(headers["content-length"] ? "x" : undefined)
    })
  }
  const list = await call("/api/board/repos")
  assert.doesNotMatch(list.body, /demo|run_private/)
  const [{ key, version }] = JSON.parse(list.body)
  const view = "/api/board/view?key=" + key + "&version=" + version + "&part="
  async function link() {
    const response = await call(view + "plan")
    assert.doesNotMatch(response.body, /private|demo/)
    return JSON.parse(response.body).data.href
  }
  return { data, call, view, link }
}

test("보드 전용 GET과 같은 출처만 받고 중복 인자, 본문, 경로와 임의 파일을 거절한다", async (t) => {
  const { call, view } = await fixture(t)
  const url = view + "board"
  for (const h of [{}, { ...json, origin: "https://example.org" }, { ...json, "sec-fetch-site": "cross-site" }]) assert.equal((await call(url, h)).status, 403)
  for (const method of ["HEAD", "POST"]) assert.equal((await call(url, json, method)).status, 405)
  assert.equal((await call(url, { ...json, "content-length": "1" })).status, 400)
  for (const q of [url + "&part=live", url + "&path=root", view + "other", url.replace(/key=[^&]+/, "key=%2Fdemo"), "/api/board/repos?repo=a"]) assert.equal((await call(q)).status, 400)
  assert.equal((await call("/board/source.ts")).status, 404)
  for (const name of ["board-view.ts", "state.ts"]) {
    const js = await call("/board/" + name, {})
    assert.match(js.type!, /javascript/)
    assert.doesNotMatch(js.body, /export type /)
  }
  assert.match((await call("/board/board.css", {})).type!, /css/)
})

test("느린 PR과 무관하게 최근 질문 안내와 빈 계획을 보내고 조회 중 메인이 바뀌면 자료를 버린다", async (t) => {
  const { data, call, view, link } = await fixture(t)
  const started = Promise.withResolvers<void>(),
    end = Promise.withResolvers<void>()
  data.read = async (target, part) => {
    assert.equal(target.root, "/demo")
    if (part === "plan") return { state: "ok", plan: null, data: null }
    if (part === "live") return { state: "partial", data: { workers: [], questions: [{ title: "질문", body: "확인" }] }, message: "최근 질문" }
    started.resolve()
    await end.promise
    return { state: "ok", data: [] }
  }
  const slow = call(view + "prs")
  await started.promise
  assert.equal(await link(), null)
  const live = JSON.parse((await call(view + "live")).body)
  assert.equal(live.message, "최근 질문")
  assert.equal(live.data.questions[0].body, "확인")
  data.roots[0].runs = ["new"]
  end.resolve()
  assert.equal((await slow).status, 409)
  data.roots = []
  assert.equal((await call(view + "board")).status, 404)
})

test("계획은 같은 출처의 새 문서로 한 번만 열고 5분이 지나거나 읽는 중 자격이 사라지면 거절한다", async (t) => {
  const { data, call, link } = await fixture(t)
  const href = await link()
  for (const h of [json, { ...navigation, "sec-fetch-site": "none" }, { ...navigation, "sec-fetch-dest": "iframe" }]) assert.equal((await call(href, h)).status, 403)
  assert.equal((await call(href + "?file=x", navigation)).status, 400)
  const result = await call(href, navigation)
  assert.equal(result.body, "<p>계획</p>")
  assert.match(result.csp!, /sandbox; default-src 'none'/)
  assert.equal((await call(href, navigation)).status, 404)
  const expired = await link()
  data.now = 300000
  assert.equal((await call(expired, navigation)).status, 404)
  data.open = async () => {
    data.roots = []
    return Buffer.from("비공개")
  }
  const closed = await call(await link(), navigation)
  assert.equal(closed.status, 404)
  assert.doesNotMatch(closed.body, /비공개/)
})
