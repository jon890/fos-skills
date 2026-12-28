// 비공개 낱말로 실패한 되돌림을 맥이 다시 요청했을 때 원격 인스턴스가 한 번 더 해 보는지 본다.
// 맨 아래 테스트는 브랜치 없는 인계가 저장소의 기본 브랜치에서 설계 표를 읽는지 본다.
// 스펙: docs/features/orch/instance-distribution/spec.md 의 REQ24, DECISION42. 요청 없이 동기화만 할 때는 handoff-pull.spec.ts 가 본다.
import assert from "node:assert/strict"
import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { test, type TestContext } from "node:test"
import { fileURLToPath } from "node:url"
import { readRecords } from "../lib/distribution/handoff-records.ts"
import * as rowsWorld from "../../tests/helpers/distribute-tick-world.ts"
import { B, byEnvironment, handoff, inWorld, items, ok, script, SUMMARY, syncA, syncB, world } from "../../tests/helpers/handoff-world.ts"
import { relayWorld, subjects } from "../../tests/helpers/relay-world.ts"
import { fakeWaits } from "../../tests/helpers/fake-waits.ts"

const FAILED = "[orch 되돌림 실패] "

test("걸린 글을 고친 뒤 맥이 다시 요청하면 되돌린다", async () => {
  const w = await relayWorld()
  byEnvironment(w)
  const id = readRecords(w.a.repo).find((r) => r.role === "send")!.id
  writeFileSync(join(w.wtB, "half.txt"), "secretword 설정\n")
  ok(await handoff(w.a, "--pull", id))
  assert.match((await syncB(w)).stdout, /^HANDOFF-RETURN-FAILED issue-7 /m)
  ok(await syncA(w))
  writeFileSync(join(w.wtB, "half.txt"), "고친 설정\n")
  ok(await handoff(w.a, "--pull", id))
  assert.match((await syncB(w)).stdout, /^HANDOFF-SENT issue-7 ho-\S+ mac-a$/m)
  assert.ok(readRecords(w.b.repo).find((r) => r.id === id)?.pullDoneAt)
})

test("고치지 않고 다시 요청하면 요청마다 한 번만 해 보고 실패를 맥에 다시 알린다", async () => {
  const w = await relayWorld()
  byEnvironment(w)
  const sent = () => readRecords(w.a.repo).find((r) => r.role === "send")!
  writeFileSync(join(w.wtB, "half.txt"), "secretword 설정\n")
  ok(await handoff(w.a, "--pull", sent().id))
  await syncB(w)
  ok(await syncA(w))
  ok(await handoff(w.a, "--pull", sent().id))
  assert.equal(sent().pullSettledAt, undefined)
  assert.match((await syncB(w)).stdout, /^HANDOFF-RETURN-FAILED issue-7 /m)
  assert.equal(subjects(w, FAILED).length, 2)
  // 요청이 없는 동기화는 다시 해 보지 않는다
  assert.doesNotMatch((await syncB(w)).stdout, /HANDOFF-RETURN-FAILED|HANDOFF-WAIT/)
  assert.equal(subjects(w, FAILED).length, 2)
  // 맥은 실패를 답으로 받아 무응답으로 보지 않는다
  assert.match((await syncA(w)).stdout, /^HANDOFF-RETURN-FAILED feat-a /m)
  assert.ok(sent().pullSettledAt)
})

