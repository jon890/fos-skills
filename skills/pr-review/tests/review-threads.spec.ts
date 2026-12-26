// pr-review 의 review_threads 명령 경계 테스트. main 을 부르고, 가짜 gh 가 GraphQL 인자에 맞춰 JSON 을 내고, 받은 인자와 stdout 바이트, 종료 코드를 본다.
// 내보내는 스킬의 테스트라 Node 내장 모듈만 쓴다.

import assert from "node:assert/strict"
import { existsSync, mkdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { describe, test } from "node:test"
import { main } from "../scripts/review_threads.ts"
import { setup, threadsResponse, type Rule } from "./helpers.ts"

const PLUGIN_MANIFEST = join(import.meta.dirname, "../../..", ".claude-plugin/plugin.json")
const PLUGIN_VERSION = existsSync(PLUGIN_MANIFEST) ? (JSON.parse(readFileSync(PLUGIN_MANIFEST, "utf8")).version as string | undefined) : undefined
const USAGE_HEADER = PLUGIN_VERSION ? `review_threads.ts ${PLUGIN_VERSION}` : "review_threads.ts"

// ── 명령 경계: 구현을 바꿀 때 이 묶음만 고친다 ──
const COMMAND = main
const FIX = "a".repeat(40)
const HEAD = "b".repeat(40)
// ──

type S = ReturnType<typeof setup>

// 호스트 탐색을 건너뛰도록 GH_HOST 를 준다
function rt(s: S, args: string[], input?: string, env: NodeJS.ProcessEnv = {}) {
  return s.exec(COMMAND, args, { GH_HOST: "github.com", ...env }, input)
}

function listRule(flags: boolean[], total?: number, patch?: (node: Record<string, unknown>, index: number) => void): Rule {
  return { match: ["graphql", "owner=o"], stdout: threadsResponse(flags, total, patch) }
}

// 스레드를 100건씩 나눠 내는 응답. 커서는 다음 페이지가 시작하는 번호다. broken 이면 다음 페이지가 있다면서 커서를 주지 않는다
function pagedRules(flags: boolean[], opts: { broken?: boolean; patch?: (node: Record<string, unknown>, index: number) => void } = {}): Rule[] {
  const rules: Rule[] = []
  for (let start = 0; start < flags.length; start += 100) {
    const data = JSON.parse(
      threadsResponse(flags.slice(start, start + 100), flags.length, (node, i) => {
        node.id = `T${start + i}`
        opts.patch?.(node, start + i)
      }),
    )
    const more = start + 100 < flags.length
    data.data.repository.pullRequest.reviewThreads.pageInfo = { hasNextPage: more, endCursor: more && !opts.broken ? `C${start + 100}` : null }
    rules.unshift({ match: ["graphql", "owner=o", ...(start ? [`after=C${start}`] : [])], stdout: JSON.stringify(data) })
  }
  return rules
}

function variable(argv: string[], name: string): string | undefined {
  return argv.find((a) => a.startsWith(`${name}=`))?.slice(name.length + 1)
}

describe("list", () => {
  test("미해결 스레드만 한 줄 JSON 으로 낸다", (t) => {
    const s = setup(t)
    s.gh.setRules([listRule([false, true])])
    const done = rt(s, ["list", "o", "r", "1"])
    assert.deepEqual([done.code, done.stdout], [0, '{"author":"bot","bot":false,"head":"x","id":"T0","line":0,"outdated":false,"path":"a.py","resolved":false}\n'])
    const [call] = s.gh.calls()
    assert.deepEqual(call.argv.slice(0, 2), ["api", "graphql"])
    assert.deepEqual([variable(call.argv, "owner"), variable(call.argv, "repo"), variable(call.argv, "num"), call.ghHost], ["o", "r", "1", "github.com"])
  })

  // 댓글 작성자마다 [계정 종류, 내가 썼는지, 본문]
  type Said = [type: string | null, mine?: boolean, body?: string]
  const said = (rows: Said[], total = rows.length) => ({
    totalCount: total,
    nodes: rows.map(([type, mine = false, body = "x"]) => ({ author: type === null ? null : { login: "a", __typename: type }, viewerDidAuthor: mine, body })),
  })
  const DONE = "✅ **반영 완료** (커밋: abc)\n\n고쳤다"
  const KEPT = "🙅 **반영하지 않음**\n\n근거"
  for (const [name, comments, expected] of [
    ["봇만 썼다", said([["Bot"], ["Bot"]]), true],
    ["사람이 열었다", said([["User"]]), false],
    ["봇이 연 스레드에 사람이 답했다", said([["Bot"], ["User"]]), false],
    ["봇이 연 스레드에 내가 직접 지시했다", said([["Bot"], ["User", true, "이렇게 고쳐 줘"]]), false],
    ["이 스킬이 내 계정으로 단 회신만 있다", said([["Bot"], ["User", true, DONE], ["Bot"], ["User", true, KEPT]]), true],
    ["다른 사람이 회신 양식을 흉내 냈다", said([["Bot"], ["User", false, DONE]]), false],
    ["내 회신만 있고 봇의 댓글이 없다", said([["User", true, DONE]]), false],
    ["계정 종류를 모른다", said([["Bot"], [null]]), false],
    ["댓글을 다 읽지 못했다", said([["Bot"]], 51), false],
    ["댓글 수를 모른다", { nodes: said([["Bot"]]).nodes }, false],
    ["댓글이 없다", said([]), false],
  ] as const) {
    test(`스레드의 bot 은 ${expected}: ${name}`, (t) => {
      const s = setup(t)
      s.gh.setRules([listRule([false], undefined, (node) => Object.assign(node, { comments }))])
      assert.equal(JSON.parse(rt(s, ["list", "o", "r", "1"]).stdout).bot, expected)
      const query = variable(s.gh.calls()[0].argv, "query")!
      for (const field of [/__typename/, /viewerDidAuthor/, /comments\(first:50\)\{ totalCount/]) assert.match(query, field)
    })
  }

  test("list-all 은 resolve 된 것도 낸다", (t) => {
    const s = setup(t)
    s.gh.setRules([listRule([false, true])])
    const lines = rt(s, ["list-all", "o", "r", "1"]).stdout.split("\n").filter(Boolean)
    assert.deepEqual(
      lines.map((l) => JSON.parse(l).resolved),
      [false, true],
    )
  })

  test("outdated 스레드는 line 이 비면 originalLine 을 낸다", (t) => {
    const s = setup(t)
    s.gh.setRules([
      listRule([false, false], undefined, (node, i) => {
        if (i === 0) Object.assign(node, { line: null, originalLine: 7, isOutdated: true })
        else Object.assign(node, { line: 12, originalLine: 9 })
      }),
    ])
    const lines = rt(s, ["list", "o", "r", "1"])
      .stdout.split("\n")
      .filter(Boolean)
      .map((l) => JSON.parse(l))
    assert.deepEqual(
      lines.map((l) => l.line),
      [7, 12],
    )
    assert.equal(lines[0].outdated, true)
  })

  test("head 는 120자에서 잘리고 첫 댓글이 없으면 null 작성자와 빈 head", (t) => {
    const s = setup(t)
    s.gh.setRules([
      listRule([false, false], undefined, (node, i) => {
        node.comments = { nodes: i === 0 ? [{ author: { login: "bot" }, body: "가".repeat(300) }] : [] }
      }),
    ])
    const lines = rt(s, ["list", "o", "r", "1"])
      .stdout.split("\n")
      .filter(Boolean)
      .map((l) => JSON.parse(l))
    assert.equal(Array.from(lines[0].head).length, 120)
    assert.deepEqual([lines[1].author, lines[1].head], [null, ""])
  })

  test("100건을 넘으면 다음 페이지의 미해결 스레드까지 낸다", (t) => {
    const s = setup(t)
    s.gh.setRules(pagedRules(Array.from({ length: 201 }, (_, i) => i !== 150 && i !== 200)))
    const done = rt(s, ["list", "o", "r", "1"])
    assert.equal(done.code, 0, done.stderr)
    assert.deepEqual(
      done.stdout
        .split("\n")
        .filter(Boolean)
        .map((l) => JSON.parse(l).id),
      ["T150", "T200"],
    )
    assert.match(variable(s.gh.calls()[0].argv, "query")!, /pageInfo/)
  })

  test("다음 페이지를 읽지 못해 스레드가 모자라면 첫 줄에 경고를 낸다", (t) => {
    const s = setup(t)
    s.gh.setRules(pagedRules(Array(150).fill(false), { broken: true }))
    const done = rt(s, ["list", "o", "r", "1"])
    assert.equal(done.stdout.split("\n")[0], "경고: 스레드 150건 중 100건만 조회했다")
    assert.equal(done.code, 0)
  })

  test("다음 페이지 조회가 실패하면 앞 페이지만 내지 않고 1", (t) => {
    const s = setup(t)
    s.gh.setRules([{ match: ["after=C100"], stderr: "boom\n", code: 1 }, ...pagedRules(Array(150).fill(false))])
    const done = rt(s, ["list", "o", "r", "1"])
    assert.deepEqual([done.code, done.stdout, done.stderr], [1, "", "boom\n"])
  })

  test("gh 가 실패하면 1 과 gh 의 stderr", (t) => {
    const s = setup(t)
    s.gh.setRules([{ match: ["graphql"], stderr: "boom\n", code: 1 }])
    const done = rt(s, ["list", "o", "r", "1"])
    assert.deepEqual([done.code, done.stdout, done.stderr], [1, "", "boom\n"])
  })

  test("인자 수가 틀리면 2", (t) => {
    const s = setup(t)
    for (const args of [
      ["list", "o", "r"],
      ["list-all", "o", "r", "1", "2"],
    ])
      assert.equal(rt(s, args).code, 2)
    assert.equal(s.gh.calls().length, 0)
  })
})

describe("list --count", () => {
  test("미해결 수만 정수로 낸다", (t) => {
    const s = setup(t)
    s.gh.setRules([listRule([false, true, false])])
    const done = rt(s, ["list", "--count", "o", "r", "1"])
    assert.deepEqual([done.code, done.stdout], [0, "2\n"])
  })

  test("옵션은 어느 자리에 와도 된다", (t) => {
    const s = setup(t)
    s.gh.setRules([listRule([true, true])])
    assert.deepEqual([rt(s, ["list", "o", "r", "1", "--count"]).stdout, rt(s, ["--count", "list", "o", "r", "1"]).stdout], ["0\n", "0\n"])
  })

  test("list-all 의 수는 resolve 된 것을 포함한다", (t) => {
    const s = setup(t)
    s.gh.setRules([listRule([false, true])])
    assert.equal(rt(s, ["list-all", "--count", "o", "r", "1"]).stdout, "2\n")
  })

  test("100건을 넘어도 모든 페이지의 미해결 수를 센다", (t) => {
    const s = setup(t)
    s.gh.setRules(pagedRules(Array.from({ length: 150 }, (_, i) => i !== 5 && i !== 149)))
    const done = rt(s, ["list", "--count", "o", "r", "1"])
    assert.deepEqual([done.code, done.stdout], [0, "2\n"])
  })

  test("조회가 잘렸으면 수를 내지 않고 1", (t) => {
    const s = setup(t)
    s.gh.setRules([listRule([true], 150)])
    const done = rt(s, ["list", "--count", "o", "r", "1"])
    assert.deepEqual([done.code, done.stdout], [1, ""])
    assert.match(done.stderr, /150/)
  })

  test("다음 페이지의 커서가 되풀이되면 끝없이 조회하지 않고, 모자란 수도 내지 않고 1", (t) => {
    const s = setup(t)
    const rules = pagedRules(Array(150).fill(true))
    const stuck = JSON.parse(rules[0].stdout!)
    Object.assign(stuck.data.repository.pullRequest.reviewThreads, { nodes: [], pageInfo: { hasNextPage: true, endCursor: "C100" } })
    let reads = 0
    const then = () => {
      if (++reads > 3) throw new Error("같은 페이지를 되풀이해 조회한다")
    }
    s.gh.setRules([{ match: ["graphql", "after=C100"], stdout: JSON.stringify(stuck), then }, ...rules])
    const done = rt(s, ["list", "--count", "o", "r", "1"])
    assert.deepEqual([done.code, done.stdout], [1, ""])
  })

  const STUCK = "다음 페이지가 있는데 커서가 없거나 되풀이돼 끝까지 읽지 못했다\n"

  // 다음 페이지를 물어도 첫 페이지가 그대로 온다. 두 번 센 200건이 총수 150건보다 많다
  const repeatedPage = () => {
    const first = pagedRules(Array(150).fill(true)).at(-1)!
    return [{ ...first, match: ["graphql", "after=C100"] }, first]
  }

  test("되풀이된 페이지를 두 번 세어 총수를 넘겨도 잘린 조회로 보고 1", (t) => {
    const s = setup(t)
    s.gh.setRules(repeatedPage())
    const done = rt(s, ["list", "--count", "o", "r", "1"])
    assert.deepEqual([done.code, done.stdout, done.stderr], [1, "", `${STUCK}스레드 150건 중 100건만 조회해 수를 세지 못했다\n`])
    for (const args of [
      ["list", "o", "r", "1"],
      ["carried", "o", "r", "1"],
    ]) {
      assert.equal(rt(s, args).stdout.split("\n")[0], "경고: 스레드 150건 중 100건만 조회했다", args[0])
    }
  })

  test("다음 페이지가 있다면서 커서를 주지 않으면 읽은 수가 총수와 같아도 잘린 조회로 본다", (t) => {
    const s = setup(t)
    const data = JSON.parse(threadsResponse([true]))
    data.data.repository.pullRequest.reviewThreads.pageInfo = { hasNextPage: true, endCursor: null }
    s.gh.setRules([{ match: ["graphql"], stdout: JSON.stringify(data) }])
    const done = rt(s, ["list", "--count", "o", "r", "1"])
    assert.deepEqual([done.code, done.stdout], [1, ""])
    for (const args of [
      ["list", "o", "r", "1"],
      ["carried", "o", "r", "1"],
    ]) {
      const listed = rt(s, args)
      assert.deepEqual([listed.stdout, listed.stderr], ["경고: 스레드 1건 중 1건만 조회했다\n", STUCK], args[0])
    }
  })

  test("미해결 수를 정하는 스레드 총수, 해결 여부, 다음 페이지를 GitHub 에 묻는다", (t) => {
    const s = setup(t)
    s.gh.setRules([listRule([false])])
    assert.equal(rt(s, ["list", "--count", "o", "r", "1"]).code, 0)
    const query = variable(s.gh.calls()[0].argv, "query")!
    for (const field of [/reviewThreads\([^)]*\) \{\s*totalCount/, /\bisResolved\b/, /after:\$after/]) assert.match(query, field)
  })

  test("옵션이 없으면 JSON 줄 하나다", (t) => {
    const s = setup(t)
    s.gh.setRules([listRule([false, true])])
    const lines = rt(s, ["list", "o", "r", "1"]).stdout.split("\n").filter(Boolean)
    assert.equal(lines.length, 1)
    assert.ok(lines[0].includes('"resolved":false'))
  })
})

function showResponse(comments: [string | null, string][], opts: { total?: number; thread?: boolean } = {}): string {
  const node =
    opts.thread === false
      ? {}
      : {
          id: "T1",
          isResolved: false,
          isOutdated: true,
          path: "a.py",
          line: null,
          originalLine: 9,
          comments: { totalCount: opts.total ?? comments.length, nodes: comments.map(([login, body], i) => ({ author: login === null ? null : { login }, body, url: `u${i}` })) },
        }
  return JSON.stringify({ data: { node } })
}

describe("show", () => {
  test("첫 줄은 스레드 JSON 이고 댓글마다 머리줄과 본문 전체를 낸다", (t) => {
    const s = setup(t)
    const long = `${"근거 ".repeat(100)}\n둘째 줄`
    s.gh.setRules([
      {
        match: ["graphql", "id=T1"],
        stdout: showResponse([
          ["bot", long],
          ["me", "반영했다"],
        ]),
      },
    ])
    const done = rt(s, ["show", "T1"])
    assert.equal(done.code, 0)
    assert.equal(done.stdout, `{"comments":2,"id":"T1","line":9,"outdated":true,"path":"a.py","resolved":false}\n\n--- 1. bot u0\n${long}\n\n--- 2. me u1\n반영했다\n`)
    assert.equal(variable(s.gh.calls()[0].argv, "id"), "T1")
  })

  test("작성자나 본문이 없으면 None 과 빈 줄", (t) => {
    const s = setup(t)
    s.gh.setRules([
      {
        match: ["graphql"],
        stdout: JSON.stringify({
          data: { node: { id: "T1", isResolved: true, isOutdated: false, path: "a", line: 1, comments: { totalCount: 1, nodes: [{ author: null, body: null, url: null }] } } },
        }),
      },
    ])
    const done = rt(s, ["show", "T1"])
    assert.equal(done.stdout.split("\n").slice(1).join("\n"), "\n--- 1. None\n\n")
  })

  test("스레드가 아닌 노드는 1", (t) => {
    const s = setup(t)
    for (const body of [showResponse([], { thread: false }), JSON.stringify({ data: { node: null } })]) {
      s.gh.setRules([{ match: ["graphql"], stdout: body }])
      const done = rt(s, ["show", "X"])
      assert.deepEqual([done.code, done.stdout], [1, ""])
      assert.match(done.stderr, /리뷰 스레드가 아니거나 찾을 수 없다: X/)
    }
  })

  test("THREAD_ID 는 정확히 하나", (t) => {
    const s = setup(t)
    assert.equal(rt(s, ["show"]).code, 2)
    assert.equal(rt(s, ["show", "A", "B"]).code, 2)
  })

  test("댓글이 100건을 넘으면 stderr 에 경고한다", (t) => {
    const s = setup(t)
    s.gh.setRules([{ match: ["graphql"], stdout: showResponse([["bot", "x"]], { total: 150 }) }])
    const done = rt(s, ["show", "T1"])
    assert.equal(done.code, 0)
    assert.match(done.stderr, /경고: 댓글 150건 중 100건만 조회했다/)
  })
})

function carriedResponse(threads: [string, boolean, string[]][]): string {
  const nodes = threads.map(([id, resolved, replies]) => ({
    id,
    isResolved: resolved,
    path: "a.py",
    line: 3,
    comments: { nodes: [{ author: { login: "bot" }, body: "지적", url: "u0" }, ...replies.map((body, i) => ({ author: { login: "me" }, body, url: `u${i + 1}` }))] },
  }))
  return JSON.stringify({ data: { repository: { pullRequest: { reviewThreads: { totalCount: nodes.length, nodes } } } } })
}

describe("carried", () => {
  test("회신에 표지 문구가 든 스레드만 resolve 된 것까지 낸다", (t) => {
    const s = setup(t)
    s.gh.setRules([
      {
        match: ["graphql"],
        stdout: carriedResponse([
          ["T1", true, ["다음 PR 에서 반영한다"]],
          ["T2", false, ["반영했다"]],
          ["T3", false, []],
        ]),
      },
    ])
    const done = rt(s, ["carried", "o", "r", "7"])
    assert.deepEqual([done.code, done.stdout], [0, '{"author":"bot","bot":false,"head":"지적","id":"T1","line":3,"path":"a.py","pr":7,"reply_url":"u1","resolved":true}\n'])
  })

  test("넘어온 스레드가 outdated 라 line 이 비면 originalLine 을 낸다", (t) => {
    const s = setup(t)
    const data = JSON.parse(carriedResponse([["T1", true, ["다음 PR"]]]))
    Object.assign(data.data.repository.pullRequest.reviewThreads.nodes[0], { line: null, originalLine: 7 })
    s.gh.setRules([{ match: ["graphql"], stdout: JSON.stringify(data) }])
    assert.equal(JSON.parse(rt(s, ["carried", "o", "r", "7"]).stdout).line, 7)
    assert.match(variable(s.gh.calls()[0].argv, "query")!, /originalLine/)
  })

  test("넘어온 스레드도 모든 댓글로 봇의 스레드인지 정한다", (t) => {
    const s = setup(t)
    for (const [type, expected] of [
      ["Bot", true],
      ["User", false],
    ] as const) {
      const data = JSON.parse(carriedResponse([["T1", false, ["다음 PR"]]]))
      const { comments } = data.data.repository.pullRequest.reviewThreads.nodes[0]
      comments.totalCount = 2
      comments.nodes[0].author.__typename = "Bot"
      comments.nodes[1].author.__typename = type
      s.gh.setRules([{ match: ["graphql"], stdout: JSON.stringify(data) }])
      assert.equal(JSON.parse(rt(s, ["carried", "o", "r", "7"]).stdout).bot, expected)
    }
    assert.match(variable(s.gh.calls()[0].argv, "query")!, /viewerDidAuthor/)
  })

  test("첫 댓글의 문구는 회신이 아니다", (t) => {
    const s = setup(t)
    const data = JSON.parse(carriedResponse([["T1", false, []]]))
    data.data.repository.pullRequest.reviewThreads.nodes[0].comments.nodes[0].body = "다음 PR"
    s.gh.setRules([{ match: ["graphql"], stdout: JSON.stringify(data) }])
    const done = rt(s, ["carried", "o", "r", "7"])
    assert.deepEqual([done.code, done.stdout], [0, ""])
  })

  test("--marker 로 문구를 바꾸고 마지막 일치 댓글의 url 을 낸다", (t) => {
    const s = setup(t)
    s.gh.setRules([{ match: ["graphql"], stdout: carriedResponse([["T1", false, ["후속 처리 1", "무관", "후속 처리 2"]]]) }])
    const done = rt(s, ["carried", "o", "r", "7", "--marker", "후속"])
    assert.equal(JSON.parse(done.stdout).reply_url, "u3")
  })

  test("--marker 에 값이 없으면 2", (t) => {
    const s = setup(t)
    assert.equal(rt(s, ["carried", "o", "r", "7", "--marker"]).code, 2)
  })

  test("--marker 값이 하이픈으로 시작해도 모르는 옵션으로 거절하지 않는다", (t) => {
    const s = setup(t)
    s.gh.setRules([{ match: ["graphql"], stdout: carriedResponse([["T1", false, ["- 다음 PR"]]]) }])
    const done = rt(s, ["carried", "o", "r", "7", "--marker", "- 다음 PR"])
    assert.equal(done.code, 0, done.stderr)
    assert.equal(JSON.parse(done.stdout).id, "T1")
    assert.ok(s.gh.calls().length > 0)
  })

  test("스레드가 100건을 넘으면 다음 페이지에서 미룬 스레드도 낸다", (t) => {
    const s = setup(t)
    const said = (body: string) => ({ author: { login: "bot" }, body, url: "u" })
    s.gh.setRules(
      pagedRules(Array(101).fill(true), {
        patch: (node, i) => {
          node.comments = { nodes: [said("지적"), said(i === 100 ? "다음 PR 에서 반영한다" : "반영했다")] }
        },
      }),
    )
    const done = rt(s, ["carried", "o", "r", "7"])
    assert.deepEqual([done.code, JSON.parse(done.stdout).id], [0, "T100"])
  })

  test("다음 페이지를 읽지 못해 스레드가 모자라면 첫 줄에 경고", (t) => {
    const s = setup(t)
    s.gh.setRules(pagedRules(Array(150).fill(false), { broken: true }))
    assert.equal(rt(s, ["carried", "o", "r", "7"]).stdout.split("\n")[0], "경고: 스레드 150건 중 100건만 조회했다")
  })
})

// ── 답글 묶음: 가짜 gh 가 GraphQL 문서의 이름으로 응답을 고른다 ──
type Thread = { url?: string; pr?: number; resolved?: boolean; mine?: { body: string; state: string }[] }

function replyRules(threads: Record<string, Thread>, opts: { pending?: { id: string; comments: number; body?: string } | null; fail?: string[] } = {}): Rule[] {
  const fail = new Set(opts.fail ?? [])
  const rules: Rule[] = []
  const failing = (key: string, match: string[]): Rule[] => (fail.has(key) ? [{ match, stderr: `${key} boom\n`, code: 1 }] : [])
  for (const [id, th] of Object.entries(threads)) {
    const pr = th.pr ?? 7
    const comments = [{ body: "지적", state: "SUBMITTED", viewerDidAuthor: false }, ...(th.mine ?? []).map((c) => ({ ...c, viewerDidAuthor: true }))]
    rules.push({
      match: ["comments(last:100,", `id=${id}`],
      stdout: JSON.stringify({
        data: {
          node: {
            id,
            isResolved: th.resolved ?? false,
            pullRequest: { id: `PR${pr}`, number: pr, url: th.url ?? `https://github.com/o/r/pull/${pr}` },
            comments: { nodes: comments, pageInfo: { hasPreviousPage: false } },
          },
        },
      }),
    })
    rules.push(...failing(`reply:${id}`, ["addPullRequestReviewThreadReply", `threadId=${id}`]))
    rules.push({ match: ["addPullRequestReviewThreadReply", `threadId=${id}`], stdout: JSON.stringify({ data: { addPullRequestReviewThreadReply: { comment: { url: `https://x/${id}` } } } }) })
    rules.push(...failing(`resolve:${id}`, ["resolveReviewThread", `threadId=${id}`]))
    rules.push({ match: ["resolveReviewThread", `threadId=${id}`], stdout: JSON.stringify({ data: { resolveReviewThread: { thread: { id, isResolved: true } } } }) })
  }
  const pending = opts.pending ? [{ id: opts.pending.id, body: opts.pending.body ?? "", viewerDidAuthor: true, comments: { totalCount: opts.pending.comments } }] : []
  rules.push({ match: ["states:[PENDING]"], stdout: JSON.stringify({ data: { node: { reviews: { nodes: pending } } } }) })
  rules.push(...failing("add", ["addPullRequestReview("]))
  rules.push({ match: ["addPullRequestReview("], stdout: JSON.stringify({ data: { addPullRequestReview: { pullRequestReview: { id: "RV1" } } } }) })
  rules.push(...failing("submit", ["submitPullRequestReview"]))
  rules.push({ match: ["submitPullRequestReview"], stdout: JSON.stringify({ data: { submitPullRequestReview: { pullRequestReview: { url: "https://x/review" } } } }) })
  rules.push(...failing("delete", ["deletePullRequestReview"]))
  rules.push({ match: ["deletePullRequestReview"], stdout: JSON.stringify({ data: { deletePullRequestReview: { pullRequestReview: { id: "RV1" } } } }) })
  return rules
}

// 부른 GraphQL 문서를 이름으로 줄인다. 답글과 resolve 는 스레드 ID 를 붙인다
function steps(s: S): string[] {
  return s.gh.calls().map(({ argv }) => {
    if (argv.includes(".head.sha")) return "head"
    if (argv.includes(".status")) return "compare"
    const query = variable(argv, "query") ?? ""
    const name =
      ["addPullRequestReviewThreadReply", "addPullRequestReview(", "submitPullRequestReview", "deletePullRequestReview", "resolveReviewThread", "states:[PENDING]", "comments(last:100,"].find((n) =>
        query.includes(n),
      ) ?? "?"
    const short =
      {
        addPullRequestReviewThreadReply: "reply",
        "addPullRequestReview(": "add",
        submitPullRequestReview: "submit",
        deletePullRequestReview: "delete",
        resolveReviewThread: "resolve",
        "states:[PENDING]": "pending",
        "comments(last:100,": "thread",
      }[name] ?? name
    const id = variable(argv, "threadId") ?? variable(argv, "id")
    return short === "reply" || short === "resolve" || short === "thread" ? `${short}:${id}` : short
  })
}

function mutations(s: S): string[] {
  return steps(s).filter((step) => !/^(thread|pending|head|compare)/.test(step))
}

describe("reply-batch", () => {
  test("pending 리뷰를 만들고 답글을 붙인 뒤 COMMENT 로 한 번 낸다", (t) => {
    const s = setup(t)
    s.gh.setRules(replyRules({ T1: {}, T2: {} }))
    const map = s.write("map.json", JSON.stringify({ T1: "`코드` $HOME 반영", T2: "두 번째" }))
    const done = rt(s, ["reply-batch", "--repo", "o/r", "--pr", "7", map])
    assert.equal(done.code, 0, done.stderr)
    assert.deepEqual(steps(s), ["thread:T1", "thread:T2", "pending", "add", "reply:T1", "reply:T2", "submit"])
    const calls = s.gh.calls()
    assert.equal(variable(calls[3].argv, "pr"), "PR7")
    assert.deepEqual([variable(calls[4].argv, "review"), variable(calls[4].argv, "body")], ["RV1", "`코드` $HOME 반영"])
    assert.match(variable(calls[6].argv, "query")!, /event:COMMENT/)
    assert.equal(variable(calls[6].argv, "review"), "RV1")
    assert.match(done.stdout, /리뷰를 냈다: https:\/\/x\/review\n$/)
  })

  test("TSV map 은 본문 파일을 map 폴더 기준으로 읽는다", (t) => {
    const s = setup(t)
    s.gh.setRules(replyRules({ T1: {} }))
    s.write("a.md", "본문 A\n")
    const done = rt(s, ["reply-batch", "--repo", "o/r", s.write("map.tsv", "# 주석\n\nT1\ta.md\n")])
    assert.equal(done.code, 0, done.stderr)
    assert.equal(variable(s.gh.calls().find((c) => variable(c.argv, "threadId") === "T1")!.argv, "body"), "본문 A\n")
  })

  test("TSV map 의 본문은 같은 이름의 파일이 현재 폴더에 있어도 map 폴더의 것을 쓴다", (t) => {
    const s = setup(t)
    s.gh.setRules(replyRules({ T1: {} }))
    mkdirSync(join(s.root, "replies"))
    s.write("a.md", "현재 폴더의 다른 글")
    s.write("replies/a.md", "map 폴더의 답글")
    const done = rt(s, ["reply-batch", "--repo", "o/r", s.write("replies/map.tsv", "T1\ta.md\n")])
    assert.equal(done.code, 0, done.stderr)
    assert.equal(variable(s.gh.calls().find((c) => variable(c.argv, "threadId") === "T1")!.argv, "body"), "map 폴더의 답글")
  })

  test("- 는 표준 입력의 JSON 을 읽는다", (t) => {
    const s = setup(t)
    s.gh.setRules(replyRules({ T1: {} }))
    const done = rt(s, ["reply-batch", "--repo", "o/r", "-"], JSON.stringify({ T1: "본문" }))
    assert.equal(done.code, 0, done.stderr)
    assert.deepEqual(mutations(s), ["add", "reply:T1", "submit"])
  })

  test("내 pending 리뷰가 이미 있으면 새로 만들지 않고 그 리뷰에 붙인다", (t) => {
    const s = setup(t)
    s.gh.setRules(replyRules({ T1: {} }, { pending: { id: "RV9", comments: 0 } }))
    const done = rt(s, ["reply-batch", "--repo", "o/r", s.write("m.json", JSON.stringify({ T1: "본문" }))])
    assert.equal(done.code, 0, done.stderr)
    assert.deepEqual(mutations(s), ["reply:T1", "submit"])
    assert.deepEqual(
      s.gh
        .calls()
        .slice(-2)
        .map((c) => variable(c.argv, "review")),
      ["RV9", "RV9"],
    )
    assert.equal(done.stderr, "")
  })

  test("다른 사람의 pending 리뷰에는 붙이지 않고 내 리뷰를 새로 만든다", (t) => {
    const s = setup(t)
    const other = { id: "RV9", body: "", viewerDidAuthor: false, comments: { totalCount: 0 } }
    s.gh.setRules([{ match: ["states:[PENDING]"], stdout: JSON.stringify({ data: { node: { reviews: { nodes: [other] } } } }) }, ...replyRules({ T1: {} })])
    const done = rt(s, ["reply-batch", "--repo", "o/r", s.write("m.json", JSON.stringify({ T1: "본문" }))])
    assert.equal(done.code, 0, done.stderr)
    assert.deepEqual(mutations(s), ["add", "reply:T1", "submit"])
    assert.equal(variable(s.gh.calls().at(-1)!.argv, "review"), "RV1")
  })

  test("pending 리뷰를 만들지 못했으면 답글을 달지 않고 1", (t) => {
    const s = setup(t)
    s.gh.setRules([{ match: ["addPullRequestReview("], stdout: JSON.stringify({ data: { addPullRequestReview: { pullRequestReview: null } } }) }, ...replyRules({ T1: {} })])
    const done = rt(s, ["reply-batch", "--repo", "o/r", s.write("m.json", JSON.stringify({ T1: "본문" }))])
    assert.equal(done.code, 1, done.stdout)
    assert.deepEqual(mutations(s), ["add"])
  })

  test("앞선 실행의 답글이 붙은 pending 리뷰라도 다른 초안이 함께 있으면 내지 않고 3", (t) => {
    const s = setup(t)
    s.gh.setRules(replyRules({ T1: { mine: [{ body: "본문", state: "PENDING" }] } }, { pending: { id: "RV9", comments: 2 } }))
    const done = rt(s, ["reply-batch", "--repo", "o/r", s.write("m.json", JSON.stringify({ T1: "본문" }))])
    assert.equal(done.code, 3, done.stdout)
    assert.match(done.stderr, /다른 초안 댓글 1건/)
    assert.deepEqual(mutations(s), [])
  })

  test("답글을 바로 공개하지 않고 pending 리뷰에 붙인다", (t) => {
    const s = setup(t)
    s.gh.setRules(replyRules({ T1: {} }))
    assert.equal(rt(s, ["reply-batch", "--repo", "o/r", s.write("m.json", JSON.stringify({ T1: "본문" }))]).code, 0)
    const reply = s.gh.calls().find(({ argv }) => variable(argv, "threadId") === "T1")!
    assert.match(variable(reply.argv, "query")!, /pullRequestReviewId:\$review/)
  })

  test("pending 리뷰에 다른 초안 댓글이 있으면 아무것도 달지 않고 3", (t) => {
    const s = setup(t)
    s.gh.setRules(replyRules({ T1: {} }, { pending: { id: "RV9", comments: 2 } }))
    const map = s.write("m.json", JSON.stringify({ T1: "본문" }))
    for (const extra of [[], ["--dry-run"]]) {
      const done = rt(s, ["reply-batch", "--repo", "o/r", ...extra, map])
      assert.equal(done.code, 3)
      assert.match(done.stderr, /초안 댓글 2건.*--with-pending/s)
    }
    assert.deepEqual(mutations(s), [])
  })

  test("pending 리뷰에 총평만 있어도 확인 전에는 게시하지 않는다", (t) => {
    const s = setup(t)
    s.gh.setRules(replyRules({ T1: {} }, { pending: { id: "RV9", comments: 0, body: "미공개 총평" } }))
    const args = ["reply-batch", "--repo", "o/r", s.write("m.json", JSON.stringify({ T1: "본문" }))]
    const blocked = rt(s, args)
    assert.equal(blocked.code, 3)
    assert.match(blocked.stderr, /총평 본문.*--with-pending/s)
    assert.doesNotMatch(blocked.stderr, /미공개 총평/)
    assert.deepEqual(mutations(s), [])

    const allowed = rt(s, [...args, "--with-pending"])
    assert.equal(allowed.code, 0, allowed.stderr)
    assert.match(allowed.stderr, /함께 나간다.*총평 본문/)
    assert.deepEqual(mutations(s), ["reply:T1", "submit"])
  })

  test("--with-pending 이면 초안과 함께 내고 알린다", (t) => {
    const s = setup(t)
    s.gh.setRules(replyRules({ T1: {} }, { pending: { id: "RV9", comments: 2 } }))
    const done = rt(s, ["reply-batch", "--repo", "o/r", "--with-pending", s.write("m.json", JSON.stringify({ T1: "본문" }))])
    assert.equal(done.code, 0, done.stderr)
    assert.deepEqual(mutations(s), ["reply:T1", "submit"])
    assert.match(done.stderr, /함께 나간다.*다른 초안 댓글 2건/)
  })

  test("리뷰를 내지 않으면 다른 초안이 있어도 멈추지도 알리지도 않는다", (t) => {
    const s = setup(t)
    s.gh.setRules(replyRules({ T1: { mine: [{ body: "본문", state: "SUBMITTED" }] } }, { pending: { id: "RV9", comments: 2 } }))
    const done = rt(s, ["reply-batch", "--repo", "o/r", s.write("m.json", JSON.stringify({ T1: "본문" }))])
    assert.deepEqual([done.code, done.stderr], [0, ""])
    assert.deepEqual(mutations(s), [])
  })

  test("본문에 재트리거 토큰이나 auto-link 가 있으면 gh 를 부르지 않고 3", (t) => {
    const s = setup(t)
    s.gh.setRules(replyRules({ T1: {}, T2: {} }))
    const map = s.write("m.json", JSON.stringify({ T1: "반영 완료\n/review 다시", T2: "`#12` 는 괜찮다" }))
    const done = rt(s, ["reply-batch", "--repo", "o/r", map])
    assert.equal(done.code, 3)
    assert.match(done.stderr, /^\[T1\]:2: 재트리거 토큰 `\/review`\n/)
    assert.doesNotMatch(done.stderr, /\[T2\]/)
    assert.equal(s.gh.calls().length, 0)
  })

  test("--allow-refs 면 검사에 걸려도 단다", (t) => {
    const s = setup(t)
    s.gh.setRules(replyRules({ T1: {} }))
    const done = rt(s, ["reply-batch", "--repo", "o/r", "--allow-refs", s.write("m.json", JSON.stringify({ T1: "이슈로 등록 (#12)" }))])
    assert.equal(done.code, 0, done.stderr)
    assert.deepEqual(mutations(s), ["add", "reply:T1", "submit"])
  })

  test("같은 본문의 내 답글이 이미 있는 스레드는 건너뛴다", (t) => {
    const s = setup(t)
    s.gh.setRules(replyRules({ T1: { mine: [{ body: "본문 1\n", state: "SUBMITTED" }] }, T2: {} }))
    const done = rt(s, ["reply-batch", "--repo", "o/r", s.write("m.json", JSON.stringify({ T1: "본문 1", T2: "본문 2" }))])
    assert.equal(done.code, 0, done.stderr)
    assert.deepEqual(mutations(s), ["add", "reply:T2", "submit"])
    assert.match(done.stdout, /\[T1\] 같은 답글이 이미 있어 건너뛴다/)
  })

  for (const [name, thread, body] of [
    ["내가 앞서 단 다른 답글이 있어도", { mine: [{ body: "지난 답글", state: "SUBMITTED" }] }, "이번 답글"],
    ["다른 사람이 같은 본문을 남겼어도", {}, "지적"],
  ] as const) {
    test(`${name} 이미 단 답글로 보지 않고 새로 단다`, (t) => {
      const s = setup(t)
      s.gh.setRules(replyRules({ T1: thread as Thread }))
      const done = rt(s, ["reply-batch", "--repo", "o/r", s.write("m.json", JSON.stringify({ T1: body }))])
      assert.equal(done.code, 0, done.stderr)
      assert.deepEqual(mutations(s), ["add", "reply:T1", "submit"])
    })
  }

  for (const [name, comments, reads] of [
    ["댓글 목록이 없으면", { nodes: null }, 1],
    ["이전 페이지가 있는지 모르면", { pageInfo: {} }, 1],
    ["이전 페이지의 커서가 없으면", { pageInfo: { hasPreviousPage: true, startCursor: null } }, 1],
    ["이전 페이지의 커서가 되풀이되면", { pageInfo: { hasPreviousPage: true, startCursor: "page1" } }, 2],
  ] as const) {
    test(`${name} 같은 답글이 있는지 모르므로 달지 않고 1`, (t) => {
      const s = setup(t)
      const rules = replyRules({ T1: {} })
      const data = JSON.parse(rules[0].stdout!)
      Object.assign(data.data.node.comments, comments)
      const then = () => {
        if (s.gh.calls().length > 3) throw new Error("같은 페이지를 되풀이해 조회한다")
      }
      s.gh.setRules([{ ...rules[0], stdout: JSON.stringify(data), then }, ...rules.slice(1)])
      const done = rt(s, ["reply-batch", "--repo", "o/r", s.write("m.json", JSON.stringify({ T1: "본문" }))])
      assert.equal(done.code, 1, done.stdout)
      assert.deepEqual(steps(s), Array(reads).fill("thread:T1"))
    })
  }

  test("건너뛸지, 닫을지, 초안을 함께 낼지 정하는 값을 대상 PR 에서 묻는다", (t) => {
    const s = setup(t)
    s.gh.setRules(replyRules({ T1: {} }))
    assert.equal(rt(s, ["reply-batch", "--repo", "o/r", "--dry-run", s.write("m.json", JSON.stringify({ T1: "본문" }))]).code, 0)
    const [thread, pending] = s.gh.calls().map(({ argv }) => argv)
    for (const field of ["isResolved", "body", "state", "viewerDidAuthor", "hasPreviousPage", "startCursor"]) assert.match(variable(thread, "query")!, new RegExp(`\\b${field}\\b`))
    for (const field of ["body", "viewerDidAuthor", "totalCount"]) assert.match(variable(pending, "query")!, new RegExp(`\\b${field}\\b`))
    assert.match(variable(thread, "query")!, /before:\$before/)
    assert.equal(variable(pending, "pr"), "PR7")
  })

  test("이전 페이지의 같은 답글을 찾아 중복 게시를 막는다", (t) => {
    const s = setup(t)
    const rules = replyRules({ T1: {} })
    const first = JSON.parse(rules[0].stdout!).data.node
    s.gh.setRules([
      {
        match: ["comments(last:100,", "id=T1", "before=page1"],
        stdout: JSON.stringify({
          data: {
            node: {
              comments: {
                nodes: [{ body: "본문", state: "SUBMITTED", viewerDidAuthor: true }],
                pageInfo: { hasPreviousPage: false },
              },
            },
          },
        }),
      },
      {
        ...rules[0],
        stdout: JSON.stringify({
          data: {
            node: {
              ...first,
              comments: { ...first.comments, pageInfo: { hasPreviousPage: true, startCursor: "page1" } },
            },
          },
        }),
      },
      ...rules.slice(1),
    ])
    const done = rt(s, ["reply-batch", "--repo", "o/r", s.write("m.json", JSON.stringify({ T1: "본문" }))])
    assert.equal(done.code, 0, done.stderr)
    assert.deepEqual(steps(s), ["thread:T1", "thread:T1", "pending"])
  })

  test("모두 이미 냈으면 리뷰를 만들지도 내지도 않는다", (t) => {
    const s = setup(t)
    s.gh.setRules(replyRules({ T1: { mine: [{ body: "본문", state: "SUBMITTED" }] } }))
    const done = rt(s, ["reply-batch", "--repo", "o/r", s.write("m.json", JSON.stringify({ T1: "본문" }))])
    assert.equal(done.code, 0)
    assert.deepEqual(mutations(s), [])
  })

  test("앞선 실행이 pending 리뷰에 붙이고 멈췄으면 이어서 붙이고 낸다", (t) => {
    const s = setup(t)
    s.gh.setRules(replyRules({ T1: { mine: [{ body: "본문 1", state: "PENDING" }] }, T2: {} }, { pending: { id: "RV9", comments: 1 } }))
    const done = rt(s, ["reply-batch", "--repo", "o/r", s.write("m.json", JSON.stringify({ T1: "본문 1", T2: "본문 2" }))])
    assert.equal(done.code, 0, done.stderr)
    assert.deepEqual(mutations(s), ["reply:T2", "submit"])
    assert.equal(done.stderr, "")
  })

  test("pending 에만 붙어 있고 새 답글이 없어도 리뷰를 낸다", (t) => {
    const s = setup(t)
    s.gh.setRules(replyRules({ T1: { mine: [{ body: "본문", state: "PENDING" }] } }, { pending: { id: "RV9", comments: 1 } }))
    const done = rt(s, ["reply-batch", "--repo", "o/r", s.write("m.json", JSON.stringify({ T1: "본문" }))])
    assert.equal(done.code, 0)
    assert.deepEqual(mutations(s), ["submit"])
  })

  test("답글이 중간에 실패하면 이번에 만든 pending 리뷰를 지우고 1", (t) => {
    const s = setup(t)
    s.gh.setRules(replyRules({ T1: {}, T2: {}, T3: {} }, { fail: ["reply:T2"] }))
    const done = rt(s, ["reply-batch", "--repo", "o/r", s.write("m.json", JSON.stringify({ T1: "a", T2: "b", T3: "c" }))])
    assert.equal(done.code, 1)
    assert.deepEqual(mutations(s), ["add", "reply:T1", "reply:T2", "delete"])
    assert.equal(variable(s.gh.calls().at(-1)!.argv, "review"), "RV1")
    assert.match(done.stderr, /reply:T2 boom\n.*pending 리뷰를 지웠다/s)
  })

  test("리뷰 내기가 실패해도 이번에 만든 pending 리뷰를 지운다", (t) => {
    const s = setup(t)
    s.gh.setRules(replyRules({ T1: {} }, { fail: ["submit"] }))
    const done = rt(s, ["reply-batch", "--repo", "o/r", s.write("m.json", JSON.stringify({ T1: "a" }))])
    assert.equal(done.code, 1)
    assert.deepEqual(mutations(s), ["add", "reply:T1", "submit", "delete"])
  })

  for (const [name, match, expected] of [
    ["pending 리뷰 조회", "states:[PENDING]", []],
    ["답글 달기", "addPullRequestReviewThreadReply", ["add", "reply:T1", "delete"]],
  ] as const) {
    test(`${name}의 응답을 읽지 못하면 성공으로 보지 않고 스레드도 닫지 않는다`, (t) => {
      const s = setup(t)
      s.gh.setRules([{ match: [match], stdout: "<html>502</html>" }, ...replyRules({ T1: {} })])
      const done = rt(s, ["reply-batch", "--repo", "o/r", "--resolve", "--no-fix", s.write("m.json", JSON.stringify({ T1: "a" }))])
      assert.equal(done.code, 1, done.stdout)
      assert.deepEqual(mutations(s), expected)
    })
  }

  test("지우기도 실패하면 다시 돌려 이어 가라고 알린다", (t) => {
    const s = setup(t)
    s.gh.setRules(replyRules({ T1: {} }, { fail: ["submit", "delete"] }))
    const done = rt(s, ["reply-batch", "--repo", "o/r", s.write("m.json", JSON.stringify({ T1: "a" }))])
    assert.equal(done.code, 1)
    assert.match(done.stderr, /RV1\)를 지우지 못했다.*이어서 단다/)
  })

  test("원래 있던 pending 리뷰는 실패해도 지우지 않는다", (t) => {
    const s = setup(t)
    s.gh.setRules(replyRules({ T1: {}, T2: {} }, { pending: { id: "RV9", comments: 0 }, fail: ["reply:T2"] }))
    const done = rt(s, ["reply-batch", "--repo", "o/r", s.write("m.json", JSON.stringify({ T1: "a", T2: "b" }))])
    assert.equal(done.code, 1)
    assert.deepEqual(mutations(s), ["reply:T1", "reply:T2"])
    assert.match(done.stderr, /다시 돌리면 이미 붙은 답글은 건너뛰고 이어서 단다/)
  })

  test("--resolve 는 리뷰를 낸 뒤 미해결 스레드만 resolve 한다", (t) => {
    const s = setup(t)
    s.gh.setRules([
      ...replyRules({ T1: {}, T2: { resolved: true } }),
      { match: ["repos/o/r/pulls/7", ".head.sha"], stdout: HEAD },
      { match: [`repos/o/r/compare/${FIX}...${HEAD}`, ".status"], stdout: "ahead" },
    ])
    const done = rt(s, ["reply-batch", "--repo", "o/r", "--resolve", "--fix-commit", FIX, s.write("m.json", JSON.stringify({ T1: "a", T2: "b" }))])
    assert.equal(done.code, 0, done.stderr)
    assert.deepEqual(steps(s).slice(-9), ["head", "compare", "add", "reply:T1", "reply:T2", "submit", "head", "compare", "resolve:T1"])
    assert.match(done.stdout, /T1 resolved=true\n$/)
  })

  test("--resolve --no-fix 는 수정 커밋을 묻지 않고 닫고, 하나가 실패해도 나머지를 닫은 뒤 1", (t) => {
    const s = setup(t)
    s.gh.setRules(replyRules({ T1: {}, T2: {} }, { fail: ["resolve:T1"] }))
    const done = rt(s, ["reply-batch", "--repo", "o/r", "--resolve", "--no-fix", s.write("m.json", JSON.stringify({ T1: "a", T2: "b" }))])
    assert.equal(done.code, 1)
    assert.deepEqual(steps(s).slice(-6), ["add", "reply:T1", "reply:T2", "submit", "resolve:T1", "resolve:T2"])
    assert.ok(!steps(s).includes("head"))
  })

  test("닫을 근거로 준 수정 커밋 인자가 틀리면 답글도 닫기도 하지 않고 2", (t) => {
    const s = setup(t)
    s.gh.setRules([...replyRules({ T1: {} }), { match: [".head.sha"], stdout: FIX }])
    const map = s.write("m.json", JSON.stringify({ T1: "a" }))
    for (const args of [
      ["--fix-commit", FIX, map],
      ["--resolve", "--fix-commit", FIX.slice(0, 7), map],
      ["--resolve", "--no-fix", map, "--fix-commit"],
    ]) {
      const done = rt(s, ["reply-batch", "--repo", "o/r", ...args])
      assert.equal(done.code, 2, args.join(" "))
      assert.match(done.stderr, /--fix-commit 에는 --resolve 와 함께 40자리/)
    }
    assert.equal(s.gh.calls().length, 0)
  })

  test("수정 커밋을 생략하면 GitHub 에 요청하지 않는다", (t) => {
    const s = setup(t)
    const done = rt(s, ["reply-batch", "--repo", "o/r", "--resolve", "map.json"])
    assert.equal(done.code, 2)
    assert.match(done.stderr, /--fix-commit.*push/)
    assert.equal(s.gh.calls().length, 0)
  })

  test("수정 커밋이 PR 에 없거나 원격 조회가 실패하면 답글도 닫기도 실행하지 않는다", (t) => {
    const s = setup(t)
    const map = s.write("map.json", JSON.stringify({ T1: "a" }))
    for (const result of [{ stdout: "behind" }, { stdout: "diverged" }, { code: 1 }]) {
      s.gh.setRules([...replyRules({ T1: {} }), { match: ["repos/o/r/pulls/7", ".head.sha"], stdout: HEAD }, { match: [`repos/o/r/compare/${FIX}...${HEAD}`, ".status"], ...result }])
      const done = rt(s, ["reply-batch", "--repo", "o/r", "--resolve", "--fix-commit", FIX, map])
      assert.equal(done.code, 1, done.stderr)
      assert.match(done.stderr, /push 한 뒤 PR head 를 확인/)
      assert.deepEqual(mutations(s), [])
    }
  })

  test("스레드가 이미 닫혀 있어도 수정 커밋이 PR 에 없으면 반영했다는 답글을 달지 않는다", (t) => {
    const s = setup(t)
    s.gh.setRules([
      ...replyRules({ T1: { resolved: true } }),
      { match: ["repos/o/r/pulls/7", ".head.sha"], stdout: HEAD },
      { match: [`repos/o/r/compare/${FIX}...${HEAD}`, ".status"], stdout: "diverged" },
    ])
    const done = rt(s, ["reply-batch", "--repo", "o/r", "--resolve", "--fix-commit", FIX, s.write("map.json", JSON.stringify({ T1: "a" }))])
    assert.equal(done.code, 1, done.stdout)
    assert.match(done.stderr, /push 한 뒤 PR head 를 확인/)
    assert.deepEqual(mutations(s), [])
  })

  test("답글은 이미 달려 닫기만 남은 재실행도 수정 커밋이 PR 에 없으면 닫지 않는다", (t) => {
    const s = setup(t)
    s.gh.setRules([...replyRules({ T1: { mine: [{ body: "a", state: "SUBMITTED" }] } }), { match: [".head.sha"], stdout: HEAD }, { match: [".status"], stdout: "diverged" }])
    const done = rt(s, ["reply-batch", "--repo", "o/r", "--resolve", "--fix-commit", FIX, s.write("map.json", JSON.stringify({ T1: "a" }))])
    assert.equal(done.code, 1, done.stdout)
    assert.match(done.stderr, /스레드는 닫지 않았다/)
    assert.deepEqual(mutations(s), [])
  })

  for (const [name, head, compare] of [
    ["head 조회가 실패하면", { stdout: FIX, code: 1 }, {}],
    ["head 가 비어 있으면", { stdout: "\n" }, { stdout: "ahead" }],
    ["비교 조회가 실패하면", { stdout: HEAD }, { stdout: "ahead", code: 1 }],
  ] as const) {
    test(`수정 커밋 확인: ${name} 다른 값이 맞아 보여도 답글도 닫기도 하지 않는다`, (t) => {
      const s = setup(t)
      s.gh.setRules([...replyRules({ T1: {} }), { match: [".head.sha"], ...head }, { match: [".status"], ...compare }])
      const done = rt(s, ["reply-batch", "--repo", "o/r", "--resolve", "--fix-commit", FIX, s.write("map.json", JSON.stringify({ T1: "a" }))])
      assert.equal(done.code, 1, done.stdout)
      assert.deepEqual(mutations(s), [])
    })
  }

  test("답글을 낸 사이 원격 head 에서 수정 커밋이 빠지면 스레드를 닫지 않는다", (t) => {
    const s = setup(t)
    const rules = replyRules({ T1: {} })
    const afterSubmit = [...rules, { match: [".head.sha"], stdout: HEAD }, { match: [`repos/o/r/compare/${FIX}...${HEAD}`, ".status"], stdout: "behind" }]
    const submit = rules.find((rule) => rule.match?.includes("submitPullRequestReview"))!
    submit.then = () => s.gh.setRules(afterSubmit)
    s.gh.setRules([...rules, { match: [".head.sha"], stdout: FIX }])
    const map = s.write("map.json", JSON.stringify({ T1: "a" }))
    const done = rt(s, ["reply-batch", "--repo", "o/r", "--resolve", "--fix-commit", FIX, map])
    assert.equal(done.code, 1, done.stderr)
    assert.deepEqual(mutations(s), ["add", "reply:T1", "submit"])
    assert.match(done.stderr, /스레드는 닫지 않았다/)
  })

  test("resolve 가 실패하면 답글은 그대로 두고 1", (t) => {
    const s = setup(t)
    s.gh.setRules([...replyRules({ T1: {} }, { fail: ["resolve:T1"] }), { match: [".head.sha"], stdout: FIX }])
    const done = rt(s, ["reply-batch", "--repo", "o/r", "--resolve", "--fix-commit", FIX, s.write("m.json", JSON.stringify({ T1: "a" }))])
    assert.equal(done.code, 1)
    assert.deepEqual(mutations(s), ["add", "reply:T1", "submit", "resolve:T1"])
    assert.match(done.stderr, /답글은 모두 나갔다\. 같은 명령을 다시 돌리면/)
  })

  test("--dry-run 은 읽기만 하고 할 일을 낸다", (t) => {
    const s = setup(t)
    s.gh.setRules([...replyRules({ T1: {}, T2: { mine: [{ body: "b", state: "SUBMITTED" }] } }), { match: [".head.sha"], stdout: FIX }])
    const done = rt(s, ["reply-batch", "--repo", "o/r", "--dry-run", "--resolve", "--fix-commit", FIX, s.write("m.json", JSON.stringify({ T1: "a", T2: "b" }))])
    assert.equal(done.code, 0, done.stderr)
    assert.deepEqual(mutations(s), [])
    assert.equal(
      done.stdout,
      "할 일: PR #7 리뷰: 새 pending 리뷰를 만든다\n[T2] 같은 답글이 이미 있어 건너뛴다\n할 일: [T1] 답글을 단다\n할 일: 리뷰를 COMMENT 로 한 번 낸다\n할 일: [T1] resolve 한다\n할 일: [T2] resolve 한다\n",
    )
  })

  test("다른 PR 의 스레드가 섞이면 아무것도 달지 않고 2", (t) => {
    const s = setup(t)
    s.gh.setRules(replyRules({ T1: {}, T2: { pr: 8 } }))
    const done = rt(s, ["reply-batch", "--repo", "o/r", s.write("m.json", JSON.stringify({ T1: "a", T2: "b" }))])
    assert.equal(done.code, 2)
    assert.deepEqual(mutations(s), [])
    assert.match(done.stderr, /PR #8/)
  })

  test("--repo 가 없어도 다른 저장소의 번호가 같은 PR 이 섞이면 아무것도 달지 않고 2", (t) => {
    const s = setup(t)
    const rules = replyRules({ T1: {}, T2: { url: "https://github.com/x/y/pull/7" } })
    const second = rules.find((rule) => rule.match?.includes("id=T2"))!
    second.stdout = second.stdout!.replace('"id":"PR7"', '"id":"OTHER7"')
    s.gh.setRules(rules)
    const done = rt(s, ["reply-batch", s.write("m.json", JSON.stringify({ T1: "a", T2: "b" }))])
    assert.equal(done.code, 2, done.stdout)
    assert.deepEqual(mutations(s), [])
  })

  test("--pr 와 스레드의 PR 이 다르면 2", (t) => {
    const s = setup(t)
    s.gh.setRules(replyRules({ T1: {} }))
    const done = rt(s, ["reply-batch", "--repo", "o/r", "--pr", "9", s.write("m.json", JSON.stringify({ T1: "a" }))])
    assert.equal(done.code, 2)
    assert.deepEqual(mutations(s), [])
  })

  test("스레드를 찾지 못하면 아무것도 달지 않고 2", (t) => {
    const s = setup(t)
    s.gh.setRules([{ match: ["comments(last:100,"], stdout: '{"data":{"node":null}}' }])
    const done = rt(s, ["reply-batch", "--repo", "o/r", s.write("m.json", JSON.stringify({ TX: "a" }))])
    assert.equal(done.code, 2)
    assert.match(done.stderr, /찾을 수 없다: TX\n아무것도 달지 않았다/)
    assert.deepEqual(mutations(s), [])
  })

  test("댓글 ID 처럼 스레드가 아닌 ID 를 주면 아무것도 달지 않고 2", (t) => {
    const s = setup(t)
    s.gh.setRules([{ match: ["comments(last:100,"], stdout: '{"data":{"node":{}}}' }])
    const done = rt(s, ["reply-batch", "--repo", "o/r", s.write("m.json", JSON.stringify({ PRRC_1: "a" }))])
    assert.equal(done.code, 2)
    assert.match(done.stderr, /리뷰 스레드가 아니거나 찾을 수 없다: PRRC_1/)
    assert.deepEqual(mutations(s), [])
  })

  test("map 의 ID 나 본문이 비었거나 글자가 아니거나 칸이 남으면 gh 를 부르지 않고 2", (t) => {
    const s = setup(t)
    s.gh.setRules(replyRules({ T1: {} }))
    s.write("a.md", "x")
    for (const [text, message] of [
      ['{" ": "본문"}', /본문은 비지 않은 문자열/],
      ['{"T1": ["본문"]}', /본문은 비지 않은 문자열/],
      ['{"T1": "하나", " T1 ": "둘"}', /T1 가 두 번 나온다/],
      [" \ta.md\n", /줄 1: `THREAD_ID<탭>본문파일` 꼴이 아니다/],
      ["T1\ta.md\ta.md\n", /줄 1: `THREAD_ID<탭>본문파일` 꼴이 아니다/],
    ] as const) {
      const done = rt(s, ["reply-batch", "--repo", "o/r", s.write("m.txt", text)])
      assert.equal(done.code, 2, text)
      assert.match(done.stderr, message)
    }
    assert.equal(s.gh.calls().length, 0)
  })

  test("map 이 틀리면 gh 를 부르지 않고 2", (t) => {
    const s = setup(t)
    s.write("a.md", "x")
    s.write("blank.md", " \n")
    const cases: [string, RegExp][] = [
      ["T1\ta.md\nT2\tblank.md\n", /줄 2: 본문 파일이 비어 있다/],
      ["T1 a.md\n", /줄 1: `THREAD_ID<탭>본문파일` 꼴이 아니다/],
      ["T1\tnope.md\n", /줄 1: 본문 파일을 읽을 수 없다/],
      ["# 비었다\n", /달 답글이 없다/],
      ["T1\ta.md\nT1\ta.md\n", /T1 가 두 번 나온다/],
      ['{"T1": ""}', /본문은 비지 않은 문자열/],
      ['{"T1": ', /JSON 을 읽지 못했다/],
    ]
    for (const [text, message] of cases) {
      const done = rt(s, ["reply-batch", "--repo", "o/r", s.write("m.txt", text)])
      assert.equal(done.code, 2, text)
      assert.match(done.stderr, message)
      assert.equal(done.stderr.split("\n")[0], USAGE_HEADER)
      assert.match(done.stderr, /예시: node review_threads\.ts reply-batch --repo owner\/repo --pr 1 map\.json/)
      assert.match(done.stderr, /예시: node review_threads\.ts reply-batch --repo owner\/repo --pr 1 map\.tsv/)
    }
    const missing = rt(s, ["reply-batch", "--repo", "o/r", join(s.root, "none.tsv")])
    assert.equal(missing.code, 2)
    assert.match(missing.stderr, /map 파일을 읽을 수 없다/)
    assert.match(missing.stderr, /map\.json/)
    assert.match(missing.stderr, /map\.tsv/)
    assert.equal(rt(s, ["reply-batch", "--pr", "x", "m.txt"]).code, 2)
    assert.equal(s.gh.calls().length, 0)
  })
})

describe("reply", () => {
  test("한 건도 같은 길로 리뷰 하나에 붙여 낸다", (t) => {
    const s = setup(t)
    s.gh.setRules(replyRules({ T1: {} }))
    const done = rt(s, ["reply", "--repo", "o/r", "T1", s.write("b.md", "`코드` $HOME")])
    assert.equal(done.code, 0, done.stderr)
    assert.deepEqual(mutations(s), ["add", "reply:T1", "submit"])
    assert.equal(variable(s.gh.calls()[3].argv, "body"), "`코드` $HOME")
  })

  test("본문 파일이 없으면 gh 를 부르지 않고 2", (t) => {
    const s = setup(t)
    const done = rt(s, ["reply", "T1", join(s.root, "nope.md")])
    assert.equal(done.code, 2)
    assert.match(done.stderr, /본문 파일을 읽을 수 없다: .*nope\.md/)
    assert.equal(s.gh.calls().length, 0)
  })

  test("인자 수가 틀리면 2", (t) => {
    const s = setup(t)
    assert.equal(rt(s, ["reply", "T1"]).code, 2)
  })

  test("인자가 남으면 앞의 것만 달지 않고 2", (t) => {
    const s = setup(t)
    s.gh.setRules(replyRules({ T1: {}, T2: {} }))
    const body = s.write("b.md", "본문")
    const maps = ["T1", "T2"].map((id) => s.write(`${id}.json`, JSON.stringify({ [id]: "본문" })))
    for (const args of [
      ["reply", "T1", body, body],
      ["reply-batch", ...maps],
    ])
      assert.equal(rt(s, args).code, 2, args[0])
    assert.equal(s.gh.calls().length, 0)
  })

  test("답글 명령에 쓰지 않는 옵션이나 값이 빠진 옵션이 섞이면 gh 를 부르지 않고 2", (t) => {
    const s = setup(t)
    s.gh.setRules(replyRules({ T1: {} }))
    const body = s.write("b.md", "본문")
    const map = s.write("m.json", JSON.stringify({ T1: "본문" }))
    for (const args of [
      ["reply", `--fix-commit=${FIX}`, body],
      ["reply", "--limit=3", body],
      ["reply", "T1", body, "--count"],
      ["reply-batch", "--count", map],
      ["reply-batch", "--marker", "T1", map],
      ["reply-batch", map, "--repo"],
    ]) {
      const done = rt(s, args)
      assert.deepEqual([done.code, done.stdout, s.gh.calls().length], [2, "", 0], args.join(" "))
    }
  })

  test("답글 옵션을 다른 명령에 주면 gh 를 부르지 않고 2", (t) => {
    const s = setup(t)
    for (const args of [
      ["resolve", "--dry-run", "T1"],
      ["list", "--resolve", "o", "r", "1"],
      ["show", "--pr", "7", "T1"],
    ]) {
      const done = rt(s, args)
      assert.equal(done.code, 2, args.join(" "))
      assert.match(done.stderr, /reply 와 reply-batch 에만 쓴다/)
    }
    assert.equal(s.gh.calls().length, 0)
  })
})

describe("resolve", () => {
  function resolveIds(s: S, args: string[], input = "") {
    s.gh.setRules(["T1", "T2"].map((id): Rule => ({ match: [`threadId=${id}`], stdout: `${id} resolved=true\n` })))
    const done = rt(s, ["resolve", "--repo", "o/r", ...args], input)
    return { ...done, ids: s.gh.calls().map((c) => variable(c.argv, "threadId")) }
  }

  test("인자를 하나씩 resolve 하고 결과 줄을 낸다", (t) => {
    const s = setup(t)
    const done = resolveIds(s, ["T1", "T2"])
    assert.deepEqual([done.code, done.ids, done.stdout], [0, ["T1", "T2"], "T1 resolved=true\nT2 resolved=true\n"])
    assert.equal(s.gh.calls()[0].argv.at(-1), '.data.resolveReviewThread.thread | "\\(.id) resolved=\\(.isResolved)"')
  })

  test("값을 받지 않는 옵션에 값을 붙이면 스레드를 닫지 않고 2 로 멈춘다", (t) => {
    const s = setup(t)
    const done = resolveIds(s, ["--dry-run=true", "T1"])
    assert.deepEqual([done.code, done.ids], [2, []])
    assert.match(done.stderr, /모르는 옵션: --dry-run=true/)
  })

  test("resolve 에 답글 옵션이나 모르는 짧은 옵션이 섞이면 스레드를 하나도 닫지 않고 2 로 멈춘다", (t) => {
    for (const option of ["-n", "--pr=7", "--with-pending", "--allow-refs"]) {
      const done = resolveIds(setup(t), [option, "T1"])
      assert.deepEqual([done.code, done.ids], [2, []], option)
    }
  })

  for (const [args, reason, input] of [
    [[`--fix-commit=${FIX}`, "T1"], /ID 나 파일 자리에 하이픈으로 시작하는 인자가 있다: --fix-commit=/],
    [["--limit=3", "T1"], /ID 나 파일 자리에 하이픈으로 시작하는 인자가 있다: --limit=3/],
    [["--marker=x", "T1"], /ID 나 파일 자리에 하이픈으로 시작하는 인자가 있다: --marker=x/],
    [[`T1 --fix-commit=${FIX}`], /ID 나 파일 자리에 하이픈으로 시작하는 인자가 있다: --fix-commit=/],
    [["-"], /ID 나 파일 자리에 하이픈으로 시작하는 인자가 있다: --fix-commit=/, `T1\n--fix-commit=${FIX}\n`],
    [["-"], /하이픈으로 시작하는 인자가 있다: -\./, "- T1\n- T2\n"],
    [["T1", "--repo"], /--repo 는 <owner>\/<repo> 꼴이어야 한다/],
    [["--marker", "T1", "T2"], /--marker 는 carried 에만 쓴다: resolve/],
    [["--count", "T1"], /--count 는 list 와 list-all 에만 쓴다: resolve/],
  ] as [string[], RegExp, string?][]) {
    test(`쓸 수 없는 옵션이 섞이면 스레드를 하나도 닫지 않고 2: ${args.join(" ")}${input ? ` (입력 ${JSON.stringify(input)})` : ""}`, (t) => {
      const done = resolveIds(setup(t), args, input)
      assert.deepEqual([done.code, done.ids, done.stdout], [2, [], ""])
      assert.match(done.stderr, reason)
    })
  }

  test("zsh 가 나누지 않은 변수는 인자 하나로 오지만 공백으로 나눈다", (t) => {
    assert.deepEqual(resolveIds(setup(t), ["T1 T2"]).ids, ["T1", "T2"])
  })

  test("- 는 표준 입력에서 읽는다", (t) => {
    assert.deepEqual(resolveIds(setup(t), ["-"], "T1\nT2\n\n").ids, ["T1", "T2"])
  })

  test("읽은 ID 가 없으면 2", (t) => {
    const done = resolveIds(setup(t), ["-"], "\n")
    assert.deepEqual([done.code, done.ids], [2, []])
  })

  test("하나가 실패해도 나머지를 돌고 1", (t) => {
    const s = setup(t)
    s.gh.setRules([
      { match: ["threadId=T1"], stderr: "boom\n", code: 1 },
      { match: ["threadId=T2"], stdout: "T2 resolved=true\n" },
    ])
    const done = rt(s, ["resolve", "T1", "T2"])
    assert.deepEqual([done.code, done.stdout, done.stderr], [1, "T2 resolved=true\n", "boom\n"])
  })

  test("닫혔다는 응답이 아니면 그 스레드를 실패로 세고 나머지를 돌린 뒤 1", (t) => {
    for (const answer of ["T1 resolved=false\n", "null resolved=null\n"]) {
      const s = setup(t)
      s.gh.setRules([
        { match: ["threadId=T1"], stdout: answer },
        { match: ["threadId=T2"], stdout: "T2 resolved=true\n" },
      ])
      const done = rt(s, ["resolve", "T1", "T2"])
      assert.deepEqual([done.code, done.stdout], [1, `${answer}T2 resolved=true\n`])
      assert.match(done.stderr, /^\[T1\] resolve 실패/)
    }
  })
})

describe("--repo 와 호스트", () => {
  test("--repo 는 어느 자리에 와도 되고 = 꼴도 받는다. origin 과 같은 저장소면 gh 로 호스트를 찾지 않는다", (t) => {
    const s = setup(t)
    s.gh.setRules([{ match: ["graphql"], stdout: "T1 resolved=true\n" }])
    for (const args of [
      ["resolve", "--repo", "o/r", "T1"],
      ["resolve", "T1", "--repo=o/r"],
    ]) {
      const done = s.exec(COMMAND, args)
      assert.deepEqual([done.code, done.stdout], [0, "T1 resolved=true\n"])
    }
    assert.deepEqual(
      s.gh.calls().map((c) => [c.argv[0], c.ghHost]),
      [
        ["api", "github.com"],
        ["api", "github.com"],
      ],
    )
  })

  test("다른 저장소면 로그인 호스트로 정한다", (t) => {
    const s = setup(t)
    s.gh.setRules([{ match: ["auth", "status"], stdout: "ghe.example.com\n" }, ...replyRules({ T1: { url: "https://ghe.example.com/x/y/pull/7" } })])
    const done = s.exec(COMMAND, ["reply-batch", "--repo", "x/y", s.write("m.json", JSON.stringify({ T1: "a" }))])
    assert.equal(done.code, 0, done.stderr)
    assert.deepEqual(
      [
        ...new Set(
          s.gh
            .calls()
            .filter((c) => c.argv[1] === "graphql")
            .map((c) => c.ghHost),
        ),
      ],
      ["ghe.example.com"],
    )
  })

  test("호스트와 저장소의 대소문자만 다르면 같은 PR 로 보고 단다", (t) => {
    for (const [repo, host, url] of [
      ["O/R", "GitHub.com", "https://github.com/o/r/pull/7"],
      ["o/r", "github.com", "https://github.com/O/R/pull/7"],
    ]) {
      const s = setup(t)
      s.gh.setRules(replyRules({ T1: { url } }))
      const done = rt(s, ["reply-batch", "--repo", repo, s.write("m.json", JSON.stringify({ T1: "a" }))], undefined, { GH_HOST: host })
      assert.equal(done.code, 0, done.stderr)
      assert.deepEqual(mutations(s), ["add", "reply:T1", "submit"])
    }
  })

  test("응답의 PR 이 다른 호스트나 저장소에 있으면 읽기만 하고 멈춘다", (t) => {
    const s = setup(t)
    const map = s.write("m.json", JSON.stringify({ T1: "첫 답글", T2: "둘째 답글" }))
    for (const url of ["https://github.com/o/r/pull/7", "https://ghe.example.com/x/y/pull/7"]) {
      s.gh.setRules(replyRules({ T1: { url: "https://ghe.example.com/o/r/pull/7" }, T2: { url } }))
      const before = s.gh.calls().length
      const done = s.exec(COMMAND, ["reply-batch", "--repo", "o/r", "--pr", "7", "--resolve", "--fix-commit", FIX, map], { GH_HOST: "ghe.example.com" })
      assert.equal(done.code, 2, done.stderr)
      const calls = s.gh.calls().slice(before)
      assert.equal(calls.length, 2)
      assert.ok(calls.every(({ argv }) => variable(argv, "query")?.includes("comments(last:100,")))
      assert.ok(calls.every(({ argv }) => argv[argv.indexOf("--hostname") + 1] === "ghe.example.com"))
    }
  })

  test("list 는 받은 owner repo 로 호스트를 정한다", (t) => {
    const s = setup(t, { origin: "git@wrong.example:a/b.git" })
    s.gh.setRules([{ match: ["auth", "status"], stdout: "ghe.example.com\n" }, listRule([false])])
    const done = s.exec(COMMAND, ["list", "o", "r", "1"])
    assert.equal(done.code, 0)
    assert.equal(s.gh.calls().at(-1)!.ghHost, "ghe.example.com")
  })

  test("--repo 에 / 가 없으면 2", (t) => {
    const s = setup(t)
    for (const args of [
      ["show", "T1", "--repo", "bad"],
      ["show", "T1", "--repo=bad"],
    ]) {
      const done = rt(s, args)
      assert.deepEqual([done.code, done.stdout], [2, ""])
      assert.match(done.stderr, /--repo 는 <owner>\/<repo> 꼴이어야 한다: bad/)
    }
  })

  test("--repo 의 소유자나 이름이 비면 저장소 확인을 건너뛰지 않고 2", (t) => {
    const s = setup(t)
    s.gh.setRules([...replyRules({ T1: { url: "https://github.com/x/y/pull/7" } })])
    const map = s.write("m.json", JSON.stringify({ T1: "본문" }))
    for (const repo of ["/", "o/", "/r"]) {
      for (const args of [
        ["reply-batch", "--repo", repo, map],
        ["resolve", `--repo=${repo}`, "T1"],
      ]) {
        const done = rt(s, args)
        assert.deepEqual([done.code, done.stdout, s.gh.calls().length], [2, "", 0], args.join(" "))
        assert.match(done.stderr, /--repo 는 <owner>\/<repo> 꼴이어야 한다/)
      }
    }
  })

  test("호스트를 구하지 못하면 2", (t) => {
    const s = setup(t, { origin: null })
    const done = s.exec(COMMAND, ["show", "T1"])
    assert.deepEqual([done.code, done.stdout], [2, ""])
    assert.match(done.stderr, /origin 리모트에서 호스트를 읽지 못했다/)
  })
})

describe("사용법", () => {
  test("인자가 없거나 모르는 명령이면 2 와 사용법", (t) => {
    const s = setup(t)
    for (const args of [[], ["frob"]]) {
      const done = rt(s, args)
      assert.deepEqual([done.code, done.stdout], [2, ""])
      assert.equal(done.stderr.split("\n")[0], USAGE_HEADER)
      assert.match(done.stderr, /list/)
      assert.match(done.stderr, /예시: node review_threads\.ts reply-batch /)
      assert.match(done.stderr, /예시: node review_threads\.ts reply /)
      assert.match(done.stderr, /예시: node review_threads\.ts resolve /)
      assert.match(done.stderr, /예시: node review_threads\.ts show /)
    }
  })

  test("모르는 옵션은 2 와 그 명령의 예시", (t) => {
    const s = setup(t)
    const cases: [string[], RegExp][] = [
      [["reply-batch", "--nope", "map.json"], /예시: node review_threads\.ts reply-batch /],
      [["reply", "--nope", "T1", "body.md"], /예시: node review_threads\.ts reply /],
      [["show", "--nope", "T1"], /예시: node review_threads\.ts show /],
      [["resolve", "--nope", "T1"], /예시: node review_threads\.ts resolve /],
    ]
    for (const [args, example] of cases) {
      const done = rt(s, args)
      assert.equal(done.code, 2, args.join(" "))
      assert.equal(done.stdout, "")
      assert.equal(done.stderr.split("\n")[0], USAGE_HEADER)
      assert.match(done.stderr, /모르는 옵션: --nope/)
      assert.match(done.stderr, example)
    }
    const batch = rt(s, ["reply-batch", "--nope", "map.json"])
    assert.match(batch.stderr, /map\.json/)
    assert.match(batch.stderr, /map\.tsv/)
    assert.equal(s.gh.calls().length, 0)
  })

  test("빠진 인자는 2 와 그 명령의 예시", (t) => {
    const s = setup(t)
    const cases: [string[], RegExp][] = [
      [["reply-batch"], /예시: node review_threads\.ts reply-batch /],
      [["reply", "T1"], /예시: node review_threads\.ts reply /],
      [["show"], /예시: node review_threads\.ts show /],
      [["resolve"], /예시: node review_threads\.ts resolve /],
    ]
    for (const [args, example] of cases) {
      const done = rt(s, args)
      assert.equal(done.code, 2, args.join(" "))
      assert.equal(done.stdout, "")
      assert.equal(done.stderr.split("\n")[0], USAGE_HEADER)
      assert.match(done.stderr, example)
    }
    const batch = rt(s, ["reply-batch"])
    assert.match(batch.stderr, /map\.json/)
    assert.match(batch.stderr, /map\.tsv/)
    assert.equal(s.gh.calls().length, 0)
  })
})

// 리뷰 라운드 응답. reviews 는 [작성자, 커밋] 순서이고 threads 는 [리뷰 번호, 첫 줄, resolve 여부] 다
function roundsResponse(reviews: [string, string][], threads: [number, string, boolean][], prAuthor = "me", total?: number, reviewTotal?: number): string {
  return JSON.stringify({
    data: {
      repository: {
        pullRequest: {
          author: { login: prAuthor },
          reviews: {
            totalCount: reviewTotal ?? reviews.length,
            nodes: reviews.map(([author, commit], i) => ({
              id: `R${i}`,
              author: { login: author },
              commit: { oid: commit },
              submittedAt: `2026-12-10T00:${String(i).padStart(2, "0")}:00Z`,
            })),
          },
          reviewThreads: {
            totalCount: total ?? threads.length,
            nodes: threads.map(([review, body, resolved], i) => ({
              id: `T${i}`,
              isResolved: resolved,
              comments: { nodes: [{ body, pullRequestReview: { id: `R${review}` } }] },
            })),
          },
        },
      },
    },
  })
}

const P1 = "**<sub><sub>![P1 Badge](https://img.shields.io/badge/P1-orange?style=flat)</sub></sub>  우회 꼴이 남았다**"
const P3 = "**<sub><sub>![P3 Badge](https://img.shields.io/badge/P3-yellow?style=flat)</sub></sub>  이름 제안**"

// 봇이 커밋 c0 에서 첫 리뷰를 하고 c1..cN 에서 재리뷰를 N 번 한 PR
function botRounds(rereviews: number): [string, string][] {
  return Array.from({ length: rereviews + 1 }, (_, i) => ["codex-bot", `c${i}`] as [string, string])
}

function rounds(s: S, response: string, extra: string[] = []) {
  s.gh.setRules([{ match: ["graphql", "owner=o"], stdout: response }])
  const done = rt(s, ["rounds", "o", "r", "1", ...extra])
  return { ...done, json: done.code === 0 ? JSON.parse(done.stdout) : undefined }
}

describe("rounds", () => {
  test("기본 상한(첫 리뷰 포함 5회)에서 재리뷰가 4번이면 마지막 라운드에 새 P1 이 있어도 묻지 않는다(ask false)", (t) => {
    const s = setup(t)
    const done = rounds(s, roundsResponse(botRounds(4), [[4, P1, false]]))
    assert.equal(done.code, 0)
    assert.deepEqual(done.json, { ask: false, limit: 4, new_p12: 1, reviewer: "codex-bot", rereviews: 4, rounds: 5 })
  })

  test("재리뷰가 5번이고 마지막 라운드에 미해결 P1 이 있으면 코디네이터에게 묻는다(ask true)", (t) => {
    const s = setup(t)
    const done = rounds(s, roundsResponse(botRounds(5), [[5, P1, false]]))
    assert.deepEqual([done.json.rereviews, done.json.new_p12, done.json.ask], [5, 1, true])
  })

  test("마지막 라운드에 미해결 P0 만 있어도 P1 과 똑같이 코디네이터에게 묻는다(ask true)", (t) => {
    const s = setup(t)
    const done = rounds(s, roundsResponse(botRounds(5), [[5, "🔴 **P0 긴급**", false]]))
    assert.deepEqual([done.json.new_p12, done.json.ask], [1, true])
  })

  test("재리뷰가 상한을 넘어도 마지막 라운드의 지적이 P3 뿐이거나 앞 라운드 P1 만 남았으면 묻지 않는다", (t) => {
    const s = setup(t)
    const done = rounds(
      s,
      roundsResponse(botRounds(5), [
        [2, P1, false],
        [5, P3, false],
        [5, P1, true],
      ]),
    )
    assert.deepEqual([done.json.rereviews, done.json.new_p12, done.json.ask], [5, 0, false])
  })

  test("같은 커밋에 남긴 리뷰 여러 개는 한 라운드로 세고, PR 작성자의 리뷰는 세지 않는다", (t) => {
    const s = setup(t)
    const reviews: [string, string][] = [
      ["codex-bot", "c0"],
      ["codex-bot", "c0"],
      ["codex-bot", "c1"],
      ["me", "c1"],
    ]
    const done = rounds(s, roundsResponse(reviews, [[2, P1, false]]))
    assert.deepEqual([done.json.reviewer, done.json.rounds, done.json.rereviews], ["codex-bot", 2, 1])
  })

  test("--reviewer 와 --limit 로 리뷰어와 묻지 않는 횟수를 바꾼다", (t) => {
    const s = setup(t)
    const reviews: [string, string][] = [...botRounds(2), ["human", "c2"]]
    const done = rounds(s, roundsResponse(reviews, [[2, "🔴 **P1 치명**", false]]), ["--reviewer", "codex-bot", "--limit", "3"])
    assert.deepEqual([done.json.reviewer, done.json.rereviews, done.json.limit, done.json.ask], ["codex-bot", 2, 3, false])
  })

  test("--reviewer 에 REST 표기(이름 뒤 [bot])나 대소문자가 다른 이름을 줘도 같은 리뷰어로 센다", (t) => {
    const s = setup(t)
    for (const name of ["codex-bot[bot]", "Codex-Bot"]) {
      const done = rounds(s, roundsResponse(botRounds(5), [[5, P1, false]]), ["--reviewer", name])
      assert.deepEqual([done.json.rounds, done.json.rereviews, done.json.ask], [6, 5, true], name)
    }
  })

  test("스레드가 100건을 넘어 잘리면 0 으로 내지 않고 1 로 실패한다", (t) => {
    const s = setup(t)
    const done = rounds(s, roundsResponse(botRounds(4), [], "me", 101))
    assert.equal(done.code, 1)
    assert.equal(done.stdout, "")
    assert.match(done.stderr, /101건/)
  })

  test("리뷰가 100건을 넘어 앞 라운드가 잘리면 재리뷰 횟수를 줄여 내지 않고 1 로 실패한다", (t) => {
    const s = setup(t)
    const done = rounds(s, roundsResponse(botRounds(4), [[4, P1, false]], "me", undefined, 101))
    assert.equal(done.code, 1)
    assert.equal(done.stdout, "")
    assert.match(done.stderr, /리뷰 101건/)
  })

  test("--limit 가 정수가 아니거나 rounds 밖에서 쓰이면 gh 를 부르지 않고 2 로 멈춘다", (t) => {
    const s = setup(t)
    assert.equal(rt(s, ["rounds", "o", "r", "1", "--limit", "x"]).code, 2)
    assert.equal(rt(s, ["list", "o", "r", "1", "--limit", "3"]).code, 2)
    assert.equal(s.gh.calls().length, 0)
  })
})
