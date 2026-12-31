// 넣은 체크를 `orch board conditions undo` 로 빼는 일을 쓰기를 받는 가짜 GitHub 로 돌린다. 스펙: docs/features/board/board-refresh/spec.md REQ9
import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { mock, test } from "node:test"
import { claimMarker, ISSUE, KEY, ME, PEER, type ClaimFixture } from "../../../tests/helpers/claims-fixture.ts"
import { BODY, CHECKS, command, edit, fixture, marked, rounds, started, world, type World } from "../../../tests/helpers/conditions-world.ts"
import { main as conditions } from "../../board/board-conditions.ts"
import { main as refresh } from "../../board/board-refresh.ts"
import { machineGhDir } from "../github/gh-rate-limit.ts"
import { HOUR } from "../github/refresh-budget.ts"
import type { Checks } from "./issue-check.schema.ts"

const DONE = BODY.replace("[ ] 조건 하나", "[x] 조건 하나")
const sha = (body: string) => createHash("sha256").update(body).digest("hex")
const stored = (f: ClaimFixture): Checks => JSON.parse(readFileSync(CHECKS(f), "utf8"))
const patches = (w: World) => w.live!.calls.filter((one) => one === "PATCH issue").length

// 앞 호출과의 간격을 실제 시계로 기다리지 않게 호출 장부를 비우고 부른다
const promptly = (argv: string[]) => {
  rmSync(join(machineGhDir(), "refresh-github.com.json"), { force: true })
  return conditions(argv)
}

// 되돌린 시각은 실제 시계다. 그 뒤의 회차를 돌리고 목록을 끝까지 읽었는지 본다
async function later(f: ClaimFixture, w: World, count = 1) {
  const found = (await rounds(f, w, count, () => {}, false, Date.now() + 2 * HOUR))!
  assert.equal(found.error, undefined)
  return found
}

// 회차가 체크를 넣은 저장소와 그 기록 번호. 쓰기 기록은 비운다
async function checked(extra: Partial<World> = {}) {
  const f = started(fixture())
  const w: World = { ...world({ pendingTask: true, ...extra }), live: { calls: [] } }
  await rounds(f, w)
  const { id } = stored(f).records[0]
  w.live!.calls = []
  return { f, w, id, undo: () => command(f, w, promptly, ["undo", id]) }
}

test("되돌리면 그 기록이 넣은 체크만 빠지고 다음 회차가 다시 넣지 않는다", async () => {
  const { f, w, undo } = await checked()
  assert.equal(w.body, DONE)
  const got = await undo()
  assert.equal(got.code, 0, got.err)
  assert.match(got.out, /조건 1개의 체크를 뺐다/)
  // 사람이 처음부터 넣어 둔 조건 둘의 체크는 그대로다
  assert.equal(w.body, BODY)
  assert.deepEqual([w.live!.calls, w.comments], [["POST comment", "PATCH issue", "DELETE comment"], []])
  w.live!.calls = []
  const found = await later(f, w, 2)
  assert.deepEqual([w.live!.calls, w.body, found.rows[0].fill], [[], BODY, []])
  assert.equal(stored(f).records[0].state, "undone")
})

test("되돌린 뒤에 머지된 PR 이 같은 조건을 채우면 다시 체크한다", async () => {
  const { f, w, undo } = await checked()
  await undo()
  // 되돌린 시각은 실제 시계라 그보다 뒤의 머지로 만든다
  w.prs[11] = { body: marked(), mergedAt: "2100-01-01T00:00:00Z" }
  await later(f, w)
  assert.equal(w.body, DONE)
})

test("같은 명령을 다시 부르면 아무것도 보내지 않고 이미 되돌렸다고 한다", async () => {
  const { w, undo } = await checked()
  await undo()
  w.live!.calls = []
  const got = await undo()
  assert.deepEqual([got.code, w.live!.calls], [0, []])
  assert.match(got.out, /이미 되돌렸다/)
})