// 받는 쪽의 origin/<기본 브랜치> 가 설계가 들어오기 전 커밋일 때 브랜치 없는 인계를 받고, 받은 항목의 PR 줄 번호를 낸다.
// head 는 받는 쪽의 origin/HEAD 가 가리키는 브랜치다. null 이면 origin/HEAD 가 없다
async function receivedRows(base: string, head: string | null, prepare: (w: rowsWorld.World) => void = () => {}) {
  const w = rowsWorld.world()
  const { a, b } = w
  const folder = "docs/features/retarget-pr"
  const old = rowsWorld.gitA(w, a.repo, "rev-parse", "HEAD")
  mkdirSync(join(a.repo, folder), { recursive: true })
  writeFileSync(join(a.repo, folder, "spec.md"), "# 기능\n\n확인: 2026-12-10\n\n## 요구사항과 인수 조건\n\n| ID | 내용 |\n| --- | --- |\n| REQ1 | 한다 |\n")
  writeFileSync(join(a.repo, folder, "design.md"), "# 설계\n\n## PR 나눔\n\n| 번호 | 이름 | 맡는 요구사항 | 앞 PR |\n| --- | --- | --- | --- |\n| 1 | 앞 | REQ1 | - |\n| 2 | 뒤 | REQ1 | - |\n")
  rowsWorld.gitA(w, a.repo, "add", folder)
  rowsWorld.gitA(w, a.repo, "commit", "-q", "-m", "feature")
  rowsWorld.gitA(w, a.repo, "push", "-q", "origin", `HEAD:refs/heads/${base}`)
  rowsWorld.setItems(
    a,
    rowsWorld.items(a).map((item) => ({ ...item, feature: folder })),
  )
  writeFileSync(
    join(a.repo, "w1.md"),
    [
      "---",
      "version: 1",
      "kind: work",
      "branch: fix/small",
      "common: spec-common.md",
      "worker: {agent: claude, model: claude-opus-5-5, effort: medium, row: impl-explore, reason: 테스트}",
      "board: {id: feat-a, pr_row: 2}",
      `loop: {spec: ${folder}/spec.md, stages: "implementation 2/2"}`,
      "permissions: []",
      "---",
      "기능 구현 본문이다.",
      "",
    ].join("\n"),
  )
  rowsWorld.enqueue(a, "w1", "feat-a", 0, { stage: "implementation 2/2" })
  await rowsWorld.tick(a, 10)
  rowsWorld.gitA(w, b.repo, "fetch", "-q", "origin")
  rowsWorld.gitA(w, b.repo, "update-ref", `refs/remotes/origin/${base}`, old)
  if (head) rowsWorld.gitA(w, b.repo, "symbolic-ref", "refs/remotes/origin/HEAD", `refs/remotes/origin/${head}`)
  // 메모리 git 의 ls-remote 는 --exit-code 를 모른다. 실제 git 처럼 찾은 ref 가 없으면 2 로 답한다
  const run = b.git.run
  b.git.run = function (args, call) {
    if (!args.includes("ls-remote") || !args.includes("--exit-code")) return run.call(this, args, call)
    const listed = run.call(
      this,
      args.filter((arg) => arg !== "--exit-code"),
      call,
    )
    return listed.code === 0 && !listed.stdout ? { ...listed, code: 2 } : listed
  }
  prepare(w)
  await rowsWorld.syncB(w)
  return (rowsWorld.items(b)[0]["pr-rows"] as { number: number }[] | undefined)?.map((row) => row.number)
}

test("기본 브랜치가 develop 이면 브랜치 없는 인계는 지금 develop 의 설계 표로 줄을 만든다", async () => {
  assert.deepEqual(await receivedRows("develop", "develop"), [1, 2])
})

test("기본 브랜치를 알 수 없으면 브랜치 없는 인계는 지금 main 의 설계 표로 줄을 만든다", async () => {
  assert.deepEqual(await receivedRows("main", null), [1, 2])
})

test("origin/HEAD 가 원격에서 지워진 브랜치를 가리키면 브랜치 없는 인계는 지금 main 의 설계 표로 줄을 만든다", async () => {
  // 원격의 기본 브랜치가 master 에서 main 으로 바뀌었다. 앞은 prune 해 origin/master 가 없고, 뒤는 옛 origin/master 가 남아 있다
  assert.deepEqual(await receivedRows("main", "master"), [1, 2])
  const kept = await receivedRows("main", "master", (w) => {
    rowsWorld.gitA(w, w.b.repo, "update-ref", "refs/remotes/origin/master", rowsWorld.gitA(w, w.b.repo, "rev-parse", "refs/remotes/origin/main"))
  })
  assert.deepEqual(kept, [1, 2])
})

test("기본 브랜치 이름에 / 가 있어도 브랜치 없는 인계는 그 브랜치의 설계 표로 줄을 만든다", async () => {
  assert.deepEqual(await receivedRows("release/next", "release/next"), [1, 2])
})

// 받아 둔 origin/develop 에 main 에 없는 설계가 있을 때 develop 받기를 times 번 실패시킨다. offline 이면 원격을 부르는 명령이 모두 실패한다.
// 받은 줄 번호와, develop 이 원격에 있는지 물은 횟수를 낸다
async function receivedWhenFetchFails(t: TestContext, stderr: string, times: number, offline = false) {
  let asked = 0
  let failed = 0
  const rows = await receivedRows("develop", "develop", (w) => {
    rowsWorld.gitA(w, w.b.repo, "update-ref", "refs/remotes/origin/develop", rowsWorld.gitA(w, w.a.repo, "rev-parse", "HEAD"))
    const run = w.b.git.run
    t.mock.method(w.b.git, "run", function (this: typeof w.b.git, args: string[], call?: Parameters<typeof run>[1]) {
      const asks = args.includes("ls-remote")
      if (asks && args.includes("refs/heads/develop")) asked++
      const fetches = args.includes("fetch") && args.at(-1) === "+refs/heads/develop:refs/remotes/origin/develop"
      if (fetches && failed < times) {
        failed++
        return { code: 1, stdout: "", stderr }
      }
      if (offline && (asks || args.includes("fetch"))) return { code: 128, stdout: "", stderr }
      return run.call(this, args, call)
    })
  })
  assert.ok(failed > 0)
  return { rows, asked }
}

