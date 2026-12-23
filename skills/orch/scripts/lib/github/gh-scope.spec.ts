// 쓰기가 비우는 캐시 범위의 분류와, 그 분류로 budgetGh 가 남기고 비우는 캐시를 본다. 실제 GitHub 는 부르지 않는다
import assert from "node:assert/strict"
import { existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import type { TestContext } from "node:test"
import { tempDir } from "../../../../../modules/testkit/temp.ts"
import { test } from "../../../tests/helpers/repo-path-test.ts"
import { budgetGh } from "./gh-budget.ts"
import type { BudgetOptions } from "./gh-budget.ts"
import { readScopes, writeScopes } from "./gh-scope.ts"
import { ghArgv } from "./gh-port.ts"

const REF = { host: "github.com", slug: "o/r" }
const CWD = { cwd: "/repo" }

function setup(t: TestContext) {
  const repo = tempDir("gh-scope-", t)
  const set = { ORCH_DIR: join(repo, ".orch"), ORCH_MACHINE_DIR: join(repo, "machine"), ORCH_GH_CACHE: "1", ORCH_GH_CACHE_TTL_SECONDS: undefined }
  const saved = Object.fromEntries(Object.keys(set).map((key) => [key, process.env[key]]))
  const apply = (values: Record<string, string | undefined>) => {
    for (const [key, value] of Object.entries(values)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }
  apply(set)
  t.after(() => apply(saved))
  let calls = 0
  // 실제로 실행하면 새 번호를, 캐시로 답하면 앞 번호를 돌려준다
  const call = (args: string[], options: BudgetOptions = {}, during?: () => void) =>
    budgetGh(
      args,
      repo,
      "same",
      () => {
        during?.()
        return { code: 0, stdout: String(++calls), stderr: "", timedOut: false }
      },
      options,
    ).stdout
  return { cache: join(repo, ".orch/state/gh/cache"), call, count: () => calls }
}

const view = (n: number, fields: string) => ["pr", "view", String(n), "--json", fields]
const LIST = ["pr", "list", "--json", "number,title"]
const REPO = ["repo", "view", "--json", "url"]
const COMMENT = ghArgv.comment(REF, 7, "확인", CWD).args
const MERGE = ghArgv.merge(7, { method: "merge", matchHead: "abc" }).args
const UPDATE = ghArgv.updateBranch(REF, 7).args

test("PR 7 에 댓글을 달면 PR 7 과 목록의 캐시만 비우고 PR 8 의 캐시는 남긴다", (t) => {
  const { call } = setup(t)
  const reads = [view(7, "state"), LIST, view(8, "state,mergeStateStatus"), REPO]
  const before = reads.map((args) => call(args))
  call(COMMENT, { passthrough: true })
  const after = reads.map((args) => call(args))
  assert.notEqual(after[0], before[0], "쓴 PR 의 캐시가 남았다")
  assert.notEqual(after[1], before[1], "쓴 PR 이 든 목록의 캐시가 남았다")
  assert.equal(after[2], before[2], "다른 PR 의 캐시까지 비웠다")
  assert.equal(after[3], before[3], "저장소 주소의 캐시까지 비웠다")
})

for (const [what, write] of [
  ["머지", MERGE],
  ["update-branch", UPDATE],
  ["base 변경", ghArgv.editBase(7, "main").args],
] as const) {
  test(`PR 7 의 ${what} 뒤에는 다른 PR 의 상태, 충돌, 변경 파일을 다시 읽고 제목만 읽은 캐시는 남긴다`, (t) => {
    const { call } = setup(t)
    const fresh = ["state", "mergeStateStatus", "mergeable", "files", "commits", "baseRefName", "headRefOid", "statusCheckRollup", "title,state"].map((fields) => view(8, fields))
    const steady = view(8, "title,headRefName")
    const before = fresh.map((args) => call(args))
    const kept = call(steady)
    call([...write], { passthrough: true })
    fresh.forEach((args, i) => assert.notEqual(call(args), before[i], `${args.at(-1)} 의 옛 값을 썼다`))
    assert.equal(call(steady), kept)
  })
}

test("무엇을 바꾸는지 모르는 쓰기는 저장소 캐시를 모두 비운다", (t) => {
  const unknown = [
    ["api", "graphql", "-f", "query=mutation { x }"],
    ["api", "-X", "PATCH", "repos/o/r/issues/comments/99", "-f", "body=x"],
    ["api", "-X", "POST", "repos/o/r/actions/runs/5/rerun-failed-jobs"],
    ["api", "-X", "PATCH", "repos/o/r/issues/7", "-f", "state=closed"],
    ["api", "-X", "PATCH", "repos/o/r/issues/7", "--input", "body.json"],
    ["pr", "merge", "--squash"],
    ["pr", "close", "7"],
    ["issue", "create", "--title", "x"],
  ]
  for (const args of unknown) assert.equal(writeScopes(args), null, args.join(" "))
  const { call } = setup(t)
  for (const args of unknown) {
    const before = [view(8, "title"), REPO].map((read) => call(read))
    call(args, { passthrough: true })
    for (const [i, read] of [view(8, "title"), REPO].entries()) assert.notEqual(call(read), before[i], args.join(" "))
  }
})

test("쓰기가 실패하거나 쓰는 동안 읽은 응답이 있어도 쓴 PR 의 옛 값을 다시 쓰지 않는다", (t) => {
  const { call } = setup(t)
  let during = ""
  call(MERGE, { passthrough: true }, () => {
    during = call(view(7, "state"))
  })
  assert.notEqual(call(view(7, "state")), during, "머지가 끝나기 전에 읽은 상태를 머지 뒤에 썼다")
  // 읽기가 끝나기 전에 쓰기가 끼어들면 그 응답은 남기지 않는다
  const raced = call(view(7, "title"), {}, () => call(COMMENT, { passthrough: true }))
  assert.notEqual(call(view(7, "title")), raced)
})

test("머지 판정처럼 캐시를 끈 조회와 새로 읽는 조회는 남은 캐시가 있어도 매번 실행한다", (t) => {
  const { call, count } = setup(t)
  const read = view(8, "headRefOid,statusCheckRollup")
  const shown = call(read)
  call(COMMENT, { passthrough: true })
  assert.equal(call(read), shown, "좁게 비운 뒤 표시용 캐시는 남아 있다")
  const before = count()
  assert.notEqual(call(read, { passthrough: true }), shown)
  assert.notEqual(call(read, { refresh: true }), shown)
  assert.equal(count(), before + 2)
})

test("좁은 쓰기는 쓴 PR 의 캐시 파일을 지워 범위 표시를 모르는 옛 버전도 읽지 못하고, 옛 버전이 남긴 파일도 다시 쓰지 않는다", (t) => {
  const { cache, call } = setup(t)
  const entries = () => readdirSync(cache).filter((name) => name.endsWith(".json"))
  const first = call(view(7, "state"))
  const [file] = entries()
  const old = JSON.parse(readFileSync(join(cache, file), "utf8"))
  delete old.scopes
  writeFileSync(join(cache, file), JSON.stringify(old))
  assert.equal(call(view(7, "state")), first, "좁은 쓰기가 없었으면 옛 버전의 캐시를 그대로 쓴다")
  call(view(8, "state"))
  call(COMMENT, { passthrough: true })
  assert.equal(existsSync(join(cache, file)), false)
  assert.equal(entries().length, 1, "PR 8 의 캐시 파일은 남는다")
  writeFileSync(join(cache, file), JSON.stringify(old))
  assert.notEqual(call(view(7, "state")), first, "쓰기 뒤에 늦게 저장된 옛 버전의 응답을 썼다")
})

test("좁은 쓰기는 다른 PR 의 만료된 캐시 파일도 지워 쌓이지 않게 한다", (t) => {
  const { cache, call } = setup(t)
  const entries = () => readdirSync(cache).filter((name) => name.endsWith(".json"))
  call(view(8, "state"))
  const [file] = entries()
  writeFileSync(join(cache, file), JSON.stringify({ ...JSON.parse(readFileSync(join(cache, file), "utf8")), expires: 1 }))
  call(view(9, "state"))
  call(COMMENT, { passthrough: true })
  assert.equal(entries().length, 1)
  assert.equal(existsSync(join(cache, file)), false)
})

test("옛 버전이 캐시 폴더를 통째로 비우고 세대를 바꾸면 범위 표시가 있어도 다시 읽는다", (t) => {
  const { cache, call } = setup(t)
  call(COMMENT, { passthrough: true })
  const before = call(view(8, "state"))
  const file = readdirSync(cache).find((name) => name.endsWith(".json"))!
  const entry = readFileSync(join(cache, file), "utf8")
  writeFileSync(join(cache, "..", "generation"), "old-version")
  rmSync(cache, { recursive: true })
  call(LIST)
  writeFileSync(join(cache, file), entry)
  assert.notEqual(call(view(8, "state")), before)
})

test("조회와 쓰기의 범위를 인자로 분류한다", () => {
  assert.deepEqual(readScopes(ghArgv.viewJson("https://github.com/o/r/pull/12", "title").args), ["pr-12"])
  assert.deepEqual(readScopes(["pr", "view", "--json", "title"]), ["any"], "브랜치에서 고른 PR 은 번호를 모른다")
  assert.deepEqual(readScopes(["pr", "view", "feat/x", "--json", "title"]), ["any"])
  assert.deepEqual(readScopes(["pr", "view", "7"]), ["pr-7", "branches"])
  assert.deepEqual(readScopes(["repo", "view", "--json", "url,pushedAt"]), ["any"])
  assert.deepEqual(readScopes(ghArgv.files(REF, 7, "lines").args), ["pr-7", "branches"])
  assert.deepEqual(readScopes(ghArgv.issueComments("o/r", 7, {}).args), ["pr-7"])
  assert.deepEqual(readScopes(ghArgv.headRuns(REF, "abc", CWD).args), ["any"])
  assert.deepEqual(writeScopes(ghArgv.setDraft(REF, 7, true, CWD).args), ["pr-7", "any"])
  assert.deepEqual(writeScopes(ghArgv.editPr(REF, 7, { title: "t", body: "b" }, CWD).args), ["pr-7", "any"])
  assert.deepEqual(writeScopes(ghArgv.issueEditBody("o/r", 7, "b", {}).args), ["pr-7", "any"])
  assert.deepEqual(writeScopes(ghArgv.issueClose("https://github.com/o/r/issues/7", "completed", {}).args), ["pr-7", "any"])
})