test("설정을 껐거나, 읽지 못하거나, 첫 답이 지워졌어도 되돌릴 수 있다", async () => {
  for (const change of [
    (f: ClaimFixture) => writeFileSync(join(f.repo, ".orch", "config.json"), "{}"),
    (f: ClaimFixture) => writeFileSync(join(f.repo, ".orch", "config.json"), JSON.stringify({ issues: { close_by_conditions: "yes" } })),
    (f: ClaimFixture) => writeFileSync(CHECKS(f), JSON.stringify({ ...stored(f), start: undefined })),
  ]) {
    const { f, w, undo } = await checked()
    change(f)
    assert.equal((await undo()).code, 0)
    assert.equal(w.body, BODY)
  }
})

test("worker 로 확인된 터미널만 거절하고, 확인하지 못한 일반 터미널은 되돌린다", async () => {
  for (const [extra, code] of [
    [{ workers: ["term_x"] }, 1],
    [{ orcaFails: ["worker-list"] }, 0],
    [{}, 0],
  ] as const) {
    const { f, w, undo } = await checked()
    f.env.ORCA_TERMINAL_HANDLE = "term_x"
    Object.assign(w, extra)
    const got = await undo()
    assert.deepEqual([got.code, w.body], [code, code ? DONE : BODY])
    if (code) assert.match(got.err, /worker 는 되돌리지 않는다/)
  }
})

test("다른 인스턴스가 맡은 이슈면 거절하고 GitHub 에 쓰지 않는다", async () => {
  const { w, undo } = await checked()
  w.comments.push({ id: 1, ...claimMarker("jon890", PEER) })
  const got = await undo()
  assert.deepEqual([got.code, w.live!.calls, w.body], [1, [], DONE])
  assert.match(got.out, /다른 쪽이 맡았/)
})

test("되돌리려고 맡는 사이 다른 컴퓨터가 먼저 맡았으면 자기 댓글만 지우고 본문을 고치지 않는다", async () => {
  const { w, undo } = await checked()
  w.live!.before = (kind) => {
    if (kind !== "POST comment") return
    delete w.live!.before
    w.comments.push({ id: 50, ...claimMarker("jon890", PEER) })
  }
  const got = await undo()
  assert.equal(got.code, 1, got.err)
  assert.deepEqual([w.live!.calls, w.body, w.comments.map((c) => c.id)], [["POST comment", "DELETE comment"], DONE, [50]])
})

test("없는 번호는 거절하고 번호를 보는 곳을 알린다", async () => {
  const { f, w } = await checked()
  const got = await command(f, w, conditions, ["undo", "chk-0"])
  assert.deepEqual([got.code, w.live!.calls], [1, []])
  assert.match(got.out, /이 컴퓨터에 기록 chk-0 가 없다/)
  assert.equal((await command(f, w, conditions, ["undo"])).code, 2)
})

test("글이나 설명이 바뀐 조건은 건드리지 않고 알리고, 나머지는 뺀다", async () => {
  const body = "- [ ] 하나\n- [ ] 둘\n- [ ] 셋"
  const { w, undo } = await checked({ body, prs: { 9: { body: marked(["하나", "둘", "셋"]) } } })
  edit(w, "- [x] 바뀐 하나\n- [x] 둘\n  - 더한 설명\n- [x] 셋")
  const got = await undo()
  assert.equal(w.body, "- [x] 바뀐 하나\n- [x] 둘\n  - 더한 설명\n- [ ] 셋")
  assert.match(got.out, /건드리지 않았다: 하나/)
  assert.match(got.out, /건드리지 않았다: 둘/)
})

test("사람이 체크를 뺐다가 다시 넣은 조건은 사람의 체크라 빼지 않는다", async () => {
  const { w, undo } = await checked()
  edit(w, BODY)
  edit(w, DONE)
  const got = await undo()
  assert.deepEqual([got.code, w.live!.calls, w.body], [0, [], DONE])
  assert.match(got.out, /다시 들어간 체크라/)
})