test("develop 받기가 연결 오류로 한 번 실패하면 main 이 아니라 받아 둔 develop 의 설계 표를 읽는다", async (t) => {
  assert.deepEqual(await receivedWhenFetchFails(t, "fatal: unable to access the remote\n", 1), { rows: [1, 2], asked: 1 })
})

test("develop 의 ref 잠금 파일이 남아 있으면 받아 둔 develop 의 설계 표를 읽는다", async (t) => {
  const lock = "error: cannot lock ref 'refs/remotes/origin/develop': Unable to create '/repo/.git/refs/remotes/origin/develop.lock': File exists.\n"
  const waits = fakeWaits(t)
  assert.deepEqual(await receivedWhenFetchFails(t, lock, Infinity), { rows: [1, 2], asked: 1 })
  assert.deepEqual(waits, [100, 200, 300])
})

test("네트워크가 완전히 끊겨 원격에 브랜치가 있는지 모르면 받아 둔 develop 의 설계 표를 읽는다", async (t) => {
  assert.deepEqual(await receivedWhenFetchFails(t, "fatal: unable to access the remote\n", Infinity, true), { rows: [1, 2], asked: 1 })
})

test("함께 쓸 수 없는 인자는 사용법 오류로 끝나고 기록, 보드, 메시지를 바꾸지 않는다", async () => {
  const w = world()
  const files = () => [readFileSync(w.a.board, "utf8"), readFileSync(w.box, "utf8"), inWorld(w, () => readRecords(w.a.repo).length)]
  const before = files()
  const item = ["feat-a"]
  const on = ["--on", B.environment]
  const summary = ["--summary", SUMMARY]
  const pull = ["--pull", "ho-20261224000000-abcd"]
  const run = ["--run", "run_a"]
  const combos = [
    [],
    item,
    run,
    [...item, ...summary],
    [...item, ...on, ...summary, "feat-b"],
    [...item, ...on, ...summary, "--sync"],
    [...item, ...on, ...summary, "--prepare"],
    [...item, ...on, ...summary, "--cancel"],
    [...item, ...on, ...summary, "--relay-only"],
    [...on, ...summary],
    [...item, "--prepare"],
    ["--prepare", ...on],
    [...item, "--prepare", ...on, "--sync"],
    ["--return"],
    [...item, "feat-b", "--return"],
    ...[["--sync"], on, summary, ["--prepare"], ["--cancel"], pull, ["--relay-only"]].map((more) => [...item, "--return", ...more]),
    ...[item, ["--return"], ["--sync"], on, summary, ["--prepare"], ["--cancel"], ["--relay-only"]].map((more) => [...pull, ...more]),
    ...[item, on, summary, ["--prepare"], ["--cancel"]].map((more) => ["--sync", ...run, ...more]),
  ]
  for (const args of combos) {
    const done = await handoff(w.a, ...args)
    assert.equal(done.status, 2, `${args.join(" ")}: ${done.stdout}`)
    assert.match(String(done.stderr), /^사용법: board-handoff\.ts/m)
  }
  assert.deepEqual(files(), before)
})

test("Run 없는 --sync 는 받은편지함을 읽지 않고 이유를 알리며, --help 는 사용법만 낸다", async () => {
  const w = world()
  const done = await handoff(w.a, "--sync")
  assert.equal(done.status, 1)
  assert.match(String(done.stdout), /^HANDOFF-REFUSED --sync 는 코디네이터 Run 의 받은편지함을 읽는다/m)
  const help = await handoff(w.a, "--help")
  ok(help)
  assert.match(String(help.stdout), /사용법: /)
  assert.equal(
    inWorld(w, () => readRecords(w.a.repo).length),
    0,
  )
})

test("저장소와 보드를 주지 않으면 지금 폴더의 것을, 주면 준 것을 쓰고, 우회 이유가 비었으면 아무것도 하지 않는다", async () => {
  const command = fileURLToPath(new URL("./board-handoff.ts", import.meta.url))
  const w = world()
  const args = ["feat-a", "--prepare", "--on", B.environment]
  const blank = await script(w, w.a, command, [...args, "--not-main", ""])
  assert.notEqual(blank.status, 0)
  assert.equal(readRecords(w.a.repo).length, 0)
  ok(await script(w, w.a, command, args))
  assert.equal(readRecords(w.a.repo).length, 1)

  const away = world()
  const board = join(away.a.repo, ".orch", "other-board.json")
  writeFileSync(board, JSON.stringify({ items: [{ ...items(away.a)[0], id: "feat-z" }] }))
  ok(await script(away, { ...away.a, repo: away.b.repo }, command, ["feat-z", "--prepare", "--on", B.environment, "--repo", away.a.repo, "--board", board]))
  assert.deepEqual([readRecords(away.a.repo).length, readRecords(away.b.repo).length], [1, 0])
})
