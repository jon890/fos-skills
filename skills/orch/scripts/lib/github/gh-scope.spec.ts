// 쓰기가 비우는 캐시 범위의 분류와, 그 분류로 budgetGh 가 남기고 비우는 캐시를 본다. 실제 GitHub 는 부르지 않는다
import assert from "node:assert/strict"
import fs, { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { syncBuiltinESMExports } from "node:module"
import { join } from "node:path"
import type { TestContext } from "node:test"
import { tempDir } from "../../../../../modules/testkit/temp.ts"
import { test } from "../../../tests/helpers/repo-path-test.ts"
import { limitStateWait, readState } from "../state-layout.ts"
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
  // 실제로 실행하면 새 번호를, 캐시로 답하면 앞 번호를 돌려준다. during 은 gh 가 도는 도중에 부른다
  const call = (args: string[], options: BudgetOptions = {}, during?: () => void, code = 0) =>
    budgetGh(
      args,
      repo,
      "same",
      () => {
        during?.()
        return { code, stdout: String(++calls), stderr: "", timedOut: false }
      },
      options,
    ).stdout
  const cache = join(repo, ".orch/state/gh/cache")
  return { cache, call, count: () => calls, entries: () => readdirSync(cache).filter((name) => name.endsWith(".json")) }
}