test("알림으로 끝난 기록이어도 그 뒤에 사람이 뺐다가 다시 넣은 체크는 빼지 않는다", async () => {
  const f = started(fixture())
  const w: World = { ...world(), live: { calls: [] } }
  const once = (hook: "before" | "after", body: string) => {
    w.live![hook] = (name) => {
      if (name !== "PATCH issue") return
      delete w.live![hook]
      edit(w, body)
    }
  }
  once("before", BODY + "\n사람 글")
  once("after", DONE + "\n또 저장한 글")
  await rounds(f, w)
  const [record] = stored(f).records
  assert.ok(record.alert)
  edit(w, BODY)
  edit(w, DONE)
  const got = await command(f, w, promptly, ["undo", record.id])
  assert.deepEqual([got.code, w.body], [0, DONE], got.err)
})

test("되돌리는 사이 사람이 저장하면 그 글을 되살리고 체크만 뺀다", async () => {
  const { w, undo } = await checked()
  let once = false
  w.live!.before = (name) => {
    if (name !== "PATCH issue" || once) return
    once = true
    edit(w, DONE + "\n사람 글")
  }
  assert.equal((await undo()).code, 0)
  assert.equal(w.body, BODY + "\n사람 글")
})

test("되돌리는 사이 사람이 체크 하나를 먼저 뺐으면 나머지까지 빼고 바로 마친다", async () => {
  const body = "- [ ] 하나\n- [ ] 둘"
  const { f, w, undo } = await checked({ body, prs: { 9: { body: marked(["하나", "둘"]) } } })
  w.live!.before = (name) => {
    if (name !== "PATCH issue") return
    delete w.live!.before
    edit(w, "- [ ] 하나\n- [x] 둘")
  }
  const got = await undo()
  assert.equal(got.code, 0, got.err)
  assert.deepEqual([w.body, patches(w), stored(f).records[0].state], [body, 1, "undone"])
})

test("되돌리는 사이 사람이 저장해도 사람이 다시 넣은 체크는 빼지 않는다", async () => {
  const body = "- [ ] 하나\n- [ ] 둘\n- [ ] 셋"
  const all = body.replaceAll("[ ]", "[x]")
  // 사람이 끼어들며 저장한 글과 끝난 뒤의 본문
  const cases = [
    ["- [x] 하나\n- [ ] 둘\n- [x] 셋", "- [x] 하나\n- [ ] 둘\n- [ ] 셋"],
    [all + "\n\n더한 글", "- [x] 하나\n- [ ] 둘\n- [ ] 셋\n\n더한 글"],
  ]
  for (const [human, last] of cases) {
    const { w, undo } = await checked({ body, prs: { 9: { body: marked(["하나", "둘", "셋"]) } } })
    edit(w, "- [ ] 하나\n- [x] 둘\n- [x] 셋")
    edit(w, all)
    w.live!.before = (name) => {
      if (name !== "PATCH issue") return
      delete w.live!.before
      edit(w, human)
    }
    const got = await undo()
    assert.deepEqual([got.code, w.body], [0, last], got.err)
    assert.match(got.out, /건드리지 않았다: 하나/)
  }
})

// 다음에 name 이 불릴 때 한 번만 한다
const once = (w: World, hook: "before" | "after", name: string, action: () => void) => {
  w.live![hook] = (got) => {
    if (got !== name) return
    delete w.live![hook]
    action()
  }
}