const view = (n: number, fields: string) => ["pr", "view", String(n), "--json", fields]
const LIST = ["pr", "list", "--json", "number,title"]
const REPO = ["repo", "view", "--json", "url"]
const COMMENT = ghArgv.comment(REF, 7, "확인", CWD).args
const MERGE = ghArgv.merge(7, { method: "merge", matchHead: "abc" }).args
const UPDATE = ghArgv.updateBranch(REF, 7).args
const RERUN = ["api", "-X", "POST", "repos/o/r/actions/runs/5/rerun-failed-jobs"]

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
  ["-B 로 준 base 변경", ["pr", "edit", "7", "-B", "main"]],
] as const) {
  test(`PR 7 의 ${what} 뒤에는 다른 PR 의 상태, 충돌, 변경 파일을 다시 읽고 제목만 읽은 캐시는 남긴다`, (t) => {
    const { call } = setup(t)
    const fresh = [
      "state",
      "mergeStateStatus",
      "mergeable",
      "files",
      "commits",
      "baseRefName",
      "headRefOid",
      "statusCheckRollup",
      "closedAt",
      "mergedAt",
      "updatedAt",
      "reviewDecision",
      "title,state",
    ].map((fields) => view(8, fields))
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
    ["api", "graphql", "-f", "query=query { a }", "-f", "query=mutation { x }"],
    ["api", "-X", "PATCH", "repos/o/r/issues/comments/99", "-f", "body=x"],
    RERUN,
    ["api", "-X", "PUT", "repos/o/r/pulls/7/merge"],
    ["api", "-X", "PATCH", "repos/o/r/pulls/7", "-f", "base=main"],
    ["api", "-X", "PATCH", "repos/o/r/issues/7", "-f", "state=closed"],
    ["api", "-X", "PATCH", "repos/o/r/issues/7", "--input", "body.json"],
    // 제목과 함께 다른 필드나 파일을 주면 제목만 고치는 쓰기가 아니다
    ...[
      ["-f", "state=closed"],
      ["-F", "state=closed"],
      ["--field", "state=closed"],
      ["--raw-field", "state=closed"],
      ["-fstate=closed"],
      ["-Fstate=closed"],
      ["--field=state=closed"],
      ["--raw-field=state=closed"],
      ["--input", "body.json"],
      ["--input=body.json"],
    ].map((more) => ["api", "-X", "PATCH", "repos/o/r/issues/7", "-f", "title=x", ...more]),
    ["pr", "merge", "--squash"],
    ["pr", "close", "7"],
    ["issue", "create", "--title", "x"],
    ["issue", "create", "--title", "repos/o/r/issues/7/comments"],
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

// 읽기와 쓰기가 겹치는 순서를 가짜 gh 안에서 만든다. 쓰기는 앞과 뒤에 한 번씩 비우고, 한쪽만 빠져도 아래 테스트가 떨어진다.
// 앞을 비우지 않으면 "쓰기 전에 시작한 읽기", 뒤를 비우지 않으면 "쓰는 도중에 시작해 끝난 읽기" 가 옛 값을 낸다
for (const [what, write] of [
  ["PR 7 만 바꾸는 쓰기", COMMENT],
  ["무엇을 바꾸는지 모르는 쓰기", RERUN],
] as const) {
  const reads = [view(7, "state"), view(7, "title"), LIST]

  test(`읽는 도중에 ${what}가 시작해 끝나면 그 읽기의 응답을 다시 쓰지 않는다`, (t) => {
    const { call } = setup(t)
    for (const read of reads) {
      const raced = call(read, {}, () => call([...write], { passthrough: true }))
      assert.notEqual(call(read), raced, read.join(" "))
    }
  })

  test(`${what}의 도중에 시작해 끝난 읽기의 응답은 쓰기가 끝난 뒤 다시 쓰지 않는다`, (t) => {
    const { call } = setup(t)
    for (const read of reads) {
      let during = ""
      call([...write], { passthrough: true }, () => {
        during = call(read)
        assert.equal(call(read), during, "쓰는 도중의 응답이 캐시에 남지 않아 뒤의 확인이 뜻을 잃는다")
      })
      assert.notEqual(call(read), during, read.join(" "))
    }
  })

  test(`${what}의 앞에 시작한 읽기가 쓰는 도중에 응답을 남겨도 그 응답을 쓰지 않는다`, (t) => {
    const { cache, call, entries } = setup(t)
    const old = call(view(7, "state"))
    const [file] = entries()
    const late = readFileSync(join(cache, file), "utf8")
    let during = ""
    call([...write], { passthrough: true }, () => {
      // 앞에서 시작한 읽기가 이제야 파일을 쓴 순서를 만든다
      writeFileSync(join(cache, file), late)
      during = call(view(7, "state"))
    })
    assert.notEqual(during, old, "쓰기가 이미 반영됐을 수 있는데 쓰기 전의 응답을 썼다")
  })

  test(`${what}가 실패하거나 예외로 끝나도 그 앞과 도중에 읽은 응답을 다시 쓰지 않는다`, (t) => {
    const { call } = setup(t)
    const failures: Array<(during: () => void) => void> = [
      (during) => void call([...write], { passthrough: true }, during, 1),
      (during) =>
        assert.throws(
          () =>
            call([...write], { passthrough: true }, () => {
              during()
              throw new Error("gh 를 띄우지 못했다")
            }),
          /gh 를 띄우지 못했다/,
        ),
    ]
    for (const fail of failures) {
      const before = call(view(7, "state"))
      let during = ""
      fail(() => {
        during = call(view(7, "state"))
      })
      const after = call(view(7, "state"))
      assert.notEqual(during, before)
      assert.notEqual(after, during)
      assert.notEqual(after, before)
    }
  })
}

test("읽는 도중에 좁은 쓰기가 끝나면 응답을 파일로도 남기지 않아 범위 표시를 모르는 옛 버전도 읽지 못한다", (t) => {
  const { call, entries } = setup(t)
  call(view(7, "state"), {}, () => call(COMMENT, { passthrough: true }))
  assert.deepEqual(entries(), [])
})

test("좁은 쓰기는 범위 표시가 있는 캐시 파일도 쓴 PR 의 것이면 지우고 다른 PR 의 것은 남긴다", (t) => {
  const { call, entries } = setup(t)
  call(view(8, "state"))
  const kept = entries()
  call(view(7, "state"))
  assert.equal(entries().length, 2)
  call(COMMENT, { passthrough: true })
  assert.deepEqual(entries(), kept)
})

test("범위 표시를 하나라도 바꾸지 못하면 저장소 캐시를 모두 다시 읽는다", (t) => {
  const { cache, call } = setup(t)
  // 표시 자리에 폴더가 있어 any 표시만 바꾸지 못한다
  mkdirSync(join(cache, "scope-any"), { recursive: true })
  const list = call(LIST)
  assert.equal(call(LIST), list)
  call(COMMENT, { passthrough: true })
  assert.notEqual(call(LIST), list, "표시를 바꾸지 못한 범위의 옛 목록을 썼다")
})

// 상태 파일을 쓰지 못하는 때는 그 파일이나 임시 파일의 자리에 폴더를 두어 만든다. 디스크가 가득 찬 때처럼 쓰기만 실패하고 지우기는 된다
const BLOCKED = ["generation", "cache/scope-pr-7", "cache/scope-any", "cache/scope-branches"]
const block = (cache: string, names = BLOCKED) => names.forEach((name) => mkdirSync(join(cache, "..", name), { recursive: true }))

// match 가 고른 경로에서만 fs 의 쓰기나 지우기가 실패하게 한다. 돌려준 함수를 부르면 되돌린다
function refuse(t: TestContext, name: "writeFileSync" | "rmSync" | "openSync", match: (path: string) => boolean, code = "ENOSPC"): () => void {
  const real = fs[name] as (...args: unknown[]) => unknown
  const mocked = t.mock.method(fs, name, (...args: unknown[]) => {
    if (match(String(args[0]))) throw Object.assign(new Error("쓰거나 지울 수 없다"), { code })
    return real(...args)
  })
  syncBuiltinESMExports()
  const restore = () => {
    mocked.mock.restore()
    syncBuiltinESMExports()
  }
  t.after(restore)
  return restore
}

// 상태 구간을 열지 못하게 한다. 자기를 가리키는 링크라 그 안에 표시 파일을 만들 수 없다
function shut(cache: string): () => void {
  const gate = join(cache, "../../../store-gate")
  renameSync(gate, `${gate}-kept`)
  symlinkSync(gate, gate)
  return () => {
    rmSync(gate)
    renameSync(`${gate}-kept`, gate)
  }
}

// 다른 프로세스가 상태를 옮기는 중인 것처럼 만든다. 돌려준 함수를 부르면 끝난다
function moving(t: TestContext, cache: string): () => void {
  const gate = join(cache, "../../../store-gate")
  mkdirSync(join(gate, "mover.lock"))
  writeFileSync(join(gate, "mover.lock/owner"), `${process.pid} mover`)
  writeFileSync(join(gate, "move.json"), "{}")
  limitStateWait(20)
  t.after(() => limitStateWait(30_000))
  return () => {
    rmSync(join(gate, "move.json"))
    rmSync(join(gate, "mover.lock"), { recursive: true })
  }
}

test("세대를 바꾸지 못해도 무엇을 바꾸는지 모르는 쓰기의 도중에 읽은 응답을 쓰기 뒤에 쓰지 않는다", (t) => {
  const { cache, call } = setup(t)
  block(cache, ["generation"])
  let during = ""
  call(RERUN, { passthrough: true }, () => {
    during = call(view(7, "state"))
    assert.equal(call(view(7, "state")), during, "쓰는 도중의 응답이 캐시에 남지 않아 뒤의 확인이 뜻을 잃는다")
  })
  const after = call(view(7, "state"))
  assert.notEqual(after, during)
  assert.equal(call(view(7, "state")), after, "쓰기 뒤에 읽은 응답까지 캐시하지 않는다")
})

test("세대와 범위 표시를 모두 바꾸지 못해도 PR 7 에 댓글을 단 뒤에는 댓글 전의 응답을 쓰지 않는다", (t) => {
  const { cache, call } = setup(t)
  block(cache)
  const before = call(view(7, "state"))
  assert.equal(call(view(7, "state")), before)
  call(COMMENT, { passthrough: true })
  assert.notEqual(call(view(7, "state")), before)
})

for (const [what, write] of [
  ["PR 7 만 바꾸는 쓰기", COMMENT],
  ["무엇을 바꾸는지 모르는 쓰기", RERUN],
] as const) {
  test(`상태 파일을 바꾸지 못하는 동안 ${what}가 끝나면 그 앞에 시작한 읽기의 응답을 남기지 않는다`, (t) => {
    const { cache, call, entries } = setup(t)
    // 앞서 적은 세대가 그대로 남는 경우다
    call(RERUN, { passthrough: true })
    block(cache, [`generation.${process.pid}.tmp`, ...BLOCKED.slice(1)])
    const raced = call(view(7, "state"), {}, () => call([...write], { passthrough: true }))
    assert.deepEqual(entries(), [])
    assert.notEqual(call(view(7, "state")), raced)
  })
}

test("세대를 바꾸지 못해 응답을 지울 때도 조건부 요청의 기록은 남긴다", (t) => {
  const { cache, call, entries } = setup(t)
  block(cache)
  const etag = "etag-abc.json"
  writeFileSync(join(cache, etag), "{}")
  call(view(8, "state"))
  call(COMMENT, { passthrough: true })
  assert.deepEqual(entries(), [etag])
})

test("세대를 바꾸지도 응답을 지우지도 못하면 명령 결과는 그대로 내고, 지울 수 있을 때까지 저장한 응답을 쓰지 않는다", (t) => {
  const { cache, call } = setup(t)
  block(cache)
  const before = call(view(7, "state"))
  const restore = refuse(t, "rmSync", (path) => path.startsWith(cache))
  assert.equal(call(COMMENT, { passthrough: true }), "2")
  assert.equal(call(view(7, "state")), "3", `쓰기 전의 응답(${before})을 썼다`)
  assert.equal(call(view(7, "state")), "4")
  restore()
  const fresh = call(view(7, "state"))
  assert.equal(call(view(7, "state")), fresh, "지운 뒤에는 다시 캐시를 쓴다")
})

test("응답을 지우면서 디스크에 자리가 나면 세대도 바꾼다", (t) => {
  const { cache, call } = setup(t)
  call(view(7, "state"))
  let refused = 0
  refuse(t, "writeFileSync", (path) => path.includes("generation") && refused++ === 0)
  call(RERUN, { passthrough: true }, () => assert.equal(existsSync(join(cache, "../generation")), true))
  assert.ok(refused > 1)
})

test("상태 폴더를 열지 못한 동안 쓰기가 나갔으면 다시 열린 뒤 쓰기 전의 응답을 쓰지 않는다", (t) => {
  const { cache, call } = setup(t)
  const before = call(view(7, "state"))
  const reopen = shut(cache)
  assert.equal(call(COMMENT, { passthrough: true }), "2")
  reopen()
  const after = call(view(7, "state"))
  assert.notEqual(after, before)
  assert.equal(call(view(7, "state")), after)
})

test("PR 7 의 쓰기 뒤 무효로 하지 못한 응답은 이어진 PR 8 의 쓰기가 성공해도 쓰지 않는다", (t) => {
  const { cache, call } = setup(t)
  const before = call(view(7, "state"))
  const reopen = shut(cache)
  call(COMMENT, { passthrough: true })
  // PR 8 의 쓰기가 도는 사이 상태 폴더가 다시 열린다
  call(ghArgv.comment(REF, 8, "확인", CWD).args, { passthrough: true }, reopen)
  assert.notEqual(call(view(7, "state")), before)
})

test("미뤄 둔 PR 8 의 무효화가 끝나도 그 뒤에 실패한 PR 7 의 무효화는 남아 옛 응답을 쓰지 않는다", (t) => {
  const { cache, call } = setup(t)
  const before = call(view(7, "state"))
  let finish = () => {}
  call(ghArgv.comment(REF, 8, "확인", CWD).args, { passthrough: true }, () => void (finish = moving(t, cache)))
  finish()
  const reopen = shut(cache)
  call(COMMENT, { passthrough: true })
  reopen()
  assert.notEqual(call(view(7, "state")), before)
})

test("상태 폴더에 쓸 권한이 없으면 상태를 옮기는 중에도 기다리지 않고 조회와 쓰기를 실행한다", (t) => {
  const { cache, call } = setup(t)
  call(view(7, "state"))
  moving(t, cache)
  refuse(t, "openSync", (path) => path.includes("store-gate"), "EACCES")
  const waits = t.mock.method(Atomics, "wait", () => "timed-out")
  assert.equal(call(view(7, "state")), "2")
  assert.equal(call(COMMENT, { passthrough: true }), "3")
  assert.equal(waits.mock.callCount(), 0)
})

test("상태를 옮기는 동안 쓰기가 나갔으면 옮기기가 끝난 뒤 쓰기 전의 응답을 쓰지 않는다", (t) => {
  const { cache, call } = setup(t)
  const before = call(view(7, "state"))
  const finish = moving(t, cache)
  assert.equal(call(COMMENT, { passthrough: true }), "2")
  finish()
  const after = call(view(7, "state"))
  assert.notEqual(after, before)
  assert.equal(call(view(7, "state")), after)
})

test("상태를 옮기는 동안 나간 쓰기는 그 프로세스가 다음에 상태를 열 때 옛 응답을 지워 다른 프로세스도 쓰지 못한다", (t) => {
  const { cache, call, entries } = setup(t)
  call(view(7, "state"))
  const finish = moving(t, cache)
  call(COMMENT, { passthrough: true })
  finish()
  assert.equal(entries().length, 1)
  readState({ root: join(cache, "../../..") }, () => {})
  assert.deepEqual(entries(), [])
})

for (const [what, broken] of [
  ["캐시 파일을 쓰지 못해", (t, cache, file) => refuse(t, "writeFileSync", (path) => path.startsWith(join(cache, file)))],
  ["디스크가 가득 차 잠금도 잡지 못해", (t) => refuse(t, "writeFileSync", () => true)],
  ["상태 폴더를 열지 못해", (_, cache) => shut(cache)],
  ["읽는 사이 상태를 옮기기 시작해", (t, cache) => moving(t, cache)],
] as const satisfies ReadonlyArray<[string, (t: TestContext, cache: string, file: string) => () => void]>) {
  test(`새로 읽은 응답을 ${what} 저장하지 못하면 그보다 옛 응답을 다시 쓰지 않는다`, (t) => {
    const { cache, call, entries } = setup(t)
    const old = call(view(7, "state"))
    const [file] = entries()
    let restore = () => {}
    const start = () => void (restore = broken(t, cache, file))
    const during = what.startsWith("읽는 사이")
    if (!during) start()
    const fresh = call(view(7, "state"), { refresh: true }, during ? start : undefined)
    restore()
    assert.notEqual(fresh, old)
    assert.notEqual(call(view(7, "state")), old)
  })
}

test("method 없이 본문만 준 REST 호출도 쓰기로 보고 쓴 PR 의 캐시를 비운다", (t) => {
  const { call } = setup(t)
  for (const write of [ghArgv.issueComment("o/r", 7, "확인", {}).args, ["api", "repos/o/r/issues/7/labels", "--input", "labels.json"]]) {
    const before = call(view(7, "state"))
    call(write, { passthrough: true })
    assert.notEqual(call(view(7, "state")), before, write.join(" "))
  }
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
  assert.deepEqual(readScopes(["pr", "list", "--search", "repos/o/r/pulls/7/comments"]), ["any"], "검색어는 조회할 경로가 아니다")
  assert.deepEqual(writeScopes(ghArgv.setDraft(REF, 7, true, CWD).args), ["pr-7", "any"])
  assert.deepEqual(writeScopes(ghArgv.editPr(REF, 7, { title: "t", body: "b" }, CWD).args), ["pr-7", "any"])
  assert.deepEqual(writeScopes(ghArgv.issueEditBody("o/r", 7, "b", {}).args), ["pr-7", "any"])
  assert.deepEqual(writeScopes(ghArgv.issueClose("https://github.com/o/r/issues/7", "completed", {}).args), ["pr-7", "any"])
})