test("되돌리는 사이 사람이 앞뒤로 저장하면 더 보내지 않고 알린다. 다시 부르면 그 뒤에 들어간 체크는 사람의 것으로 두고 마친다", async () => {
  const { f, w, undo } = await checked()
  // 나중 글에는 우리가 뺀 체크가 다시 들어 있다
  once(w, "before", "PATCH issue", () => edit(w, DONE + "\n덮인 글"))
  once(w, "after", "PATCH issue", () => edit(w, DONE + "\n나중 글"))
  const got = await undo()
  assert.deepEqual([got.code, w.body, patches(w)], [1, DONE + "\n나중 글", 1])
  assert.match(got.out, /지금 본문에 없을 수 있다/)
  const again = await undo()
  assert.deepEqual([again.code, w.body, patches(w)], [0, DONE + "\n나중 글", 1])
  assert.match(again.out, /뺄 체크가 없다[^]*다시 들어간 체크라 건드리지 않았다: 조건 하나/)
  assert.deepEqual([stored(f).records[0].state, stored(f).records[0].alert], ["undone", undefined])
})

test("되돌리기가 알림으로 끝난 뒤 사람이 직접 다시 넣은 체크는 다시 불러도 빼지 않는다", async () => {
  const { w, undo } = await checked()
  once(w, "before", "PATCH issue", () => edit(w, DONE + "\n덮인 글"))
  once(w, "after", "PATCH issue", () => edit(w, BODY + "\n나중 글"))
  assert.equal((await undo()).code, 1)
  edit(w, DONE + "\n나중 글")
  const got = await undo()
  assert.deepEqual([got.code, w.body], [0, DONE + "\n나중 글"], got.err)
  assert.match(got.out, /다시 들어간 체크라 건드리지 않았다: 조건 하나/)
})

test("보낸 글이 편집 기록에 끝내 보이지 않아 알림으로 끝났으면, 다시 불러 남은 체크를 뺀다", async () => {
  const { f, w, undo } = await checked()
  // GitHub 가 받았다고 답했지만 본문과 개정이 바뀌지 않은 경우다
  const [body, edits] = [w.body, [...w.edits!]]
  once(w, "after", "PATCH issue", () => Object.assign(w, { body, edits }))
  assert.match((await undo()).out, /1분 뒤에 다시 부른다/)
  writeFileSync(CHECKS(f), readFileSync(CHECKS(f), "utf8").replaceAll(/"at":"2026[^"]*"/g, '"at":"2026-12-01T00:00:00.000Z"'))
  assert.match((await undo()).out, /지금 본문에 없을 수 있다/)
  const got = await undo()
  assert.deepEqual([got.code, w.body], [0, BODY], got.err)
})

// ---- 사람에게 낸 적이 없는 알림은 지우지도, 알렸다고 적지도 않는다 ----

const HIDDEN = /지금 본문에 없을 수 있다/

const twice = (w: World) => {
  once(w, "before", "PATCH issue", () => edit(w, w.body + "\n덮인 글"))
  once(w, "after", "PATCH issue", () => edit(w, w.body + "\n나중 글"))
}

// name 의 앞에서 프로세스가 죽는다. 그때의 기록 파일로 되돌려 놓는다
async function dying(f: ClaimFixture, w: World, name: string, act: () => Promise<unknown>) {
  let file = ""
  let inner = w.live!.before
  const stop = (got: string) => {
    if (got === name && !file) {
      file = readFileSync(CHECKS(f), "utf8")
      w.dead = true
      throw new Error("프로세스가 끊겼다")
    }
    inner?.(got)
    // inner 가 한 번 하고 스스로를 지웠으면 다시 부르지 않는다
    if (w.live!.before !== stop) [inner, w.live!.before] = [undefined, stop]
  }
  w.live!.before = stop
  await act()
  assert.ok(file)
  writeFileSync(CHECKS(f), file)
  w.dead = false
  delete w.live!.before
}

// 메인 Run 이 없는 회차가 체크를 넣다 알림으로 끝난 기록. 본 사람이 없다
async function alerted(extra: Partial<World> = {}) {
  const f = started(fixture())
  const w: World = { ...world(extra), live: { calls: [] } }
  once(w, "before", "PATCH issue", () => edit(w, BODY + "\n덮인 글"))
  once(w, "after", "PATCH issue", () => edit(w, DONE + "\n나중 글"))
  await rounds(f, w)
  const [record] = stored(f).records
  assert.ok(record.alert && !record.alert.told)
  w.live!.calls = []
  return { f, w, undo: () => command(f, w, promptly, ["undo", record.id]) }
}

test("되돌리기가 알림을 적은 뒤 화면에 내기 전에 끊기면 다시 부를 때 그 알림을 내고, 그다음에야 지운다", async () => {
  const { f, w, undo } = await checked()
  twice(w)
  await dying(f, w, "GET comment", undo)
  assert.ok(stored(f).records[0].alert && !stored(f).records[0].alert!.told)
  const got = await undo()
  assert.match(got.out, HIDDEN)
  assert.deepEqual([got.code, stored(f).records[0].state, stored(f).records[0].alert?.told], [0, "undone", true])
  const last = await undo()
  assert.doesNotMatch(last.out, HIDDEN)
  assert.equal(stored(f).records[0].alert, undefined)
})

test("끊긴 되돌리기를 메인 Run 없는 회차가 이어 받아 알림을 남겨도 다시 부를 때 그 알림을 낸다", async () => {
  const { f, w, undo } = await checked()
  once(w, "before", "PATCH issue", () => edit(w, DONE + "\n덮인 글"))
  await dying(f, w, "read body", undo)
  edit(w, w.body + "\n나중 글")
  await later(f, w)
  assert.ok(stored(f).records[0].alert && !stored(f).records[0].alert!.told)
  assert.match((await undo()).out, HIDDEN)
})

test("넣기가 남긴 알림을 본 사람이 없으면 되돌리기가 체크를 빼면서 그 알림도 낸다", async () => {
  const { f, w, undo } = await alerted()
  const got = await undo()
  assert.deepEqual([got.code, w.body], [0, BODY + "\n나중 글"], got.err)
  assert.match(got.out, /조건 1개의 체크를 뺐다/)
  assert.match(got.out, HIDDEN)
  assert.equal(stored(f).records[0].alert?.told, true)
})

test("되돌리기가 자기 알림을 남겨도 아무도 보지 못한 앞의 알림이 함께 나온다", async () => {
  const { f, undo, w } = await alerted()
  const first = stored(f).records[0].alert!.text
  twice(w)
  const got = await undo()
  assert.equal(got.code, 1)
  assert.ok(got.out.includes(first), got.out)
  assert.equal(got.out.split("지금 본문에 없을 수 있다").length - 1, 2, got.out)
})

test("다른 쪽이 맡아 거절하거나 GitHub 를 읽지 못해도 본 적 없는 알림을 잃지 않는다", async () => {
  const { f, w, undo } = await alerted()
  w.dead = true
  const failed = await undo().catch((e: Error) => ({ code: 1, out: "", err: e.message }))
  assert.notEqual(failed.code, 0)
  assert.equal(stored(f).records[0].alert?.told, undefined)
  w.dead = false
  w.comments.push({ id: 50, ...claimMarker("jon890", PEER) })
  const got = await undo()
  assert.deepEqual([got.code, w.live!.calls], [1, []])
  assert.match(got.out, /되돌리지 않았다/)
  assert.match(got.out, HIDDEN)
  assert.equal(stored(f).records[0].alert?.told, true)
})

test("메인에 보냈지만 도착을 모르는 알림은 다시 보내지 않고, 되돌리기가 화면에 낸다", async () => {
  const { f, w, undo } = await alerted({ run: "run_main", noticeFails: "unknown" })
  await later(f, w)
  assert.equal(w.notices.filter((one) => HIDDEN.test(one)).length, 1)
  assert.match((await undo()).out, HIDDEN)
})

test("되돌리는 사이 사람이 조건의 글이나 설명을 고치면 실제로 뺀 수와 남은 조건을 알리고, 다시 불러도 알린다", async () => {
  const body = "- [ ] 하나\n- [ ] 둘"
  const all = body.replaceAll("[ ]", "[x]")
  for (const human of [all.replace("하나", "하나\n  - 더한 설명"), all.replace("하나", "고친 하나")])
    for (const dies of [false, true]) {
      const { f, w, undo } = await checked({ body, prs: { 9: { body: marked(["하나", "둘"]) } } })
      once(w, "before", "PATCH issue", () => edit(w, human))
      let file = ""
      if (dies)
        once(w, "after", "PATCH issue", () => {
          file = readFileSync(CHECKS(f), "utf8")
          w.dead = true
          throw new Error("프로세스가 끊겼다")
        })
      let got = await undo()
      if (dies) {
        writeFileSync(CHECKS(f), file)
        w.dead = false
        got = await undo()
      }
      assert.deepEqual([got.code, w.body], [0, human.replace("[x] 둘", "[ ] 둘")], got.err)
      assert.match(got.out, /조건 1개의 체크를 뺐다[^]*바뀌어 건드리지 않았다: 하나/)
      assert.match((await undo()).out, /이미 되돌렸다[^]*바뀌어 건드리지 않았다: 하나/)
    }
})

test("우리가 뺀 직후 사람이 다시 넣은 체크는 남기고, 뺀 수와 함께 알린다", async () => {
  const { w, undo } = await checked()
  once(w, "after", "PATCH issue", () => edit(w, DONE + "\n나중 글"))
  const got = await undo()
  assert.deepEqual([got.code, w.body], [0, DONE + "\n나중 글"], got.err)
  assert.match(got.out, /조건 1개의 체크를 뺐다[^]*다시 들어간 체크라 건드리지 않았다: 조건 하나/)
})

test("되돌리는 사이 사람이 체크 하나를 먼저 뺐으면 우리가 뺀 수만 센다", async () => {
  const body = "- [ ] 하나\n- [ ] 둘"
  const { w, undo } = await checked({ body, prs: { 9: { body: marked(["하나", "둘"]) } } })
  once(w, "before", "PATCH issue", () => edit(w, "- [ ] 하나\n- [x] 둘\n\n사람 글"))
  const got = await undo()
  assert.deepEqual([got.code, w.body], [0, body + "\n\n사람 글"], got.err)
  assert.match(got.out, /조건 1개의 체크를 뺐다[^]*이미 체크가 빠져 있다: 하나/)
})

// 조건 셋을 체크한 뒤 사람이 첫 조건을 뺐다가 다시 넣은 기록
async function mixed() {
  const body = "- [ ] 하나\n- [ ] 둘\n- [ ] 셋"
  const got = await checked({ body, prs: { 9: { body: marked(["하나", "둘", "셋"]) } } })
  const all = body.replaceAll("[ ]", "[x]")
  edit(got.w, all.replace("[x] 하나", "[ ] 하나"))
  edit(got.w, all)
  return { ...got, last: "- [x] 하나\n- [ ] 둘\n- [ ] 셋" }
}

test("되돌리기가 끊긴 뒤 이어 가면 실제로 뺀 조건 수와 건드리지 않은 조건을 알린다", async () => {
  const { f, w, undo, last } = await mixed()
  let file = ""
  w.live!.after = (name) => {
    if (name !== "PATCH issue" || file) return
    file = readFileSync(CHECKS(f), "utf8")
    w.dead = true
    throw new Error("프로세스가 끊겼다")
  }
  await undo()
  writeFileSync(CHECKS(f), file)
  w.dead = false
  const got = await undo()
  assert.deepEqual([got.code, w.body], [0, last], got.err)
  assert.match(got.out, /조건 2개의 체크를 뺐다/)
  assert.match(got.out, /다시 들어간 체크라 건드리지 않았다: 하나/)
})

test("체크를 넣다 알림으로 끝났으면 사람이 먼저 넣은 체크는 기록에 남기지 않아 되돌리기가 빼지 않는다", async () => {
  const f = started(fixture())
  const body = "- [ ] 하나\n- [ ] 둘"
  const w: World = { ...world({ body, prs: { 9: { body: marked(["하나", "둘"]) } } }), live: { calls: [] } }
  const once = (hook: "before" | "after", text: string) => {
    w.live![hook] = (name) => {
      if (name !== "PATCH issue") return
      delete w.live![hook]
      edit(w, text)
    }
  }
  once("before", "- [x] 하나\n- [ ] 둘\n\n사람 글")
  once("after", "- [x] 하나\n- [x] 둘\n\n나중 글")
  await rounds(f, w)
  const [record] = stored(f).records
  assert.ok(record.alert)
  assert.deepEqual(
    record.marks.map((one) => one.text),
    ["둘"],
  )
  const got = await command(f, w, promptly, ["undo", record.id])
  assert.deepEqual([got.code, w.body], [0, "- [x] 하나\n- [ ] 둘\n\n나중 글"], got.err)
})

test("되돌리다 어느 자리에서 끊겨도 같은 명령이 되돌리기를 마친다", async () => {
  // 되돌린 본문은 체크하기 전의 본문과 같다. 보내기 전에 끊겼을 때 옛 개정을 보낸 것으로 보지 않는지도 함께 본다
  const names: string[] = []
  const first = await checked()
  first.w.live!.before = (name) => void names.push(`${name} 앞`)
  first.w.live!.after = (name) => void names.push(`${name} 뒤`)
  await first.undo()
  assert.ok(names.length >= 12, names.join())
  for (const [at, name] of names.entries()) {
    const { f, w, undo } = await checked()
    let seen = -1
    let file = ""
    const stop = () => {
      if (++seen !== at) return
      file = readFileSync(CHECKS(f), "utf8")
      w.dead = true
      throw new Error("프로세스가 끊겼다")
    }
    w.live!.before = stop
    w.live!.after = stop
    await undo()
    writeFileSync(CHECKS(f), file)
    w.dead = false
    // 끊긴 시각을 1분 앞으로 옮겨, 답을 기다리는 시간이 지난 것으로 만든다
    writeFileSync(CHECKS(f), readFileSync(CHECKS(f), "utf8").replaceAll(/"at":"2026[^"]*"/g, '"at":"2026-12-01T00:00:00.000Z"'))
    const got = await undo()
    assert.deepEqual([got.code, w.body, patches(w), w.comments, stored(f).claims, stored(f).records[0].state], [0, BODY, 1, [], {}, "undone"], `${at} ${name} ${got.out} ${got.err}`)
  }
})

test("설정을 끈 뒤 남은 끊긴 기록과 맡음 댓글을 되돌리기로 정리한다", async () => {
  const at = "2026-12-01T00:00:00Z"
  const f = started(fixture({ config: {} }), {
    records: [
      {
        id: "chk-1",
        issue: KEY,
        url: ISSUE,
        state: "writing",
        at,
        marks: [{ text: "조건 하나", prs: [9] }],
        write: { after: null, before: sha(BODY), sent: sha(DONE), texts: ["조건 하나"], at, checked: true },
      },
    ],
    claims: { [KEY]: { token: "t1", url: ISSUE, comment: 5, at } },
  })
  const w: World = { ...world({ comments: [{ id: 5, ...claimMarker("jon890", ME, { short: "t1" }) }] }), live: { calls: [] } }
  const got = await command(f, w, conditions, ["undo", "chk-1"])
  assert.deepEqual([got.code, w.body, w.comments, stored(f).records, stored(f).claims], [0, BODY, [], [], {}])
  assert.match(got.out, /되돌릴 것이 없다/)
})

test("새로 고침의 시간당 상한이 찼어도 되돌린다", async () => {
  const { f, w, id } = await checked()
  const spent = { at: Date.now(), points: 50, limit: 5000, account: "다른 계정" }
  const got = await command(
    f,
    w,
    (argv) => {
      mkdirSync(machineGhDir(), { recursive: true })
      writeFileSync(join(machineGhDir(), "refresh-github.com.json"), JSON.stringify({ entries: [spent, { ...spent, resource: "core" }], queue: [], pause: 0, last: 0, blocked: [] }))
      return conditions(argv)
    },
    ["undo", id],
  )
  assert.deepEqual([got.code, w.body], [0, BODY])
})

test("되돌리는 본문을 보내기 직전에 확인할 시간이 모자라면 보내지 않고, 다시 부르면 되돌린다", async () => {
  const { f, w, undo } = await checked()
  mock.timers.enable({ apis: ["Date"], now: Date.now() })
  try {
    let once = false
    // 맡음 댓글을 단 뒤 이슈를 다시 읽으면 바로 본문을 보낸다
    w.onAnswer = (_, q) => {
      if (once || !w.live!.calls.includes("POST comment") || !/ issue\(number:7\)\{state /.test(q)) return
      once = true
      mock.timers.tick(85_000)
    }
    const got = await undo()
    assert.ok(once)
    assert.deepEqual([got.code, patches(w), w.body, stored(f).records[0].state], [1, 0, DONE, "done"], got.out)
    assert.match(got.err, /확인할 시간이나 조회 몫이 모자라/)
    const again = await undo()
    assert.deepEqual([again.code, w.body, w.comments], [0, BODY, []], again.err)
  } finally {
    mock.timers.reset()
  }
})

test("새로 고침의 --show 는 체크한 기록의 번호와 근거 PR 을 보이고, 끊긴 기록과 알림을 먼저 보인다", async () => {
  const { f, w, id, undo } = await checked()
  const show = async () => (await command(f, w, refresh, ["--show"])).out
  assert.match(await show(), new RegExp(`체크함 ${id} ${ISSUE} 조건 1개\\(PR #9\\)`))
  assert.match(await show(), /조건\(PR #9\): 조건 하나/)
  await undo()
  assert.match(await show(), new RegExp(`되돌림 ${id}`))
})

test("닫은 기록은 체크를 먼저 빼고 다시 연다. 응답을 놓쳐도 남은 일만 한다", async () => {
  for (const step of ["PATCH issue", "PATCH open", "PATCH comment"]) {
    const { w, undo } = await checked({ pendingTask: false })
    assert.ok(w.closed)
    w.live!.after = (name) => {
      if (name === step) {
        w.dead = true
        throw new Error("응답 유실")
      }
    }
    await undo()
    w.dead = false
    delete w.live!.after
    const got = await undo()
    assert.equal(got.code, 0, got.err + got.out)
    assert.deepEqual(
      w.live!.calls.filter((one) => one.startsWith("PATCH")),
      ["PATCH issue", "PATCH open", "PATCH comment"],
    )
    assert.equal(w.body, BODY)
    assert.equal(w.closed, false)
    assert.match(w.comments[0].body, /되돌렸습니다/)
  }
})

for (const resume of [false, true]) {
  test(`완료 댓글 뒤 끊긴 사이 사람이 닫은 이슈는 ${resume ? "다음 회차를 거쳐" : "바로"} 되돌려도 열지 않는다`, async () => {
    const f = started(fixture())
    const w: World = { ...world({ body: DONE }), live: { calls: [] } }
    w.live!.before = (name) => {
      if (name === "read now" && w.live!.calls.filter((one) => one === "POST comment").length === 2) {
        w.dead = true
        throw new Error("완료 댓글 뒤 끊겼다")
      }
    }
    await rounds(f, w)
    const record = stored(f).records[0]
    assert.ok(record.close?.comment)
    assert.ok(!w.live!.calls.includes("PATCH closed"))
    w.dead = false
    delete w.live!.before
    w.closed = true
    if (resume) await later(f, w)
    const got = await command(f, w, promptly, ["undo", record.id])
    assert.equal(got.code, 0, got.err)
    assert.ok(w.closed)
    assert.ok(!w.live!.calls.includes("PATCH open"))
    assert.ok(stored(f).records[0].close?.cancelled)
  })
}
