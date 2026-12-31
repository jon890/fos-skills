// 끝난 조건에 체크를 넣는 회차를 쓰기를 받는 가짜 GitHub 로 돌린다. 스펙: docs/features/board/board-refresh/spec.md REQ2, REQ8
// 사람이 끼어드는 경우와 중간에 끊긴 경우를 먼저 본다. 사람의 글은 지금 본문에 남거나, 남지 않았을 수 있으면 아무것도 보내지 않고 알린다
import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { mock, test } from "node:test"
import { claimMarker, ISSUE, KEY, ME, PEER, type ClaimFixture } from "../../../tests/helpers/claims-fixture.ts"
import { BODY, CHECKS, edit, fixture, marked, ON, rounds, started, within, world, type Options, type World } from "../../../tests/helpers/conditions-world.ts"
import { REPO_CONFIG } from "../../../tests/fixtures/multi-mac.ts"
import { repoConfigPath } from "../distribution/multi-mac-policy.ts"
import { machineGhDir } from "../github/gh-rate-limit.ts"
import type { Ledger } from "../github/refresh-budget.schema.ts"
import { HOUR } from "../github/refresh-budget.ts"
import { applyChecks, trace } from "./issue-check.ts"
import type { Checks } from "./issue-check.schema.ts"

const DONE = BODY.replace("[ ] 조건 하나", "[x] 조건 하나")
const sha = (body: string) => createHash("sha256").update(body).digest("hex")
const stored = (f: ClaimFixture): Checks => JSON.parse(readFileSync(CHECKS(f), "utf8"))

type Hooks = Partial<Pick<NonNullable<World["live"]>, "before" | "after">>
const live = (extra: Partial<World> = {}, hooks: Hooks = {}): World => ({ ...world({ pendingTask: true, ...extra }), live: { calls: [], ...hooks } })
const patches = (w: World) => w.live!.calls.filter((one) => one === "PATCH issue").length

// n 번째로 name 이 불릴 때 한 번만 한다
const nth = (name: string, n: number, action: () => void) => {
  let seen = 0
  return (got: string) => void (got === name && ++seen === n && action())
}

const answered = { at: "2026-12-27T00:00:00Z", list: "list-1", except: [] as string[] }
// 앞 회차가 끝난 뒤의 시각
const LATER = Date.parse("2026-12-28T03:00:00Z")

async function run(w: World, options: Options = {}, count = 1) {
  const f = started(fixture(options))
  const found = await rounds(f, w, count)
  return { f, found: found!, checks: stored(f) }
}

// ---- 사람이 끼어드는 경우 ----

test("읽기와 쓰기 사이에 사람이 저장하면 그 글을 되살리고 체크도 넣는다", async () => {
  const human = BODY + "\n\n사람이 더한 글"
  const w = live()
  w.live!.before = nth("PATCH issue", 1, () => edit(w, human))
  const { checks } = await run(w)
  assert.equal(w.body, human.replace("[ ]", "[x]"))
  assert.deepEqual([patches(w), checks.records[0].state, checks.records[0].alert], [2, "done", undefined])
})

test("이미 고친 적이 있는 이슈에서 같은 초에 사람이 저장해도 그 글을 되살린다", async () => {
  const at = "2026-12-28T00:00:00.000Z"
  const human = BODY + "\n같은 초의 글"
  const w = live({
    edits: [
      { id: "b", at, body: BODY },
      { id: "a", at, body: "처음 글" },
    ],
  })
  w.live!.before = nth("PATCH issue", 1, () => edit(w, human, at))
  await run(w)
  assert.equal(w.body, human.replace("[ ]", "[x]"))
})

test("사람이 읽기와 쓰기 사이에 두 번 저장하면 나중 글을 되살린다", async () => {
  const w = live()
  w.live!.before = nth("PATCH issue", 1, () => {
    edit(w, BODY + "\n첫 글")
    edit(w, BODY + "\n둘째 글")
  })
  await run(w)
  assert.equal(w.body, DONE + "\n둘째 글")
})

test("덮은 글에서 사람이 조건을 고쳤거나 지웠으면 체크 없이 사람의 글을 그대로 되살린다", async () => {
  for (const human of [BODY.replace("조건 하나", "바뀐 조건"), "조건을 모두 지운 글", BODY + "\n- [ ] 조건 하나", BODY.replace("조건 하나", "조건 하나\n  - 더한 설명")]) {
    const w = live()
    w.live!.before = nth("PATCH issue", 1, () => edit(w, human))
    const { checks } = await run(w)
    assert.equal(w.body, human)
    assert.deepEqual(checks.records, [])
  }
})

test("사람이 같은 조건 일부를 먼저 체크했으면 더 보내지 않고, 우리가 넣은 조건만 기록에 남긴다", async () => {
  const body = "- [ ] 하나\n- [ ] 둘"
  // 뒤에 사람이 글을 더 저장해도 사라진 글이 없으므로 알리지 않는다
  for (const later of [false, true]) {
    const w = live({ body, prs: { 9: { body: marked(["하나", "둘"]) } } })
    w.live!.before = nth("PATCH issue", 1, () => edit(w, "- [x] 하나\n- [ ] 둘"))
    w.live!.after = nth("PATCH issue", 1, () => later && edit(w, w.body + "\n더한 글"))
    const { checks } = await run(w)
    const [record] = checks.records
    assert.deepEqual([patches(w), w.body, record.state, record.alert, record.marks.map((one) => one.text)], [1, "- [x] 하나\n- [x] 둘" + (later ? "\n더한 글" : ""), "done", undefined, ["둘"]])
  }
})

test("쓰기와 확인 사이에 사람이 저장하면 그 글을 그대로 두고 더 보내지 않는다", async () => {
  const w = live()
  w.live!.after = nth("PATCH issue", 1, () => edit(w, DONE + "\n나중 글"))
  const { checks } = await run(w)
  assert.equal(w.body, DONE + "\n나중 글")
  assert.deepEqual([patches(w), checks.records[0].state, checks.records[0].alert], [1, "done", undefined])
})

test("덮은 글이 있는데 그 뒤에 또 저장했으면 아무것도 보내지 않고 덮인 개정을 메인에 한 번 알린다", async () => {
  const w = live({ run: "run_main" })
  w.live!.before = nth("PATCH issue", 1, () => edit(w, BODY + "\n덮인 글", "2026-12-27T23:59:58Z"))
  w.live!.after = nth("PATCH issue", 1, () => edit(w, DONE + "\n나중 글"))
  const { checks } = await run(w, {}, 2)
  assert.equal(w.body, DONE + "\n나중 글")
  assert.equal(patches(w), 1)
  assert.match(checks.records[0].alert!.text, /지금 본문에 없을 수 있다.*8:59:58/)
  assert.equal(w.notices.filter((one) => /지금 본문에 없을 수 있다/.test(one)).length, 1)
})

test("덮은 글을 되살리는 사이에 사람이 저장하면 더 보내지 않고 알린다", async () => {
  const w = live()
  const first = nth("PATCH issue", 1, () => edit(w, BODY + "\n첫 글"))
  const second = nth("PATCH issue", 2, () => edit(w, BODY + "\n되살리는 사이의 글"))
  w.live!.before = (name) => (first(name), second(name))
  const { checks } = await run(w, {}, 2)
  assert.equal(patches(w), 2)
  assert.match(checks.records[0].alert!.text, /지금 본문에 없을 수 있다/)
  assert.ok(w.edits!.some((one) => one.body.endsWith("되살리는 사이의 글")))
})

test("되살린 글을 확인하기 전에 사람이 저장하면 그 글을 그대로 둔다", async () => {
  const w = live()
  w.live!.before = nth("PATCH issue", 1, () => edit(w, BODY + "\n첫 글"))
  w.live!.after = nth("PATCH issue", 2, () => edit(w, BODY + "\n마지막 글"))
  const { checks } = await run(w)
  assert.deepEqual([w.body, patches(w), checks.records[0].alert], [BODY + "\n마지막 글", 2, undefined])
})

test("본문에서 바뀌는 것은 체크 글자 하나이고 줄바꿈과 끝의 빈 줄이 남는다", async () => {
  const body = "앞\r\n\r\n```\r\n- [ ] 조건 하나\r\n```\r\n- [ ] 조건 하나\r\n- [x] 조건 둘\r\n\r\n\r\n"
  const w = live({ body })
  await run(w)
  assert.equal(w.body, body.replace("```\r\n- [ ] 조건 하나\r\n- [x]", "```\r\n- [x] 조건 하나\r\n- [x]"))
  assert.equal([...body].filter((ch, i) => ch !== w.body[i]).length, 1)
})

// ---- 중간에 끊긴 경우 ----

// 갈고리가 불리는 자리의 이름을 차례로 모은다. 끊을 자리로 쓴다
async function steps(make: () => World): Promise<string[]> {
  const w = make()
  const seen: string[] = []
  const { before, after } = w.live!
  w.live!.before = (name) => (seen.push(`${name} 앞`), before?.(name))
  w.live!.after = (name) => (seen.push(`${name} 뒤`), after?.(name))
  await run(w)
  return seen
}

// at 번째 자리에서 프로세스를 죽인 뒤 회차를 더 돌린다. 죽은 뒤의 기록은 남지 않게 그때의 파일로 되돌린다
async function killed(make: () => World, at: number, then: (w: World) => void = () => {}) {
  const f = started(fixture())
  const w = make()
  const { before, after } = w.live!
  let seen = -1
  let file = ""
  const point = (hook: ((name: string) => void) | undefined, name: string) => {
    if (++seen === at) {
      file = readFileSync(CHECKS(f), "utf8")
      w.dead = true
      throw new Error("프로세스가 끊겼다")
    }
    hook?.(name)
  }
  w.live!.before = (name) => point(before, name)
  w.live!.after = (name) => point(after, name)
  await rounds(f, w, 3, (i) => {
    if (i !== 2) return
    writeFileSync(CHECKS(f), file)
    w.dead = false
    then(w)
  })
  return { f, w, checks: stored(f) }
}

test("어느 자리에서 끊겨도 다음 회차가 이어 가고 체크와 댓글이 두 번 생기지 않는다", async () => {
  const points = await steps(() => live())
  assert.ok(points.length >= 12, points.join())
  for (const [at, name] of points.entries()) {
    const { w, checks } = await killed(() => live(), at)
    const label = `${at} ${name}`
    assert.deepEqual([w.body, w.comments, checks.claims], [DONE, [], {}], label)
    // 원래 본문과 체크를 넣은 개정 하나다
    assert.equal(w.edits!.length, 2, label)
    // 맡음 댓글을 지우다 끊겼을 때도 기록은 하나다
    assert.deepEqual(
      checks.records.map((one) => [one.state, one.alert]),
      [["done", undefined]],
      label,
    )
  }
})

test("사람의 글을 덮은 뒤 어느 자리에서 끊겨도 다음 회차가 그 글을 되살린다", async () => {
  const human = BODY + "\n사람 글"
  const make = () => live({}, { before: nth("PATCH issue", 1, () => {}) })
  const over = () => {
    const w = make()
    let once = false
    w.live!.before = (name) => {
      if (name !== "PATCH issue" || once) return
      once = true
      edit(w, human)
    }
    return w
  }
  const points = await steps(over)
  for (const [at, name] of points.entries()) {
    const { w, checks } = await killed(over, at)
    assert.deepEqual([w.body, w.comments, checks.claims], [DONE + "\n사람 글", [], {}], `${at} ${name}`)
    assert.ok(
      checks.records.every((one) => one.state === "done" && !one.alert),
      `${at} ${name}`,
    )
  }
})

test("체크를 보낸 직후 끊기고 그 사이 사람이 두 번 고쳤으면 나중 글을 덮지 않고 알린다", async () => {
  const over = () => {
    const w = live()
    w.live!.before = nth("PATCH issue", 1, () => edit(w, BODY + "\n덮인 글"))
    return w
  }
  const at = (await steps(over)).indexOf("PATCH issue 뒤")
  const { w, checks } = await killed(over, at, (one) => {
    edit(one, "사람이 다시 쓴 글")
    edit(one, "마지막 글")
  })
  assert.deepEqual([w.body, patches(w)], ["마지막 글", 1])
  assert.match(checks.records[0].alert!.text, /지금 본문에 없을 수 있다/)
})

test("덮은 채 끊긴 사이 다른 인스턴스가 이슈를 맡았으면 본문을 보내지 않고 알린다", async () => {
  const over = () => {
    const w = live()
    w.live!.before = nth("PATCH issue", 1, () => edit(w, BODY + "\n덮인 글"))
    return w
  }
  const at = (await steps(over)).indexOf("PATCH issue 뒤")
  const { w, checks } = await killed(over, at, (one) => (one.comments = [{ id: 1, ...claimMarker("jon890", PEER) }]))
  // 맡음 댓글도 새로 달지 않는다
  assert.deepEqual(w.live!.calls, ["POST comment", "PATCH issue"])
  assert.ok(checks.records[0].alert)
})

test("GitHub 가 받았지만 답을 놓친 쓰기는 다시 보내지 않고 편집 기록에서 찾는다", async () => {
  const w = live()
  w.live!.after = nth("PATCH issue", 1, () => {
    throw new Error("답을 받지 못했다")
  })
  const { checks } = await run(w, {}, 2)
  assert.deepEqual([patches(w), w.body, checks.records[0].state, checks.records.length, w.comments], [1, DONE, "done", 1, []])
})

test("맡음 댓글의 답을 놓쳤으면 다음 회차가 그 댓글을 찾아 지운 뒤 체크한다", async () => {
  const w = live()
  w.live!.after = nth("POST comment", 1, () => {
    throw new Error("답을 받지 못했다")
  })
  const { checks } = await run(w, {}, 2)
  assert.deepEqual([w.body, w.comments, checks.claims, patches(w)], [DONE, [], {}, 1])
})

// ---- 보낸 뒤 확인할 시간과 몫 ----

const ledger = () => join(machineGhDir(), "refresh-github.com.json")
const book = (): Ledger => JSON.parse(readFileSync(ledger(), "utf8"))
const spent = () => book().entries.reduce((sum, e) => sum + (e.resource === "core" ? 0 : e.points), 0)
const FULL = { points: 25, limit: 5000, account: "다른 계정", share: "conditions" } as const

test("본문을 보내기 직전에 확인할 시간이나 조회 몫이 모자라면 보내지 않고, 다음 회차가 체크한다", async () => {
  const limited = (limit: number) => ({ cost: 1, limit, remaining: limit, resetAt: "2026-12-28T00:59:00Z" })
  const short: [string, (page: any) => void][] = [
    ["시간", () => mock.timers.tick(20_000)],
    ["이슈 조건 조회의 몫", (page) => (page.data.rateLimit = limited(200 * (spent() + 1)))],
    ["시간당 1%", (page) => (page.data.rateLimit = limited(100 * (spent() + 1)))],
  ]
  for (const [name, squeeze] of short) {
    const w = live()
    let once = false
    // 맡음 댓글을 단 뒤 PR 을 읽으면 바로 본문을 보낸다
    w.onAnswer = (page, q) => {
      if (once || !w.live!.calls.includes("POST comment") || !/p9:pullRequest/.test(q)) return
      once = true
      squeeze(page)
    }
    const f = started(fixture())
    const found = await rounds(f, w)
    assert.ok(once, name)
    assert.deepEqual([patches(w), w.body, stored(f).records], [0, BODY, []], name)
    assert.match(Object.values(found!.tried!)[0].hold, /확인할 시간이나 조회 몫이 모자라/, name)
    await rounds(f, w, 1, () => {}, false, LATER)
    assert.deepEqual([w.body, w.comments], [DONE, []], name)
  }
})

test("본문을 보낸 뒤 이슈 조건 조회의 몫이 차도 덮은 글을 확인하고 되살린다", async () => {
  const w = live()
  const human = BODY + "\n사람 글"
  w.live!.before = nth("PATCH issue", 1, () => {
    edit(w, human)
    const now = book()
    now.entries.push({ at: Date.now(), ...FULL })
    writeFileSync(ledger(), JSON.stringify(now))
  })
  const { checks } = await run(w)
  assert.deepEqual([w.body, checks.records[0]?.state], [human.replace("[ ]", "[x]"), "done"])
})

test("끊긴 쓰기를 이어 받는 회차도 이슈 조건 조회의 몫이 찼다고 되살리는 일을 미루지 않는다", async () => {
  const over = () => {
    const w = live()
    w.live!.before = nth("PATCH issue", 1, () => edit(w, BODY + "\n사람 글"))
    return w
  }
  const at = (await steps(over)).indexOf("PATCH issue 뒤")
  let took: number | undefined
  const { w, checks } = await killed(over, at, (one) => {
    const start = Date.now()
    one.live!.after = nth("PATCH issue", 1, () => (took = Date.now() - start))
    writeFileSync(ledger(), JSON.stringify({ entries: [{ at: start, ...FULL }], queue: [], pause: 0, last: 0, blocked: [] }))
  })
  assert.deepEqual([w.body, checks.records[0]?.state], [DONE + "\n사람 글", "done"])
  assert.ok(took! < HOUR)
})

test("덮은 글을 되살리기 전에 확인할 시간이 모자라면 보내지 않고, 다음 회차가 되살린다", async () => {
  const w = live()
  const human = BODY + "\n사람 글"
  w.live!.before = nth("PATCH issue", 1, () => edit(w, human))
  w.live!.after = nth("read body", 1, () => mock.timers.tick(23_000))
  const f = started(fixture())
  await rounds(f, w)
  const [record] = stored(f).records
  assert.deepEqual([patches(w), record.state, record.write?.again], [1, "writing", undefined])
  await rounds(f, w, 1, () => {}, false, LATER)
  assert.deepEqual([patches(w), w.body], [2, human.replace("[ ]", "[x]")])
})

test("보내기 직전에 6초 남짓 남았고 호출마다 1.4초가 걸려도 덮은 글을 되살린다", async () => {
  const w = live()
  const human = BODY + "\n사람 글"
  let once = false
  w.onAnswer = (_, q) => {
    if (once || !w.live!.calls.includes("POST comment") || !/p9:pullRequest/.test(q)) return
    once = true
    // 회차가 GitHub 를 부를 수 있는 시간은 25초다
    mock.timers.tick(18_900)
  }
  w.live!.before = nth("PATCH issue", 1, () => edit(w, human))
  w.live!.after = (name) => ["PATCH issue", "read body"].includes(name) && mock.timers.tick(1_400)
  await rounds(started(fixture()), w)
  assert.ok(once)
  assert.deepEqual([patches(w), w.body], [2, human.replace("[ ]", "[x]")])
})

test("호출 장부의 잠금을 기다리는 사이 설정을 끄거나 첫 답을 지우면 시작한 쓰기도 보내지 않는다", async () => {
  const stops: [string, (f: ClaimFixture) => void][] = [
    ["설정 끔", (f) => writeFileSync(join(f.repo, ".orch", "config.json"), "{}")],
    ["첫 답을 지움", (f) => writeFileSync(CHECKS(f), JSON.stringify({ ...stored(f), start: undefined }))],
    ["이슈를 뺌", (f) => writeFileSync(CHECKS(f), JSON.stringify({ ...stored(f), start: { ...answered, except: [KEY] } }))],
  ]
  // 쓰기를 기록한 뒤 처음 잡는 장부 잠금이 그 쓰기의 것이다
  const writes: [string, (checks: Checks) => boolean, string[]][] = [
    ["맡음 댓글", (checks) => !!checks.claims[KEY], []],
    ["본문", (checks) => !!checks.records.length, ["POST comment"]],
  ]
  for (const [name, stop] of stops)
    for (const [what, sending, calls] of writes) {
      const f = started(fixture())
      const w = live()
      let once = false
      const { lock } = f
      f.lock = (file, fn, wait) => {
        if (!once && file.endsWith("refresh-github.com.json.lock") && sending(stored(f))) {
          once = true
          stop(f)
        }
        return lock(file, fn, wait)
      }
      await rounds(f, w)
      assert.ok(once)
      assert.deepEqual([w.live!.calls, w.body, stored(f).records], [calls, BODY, []], `${name} ${what}`)
    }
})

// ---- 우리가 되살린 개정과 체크를 뺀 때 ----

const DETAIL = BODY.replace("조건 하나", "조건 하나\n  - 더한 설명")

const detailed = () => {
  const w = live()
  w.live!.before = nth("PATCH issue", 1, () => edit(w, DETAIL))
  return w
}

test("사람이 설명만 더한 글을 체크 없이 되살렸으면 체크를 뺀 것으로 세지 않아 다음 회차가 다시 채운다", async () => {
  const w = detailed()
  const f = started(fixture())
  const first = await rounds(f, w)
  // 같은 회차의 목록에도 채울 조건으로 보인다
  assert.deepEqual([w.body, first!.rows[0].fill], [DETAIL, [{ text: "조건 하나", pr: 9 }]])
  const found = await rounds(f, w, 1, () => {}, false, LATER)
  assert.deepEqual([w.body, found!.rows[0].close], [DETAIL.replace("[ ]", "[x]"), false], found!.rows[0].reasons.join())
})

test("되살린 글을 보낸 직후 끊겨도 이어 받은 회차가 체크를 뺀 것으로 세지 않는다", async () => {
  const at = (await steps(detailed)).lastIndexOf("PATCH issue 뒤")
  const { w } = await killed(detailed, at)
  assert.equal(w.body, DETAIL.replace("[ ]", "[x]"))
})

test("되살린 뒤에 사람이 뺀 체크는 뺀 것으로 세어 다시 넣지 않는다", async () => {
  const w = live({ body: "- [ ] 하나\n- [ ] 둘", prs: { 9: { body: marked(["하나", "둘"]) } } })
  w.live!.before = nth("PATCH issue", 1, () => edit(w, "- [ ] 하나\n  - 더한 설명\n- [ ] 둘"))
  const f = started(fixture())
  await rounds(f, w)
  assert.equal(w.body, "- [ ] 하나\n  - 더한 설명\n- [x] 둘")
  await rounds(f, w, 2, (i) => i === 1 && edit(w, "- [ ] 하나\n  - 더한 설명\n- [ ] 둘"), false, LATER)
  assert.equal(w.body, "- [x] 하나\n  - 더한 설명\n- [ ] 둘")
})

test("되살린 기록이 없는 다른 컴퓨터는 사람이 체크를 뺀 것으로 보고 후보로 남긴다", async () => {
  const w = detailed()
  await rounds(started(fixture()), w)
  const found = await rounds(started(fixture()), w, 1, () => {}, false, LATER)
  assert.deepEqual([w.body, found!.rows[0].close, found!.rows[0].fill], [DETAIL, false, []])
  assert.match(found!.rows[0].reasons.join(), /체크를 뺀 뒤에 머지된 PR 이 아니다/)
})

// ---- 덮어쓰기 판정 ----

test("같은 본문의 개정이 둘이고 그 앞에 사람의 글이 있으면 어느 것이 우리 것인지 모른다고 본다", () => {
  const revision = (id: string, body: string) => ({ id, at: "2026-12-28T00:00:00Z", body })
  const base = revision("base", "바탕")
  const attempt = { after: "base", before: sha("바탕"), sent: sha("보낸 글") }
  const see = (...newer: { id: string; at: string; body: string }[]) => trace({ body: newer[0]?.body ?? "바탕", history: { total: newer.length + 1, edits: [...newer, base] } }, attempt)
  assert.equal(see().kind, "none")
  assert.deepEqual(see(revision("1", "보낸 글")), { kind: "ok", edit: "1" })
  assert.equal(see(revision("3", "보낸 글"), revision("2", "사람 글"), revision("1", "보낸 글")).kind, "unsure")
  // 체크를 뺐다가 다시 넣은 것이라 사라진 글이 없다
  assert.deepEqual(see(revision("3", "보낸 글"), revision("2", "바탕"), revision("1", "보낸 글")), { kind: "ok", edit: "1" })
  assert.equal(see(revision("2", "보낸 글"), revision("1", "사람 글")).kind, "over")
})

test("바탕 개정을 찾지 못하거나, 개정이 지워졌거나, 맨 앞이 지금 본문과 다르면 확인할 수 없다고 본다", () => {
  const at = "2026-12-28T00:00:00Z"
  const attempt = { after: "base", before: sha("바탕"), sent: sha("보낸 글") }
  const cases = [
    { body: "보낸 글", history: null },
    { body: "보낸 글", history: { total: 30, edits: [{ id: "1", at, body: "보낸 글" }] } },
    { body: "다른 글", history: { total: 1, edits: [{ id: "base", at, body: "바탕" }] } },
    {
      body: "보낸 글",
      history: {
        total: 3,
        edits: [
          { id: "2", at, body: "보낸 글" },
          { id: "1", at, body: null },
          { id: "base", at, body: "바탕" },
        ],
      },
    },
  ]
  for (const one of cases) assert.equal(trace(one, attempt).kind, "unsure")
})

test("고친 횟수가 20건이어서 우리 쓰기로 넘어도 덮은 글을 되살린다", async () => {
  const at = "2026-12-01T00:00:00Z"
  const edits = Array.from({ length: 20 }, (_, i) => ({ id: `old${i}`, at, body: i ? `옛 글 ${i}` : BODY }))
  const w = live({ edits })
  w.live!.before = nth("PATCH issue", 1, () => edit(w, BODY + "\n사람 글"))
  await run(w)
  assert.equal(w.body, DONE + "\n사람 글")
})

// ---- 쓰지 않아야 하는 경우 ----

const left: Partial<Checks> = {
  records: [
    {
      id: "chk-1",
      issue: KEY,
      url: ISSUE,
      state: "writing",
      at: "2026-12-27T00:00:00Z",
      marks: [{ text: "조건 하나", prs: [9] }],
      write: { after: null, before: sha(BODY), sent: sha(DONE), at: "2026-12-27T00:00:00Z", texts: ["조건 하나"], checked: true },
    },
  ],
  claims: { [KEY]: { token: "t1", url: ISSUE, comment: 5, at: "2026-12-27T00:00:00Z" } },
}

test("설정이 꺼졌거나, 읽지 못했거나, 첫 답이 없으면 끊긴 기록과 맡음 댓글이 있어도 GitHub 에 쓰지 않는다", async () => {
  const cases: [string, Options, Record<string, unknown> | string | null][] = [
    ["설정 끔", { config: {} }, { start: answered }],
    ["앞선 닫기의 설정만 켬", { config: { issues: { auto_close: true } } }, { start: answered }],
    ["머신 설정에만 켬", { config: {}, machine: ON }, { start: answered }],
    ["설정을 읽지 못함", { config: { issues: { close_by_conditions: "yes" } } }, { start: answered }],
    ["설정 파일이 깨짐", { config: "{" }, { start: answered }],
    ["첫 답이 없음", {}, { start: undefined }],
    ["사용자가 뺀 이슈", {}, { start: { ...answered, except: [KEY] } }],
    ["기록 파일이 없음", {}, null],
    ["기록 파일이 깨짐", {}, "{"],
    ["기록의 형식이 틀림", {}, { start: { at: 1 } }],
  ]
  for (const [name, options, file] of cases) {
    const f = fixture(options)
    if (typeof file === "string") writeFileSync(CHECKS(f), file)
    else if (file) started(f, { ...left, ...file })
    const w = live({ comments: [{ id: 5, ...claimMarker("jon890", ME, { short: "t1" }) }] })
    await rounds(f, w, 2)
    assert.deepEqual([w.live!.calls, w.body, w.comments.length], [[], BODY, 1], name)
  }
})

test("도는 사이 첫 답이 지워지면 본문을 보내지 않고, 지워진 답을 되살리지 않는다", async () => {
  const f = started(fixture())
  const w = live({}, { after: nth("POST comment", 1, () => writeFileSync(CHECKS(f), JSON.stringify({ ...stored(f), start: undefined }))) })
  await rounds(f, w)
  assert.deepEqual([w.live!.calls, w.body, stored(f).start], [["POST comment"], BODY, undefined])
})

test("q 가 부른 회차와 미리 보기는 체크하지 않는다", async () => {
  const w = live()
  await rounds(started(fixture()), w, 1, () => {}, true)
  assert.deepEqual(w.live!.calls, [])
})

test("머신 정책을 읽지 못하거나 쓸 권한이 없거나 보드를 읽지 못하면 체크하지 않는다", async () => {
  const cases: [Partial<World>, (f: ClaimFixture) => void][] = [
    [{}, (f) => writeFileSync(f.env.ORCH_MULTI_MAC_POLICY!, "{")],
    [{ permissions: { helper: "write" } }, () => {}],
    [{}, (f) => writeFileSync(join(f.repo, ".orch", "state", "issues.json"), "[")],
  ]
  for (const [extra, prepare] of cases) {
    const f = started(fixture())
    prepare(f)
    const w = live(extra)
    await rounds(f, w).catch(() => {})
    assert.deepEqual(w.live!.calls, [])
  }
})

// ---- 맡음 ----

test("맡은 쪽이 없으면 짧게 맡고 체크한 뒤 맡음 댓글을 지운다. 다음 회차는 다시 쓰지 않는다", async () => {
  const w = live()
  const { f, found, checks } = await run(w, {}, 3)
  assert.deepEqual(w.live!.calls, ["POST comment", "PATCH issue", "DELETE comment"])
  assert.deepEqual([w.body, w.comments, checks.claims], [DONE, [], {}])
  const [record] = checks.records
  assert.deepEqual([record.state, record.marks, record.write, record.edit], ["done", [{ text: "조건 하나", prs: [9] }], undefined, "edit1"])
  assert.deepEqual([found.rows[0].close, found.rows[0].fill], [false, []])
  assert.match(found.rows[0].reasons.join(), /댓글에 끝나지/)
  const summary = JSON.parse(readFileSync(join(f.repo, ".orch", "state", "refresh-summary.json"), "utf8"))
  assert.equal(summary.checked, 0)
})

test("체크한 회차의 요약에 체크한 조건 수를 적고, 체크만 했으면 메인을 깨우지 않는다", async () => {
  const w = live({ run: "run_main" })
  const { f } = await run(w)
  assert.equal(JSON.parse(readFileSync(join(f.repo, ".orch", "state", "refresh-summary.json"), "utf8")).checked, 1)
  assert.deepEqual(w.notices, [])
})

test("이 컴퓨터가 정식으로 맡은 이슈는 맡음 댓글을 더 달지 않고 그대로 둔다", async () => {
  const w = live({ comments: [{ id: 1, ...claimMarker("jon890", ME) }] })
  await run(w)
  assert.deepEqual([w.live!.calls, w.comments.length, w.body], [["PATCH issue"], 1, DONE])
})

test("다른 컴퓨터가 거의 동시에 먼저 맡았으면 자기 댓글만 지우고 본문을 고치지 않는다", async () => {
  const w = live({}, {})
  w.live!.before = nth("POST comment", 1, () => void w.comments.push({ id: 50, ...claimMarker("jon890", PEER) }))
  const { checks } = await run(w)
  assert.deepEqual([w.live!.calls, w.body, w.comments.map((c) => c.id), checks.claims], [["POST comment", "DELETE comment"], BODY, [50], {}])
})

test("두 컴퓨터가 차례로 같은 이슈를 처리해도 체크는 한 번이고 맡음 댓글이 남지 않는다", async () => {
  const w = live()
  await rounds(started(fixture()), w)
  const other = started(fixture())
  const policy = JSON.parse(readFileSync(other.env.ORCH_MULTI_MAC_POLICY!, "utf8"))
  writeFileSync(other.env.ORCH_MULTI_MAC_POLICY!, JSON.stringify({ ...policy, self: { id: "env-other", name: "다른 맥" } }))
  await rounds(other, w)
  assert.deepEqual([patches(w), w.body, w.comments], [1, DONE, []])
})

test("고치는 사이 같은 컴퓨터가 정식으로 맡은 댓글은 지우지 않는다", async () => {
  const w = live()
  w.live!.after = nth("PATCH issue", 1, () => void (w.comments[0].body = claimMarker("jon890", ME).body))
  const { checks } = await run(w, {}, 2)
  assert.deepEqual([w.comments.length, w.live!.calls.includes("DELETE comment"), checks.claims], [1, false, {}])
})

test("다른 인스턴스가 맡은 이슈는 고치지 않고 등록한 상대에게 한 번만 알린다", async () => {
  const f = started(fixture())
  const w = live({ comments: [{ id: 1, ...claimMarker("jon890", PEER) }] })
  await rounds(f, w, 2, () => writeFileSync(repoConfigPath(f.repo), JSON.stringify(REPO_CONFIG)))
  assert.deepEqual([w.live!.calls, w.body], [[], BODY])
  assert.deepEqual(w.notices, [`${KEY} 완료 근거를 다음 보드 새로 고침에서 확인한다.`])
})

test("이 컴퓨터가 넣은 체크의 근거 PR 이 되돌려지면 체크는 두고 기록 번호와 함께 후보로 남긴다", async () => {
  const w = live()
  const f = started(fixture())
  const found = await rounds(f, w, 2, (i) => i === 2 && (w.prs[9].revertedBy = [10]))
  const [row] = found!.rows
  assert.deepEqual([w.body, row.close], [DONE, false])
  assert.ok(row.reasons.some((one) => one.includes(`orch board conditions undo ${stored(f).records[0].id}`)))
})

test("사람이 뺐다가 다시 넣은 체크는 옛 기록의 PR 로 판정하지 않고 되돌리기를 안내하지 않는다", async () => {
  // PR 11 이 되돌려졌으면 기록의 PR 9 가 그대로여도 닫을 이슈가 아니다. PR 9 가 되돌려져도 사람의 체크에 undo 를 권하지 않는다
  for (const undone of [11, 9]) {
    const w = live()
    // 되돌림을 도중에 안 회차와, 처음부터 알고 시작한 다음 회차가 같은 답을 낸다
    const found = await rounds(started(fixture()), w, 3, (i) => {
      if (i !== 2) return
      edit(w, BODY)
      w.prs[11] = {}
      edit(w, DONE)
      w.prs[undone].revertedBy = [12]
    })
    const [row] = found!.rows
    assert.equal(row.close, false)
    assert.ok(row.reasons.includes(`이미 체크한 조건의 근거가 되돌려졌을 수 있다: PR #${undone}`), row.reasons.join())
    assert.ok(!row.reasons.join().includes("conditions undo"))
  }
})

test("알림으로 끝난 기록이어도 사람이 뺐다가 다시 넣은 체크면 그 기록의 PR 을 근거로 쓰지 않는다", async () => {
  const w = live()
  w.live!.before = nth("PATCH issue", 1, () => edit(w, BODY + "\n사람 글"))
  w.live!.after = nth("PATCH issue", 1, () => edit(w, DONE + "\n또 저장한 글"))
  const f = started(fixture())
  const found = await rounds(f, w, 2, (i) => {
    if (i !== 2) return
    assert.ok(stored(f).records[0].alert)
    edit(w, BODY)
    edit(w, DONE)
    w.prs[11] = { revertedBy: [12] }
  })
  assert.equal(found!.rows[0].close, false)
  assert.match(found!.rows[0].reasons.join(), /이미 체크한 조건의 근거가 되돌려졌을 수 있다: PR #11/)
})

test("체크를 넣은 바로 그 회차에도 넣은 체크를 우리 것으로 알아보고 다른 되돌려진 PR 때문에 의심하지 않는다", async () => {
  const w = live({ body: "- [ ] 하나", prs: { 8: { revertedBy: [10] }, 9: { body: marked(["하나"]) } } })
  const { found } = await run(w)
  assert.deepEqual([w.body, found.rows[0].reasons], ["- [x] 하나", ["댓글에 끝나지 않은 할 일이 있다"]], found.rows[0].reasons.join())
})

test("편집이 20건을 넘어도 우리 개정이 보이면 기록의 PR 을 믿고, 보이지 않으면 되돌려진 PR 을 의심한다", async () => {
  const body = "- [ ] 하나"
  for (const [more, close] of [
    [3, true],
    [20, false],
  ] as const) {
    const w = live({ body, prs: { 8: { revertedBy: [10] }, 9: { body: marked(["하나"]) } } })
    const found = await rounds(started(fixture()), w, 2, (i) => {
      if (i !== 2) return
      for (let n = 1; n <= more; n++) edit(w, `- [x] 하나\n\n글 ${n}`)
      w.total = 30
    })
    assert.equal(found!.rows[0].reasons.filter((reason) => !reason.includes("댓글에 끝나지")).length === 0, close, found!.rows[0].reasons.join())
  }
})

test("한 PR 이 채운 조건 여럿은 한 번에 체크한다", async () => {
  const body = "- [ ] 하나\n- [ ] 둘\n- [ ] 셋"
  const w = live({ body, prs: { 9: { body: marked(["하나", "셋"]) } } })
  await run(w)
  assert.deepEqual([w.body, patches(w)], ["- [x] 하나\n- [ ] 둘\n- [x] 셋", 1])
})

test("조회에 쓸 시간이 10초보다 적게 남으면 이슈를 고치기 시작하지 않는다", async () => {
  const w = live()
  let once = false
  w.onAnswer = (_, q) => {
    if (once || !q.includes("issues(")) return
    once = true
    mock.timers.tick(16_000)
  }
  await run(w)
  assert.deepEqual(w.live!.calls, [])
})

test("한 회차는 이슈를 세 개까지만 고치려 하고, 오래전에 시도한 이슈부터 본다", async () => {
  const f = started(fixture())
  const keys = ["a", "b", "c", "d", "e"].map((name, i) => `jon890/${name}#${i + 1}`)
  const seen: string[] = []
  const saved = { rows: [], facts: [], tried: { [keys[0]]: { at: 2, hold: "앞 이유" }, [keys[1]]: { at: 1, hold: "앞 이유" } } }
  const found = {
    ready: () => keys,
    judge: async (key: string) => {
      seen.push(key)
      throw new Error("읽지 못했다")
    },
  }
  await within(f, live(), async () => {
    const work = { repo: f.repo, slug: "jon890/fos-skills", budget: {}, canWrite: async () => true, deadline: Date.now() + 20_000, allowed: () => true }
    await applyChecks({ work, data: stored(f), saved, run: null, checked: 0, lines: [], touched: new Set() } as any, found as any)
  })
  assert.deepEqual(seen, [keys[2], keys[3], keys[4]])
})

test("체크부터 닫기까지 호출 앞뒤에서 끊겨도 완료 댓글과 닫기를 되풀이하지 않는다", async () => {
  const make = () => live({ pendingTask: false })
  const points = await steps(make)
  assert.ok(points.includes("PATCH closed 뒤"))
  for (const [i, name] of points.entries()) {
    const { w, checks } = await killed(make, i)
    const label = i + " " + name
    // 보내기 직전에 끊기면 응답 유실과 구분할 수 없어 새 댓글을 달지 않는다
    if (i === points.lastIndexOf("POST comment 앞")) {
      assert.deepEqual([!!w.closed, w.comments.length], [false, 0], label)
      continue
    }
    assert.deepEqual([w.closed, w.comments.length, w.live!.calls.filter((one) => one === "PATCH closed").length], [true, 1, 1], label)
    const record = checks.records.find((r) => r.close?.closed)!
    assert.ok(record, label)
    assert.match(w.comments[0].body, new RegExp("undo " + record.id))
    assert.match(w.comments[0].body, /조건 하나: #9/)
  }
})

test("완료 댓글을 단 뒤 본문이나 댓글이 달라지면 닫지 않고 완료 댓글을 고친다", async () => {
  for (const kind of ["본문", "댓글", "근거"]) {
    const w = live({ pendingTask: false })
    w.live!.after = nth("POST comment", 2, () => {
      if (kind === "본문") edit(w, w.body + "\n수정")
      else if (kind === "댓글") w.comments.push({ id: 200, login: "helper", body: "더 할 일이 있다" })
      else w.prs[9].revertedBy = [10]
    })
    await run(w)
    assert.ok(!w.closed, kind)
    assert.match(w.comments[0].body, /닫지 않았/, kind)
  }
})

test("직접 다시 열면 남은 체크마다 새 근거를 확인한 뒤에만 다시 닫는다", async () => {
  const w = live({ pendingTask: false })
  const f = started(fixture())
  await rounds(f, w, 3, (i) => {
    if (i === 2) {
      assert.ok(w.closed)
      w.closed = false
      w.reopened = "2026-12-28T00:30:00Z"
      w.prs[10] = { body: marked(), mergedAt: "2026-12-28T00:40:00Z" }
    }
    if (i === 3) {
      assert.equal(w.closed, false)
      w.prs[11] = { body: marked(["조건 둘"]), mergedAt: "2026-12-28T01:40:00Z" }
    }
  })
  assert.equal(w.closed, true)
  assert.equal(w.comments.length, 2)
})

test("첫 답 일주일 뒤 사람이 직접 연 이슈를 한 번만 보고한다", async () => {
  const f = started(fixture())
  const w = live({ pendingTask: false, run: "run_main" })
  await rounds(f, w)
  w.closed = false
  w.reopened = "2026-12-28T01:00:00Z"
  await rounds(f, w, 2, () => {}, false, LATER + 7 * 86400000)
  const reports = w.notices.filter((line) => line.includes("첫 주 결과"))
  assert.equal(reports.length, 1)
  assert.match(reports[0], /닫은 이슈 1건, 되돌린 이슈 0건, 사람이 다시 연 이슈 1건/)
})

test("체크가 이미 찼어도 진행 중인 연결이나 다른 작성자, 다른 쪽의 맡음이 있으면 쓰지 않는다", async () => {
  for (const kind of ["진행 중", "다른 작성자", "다른 맡음", "남은 조건", "제외", "첫 답 없음", "설정 끔", "설정 오류"]) {
    const w = live({ pendingTask: false, body: kind === "남은 조건" ? DONE + "\n- [ ] 남음" : DONE })
    if (kind === "다른 작성자")
      w.onAnswer = (page, q) => {
        if (q.includes("issue(number:7){state")) page.data.repository.issue.viewerDidAuthor = false
      }
    if (kind === "다른 맡음") w.comments.push({ id: 1, ...claimMarker("jon890", PEER) })
    const f = fixture(kind === "진행 중" ? { item: { status: "doing" }, record: {} } : kind === "설정 끔" ? { config: {} } : kind === "설정 오류" ? { config: "{" } : {})
    if (kind !== "첫 답 없음") started(f, kind === "제외" ? { start: { ...answered, except: [KEY] } } : {})
    await rounds(f, w)
    assert.deepEqual(w.live!.calls, [], kind)
  }
})

test("체크가 모두 찬 이슈는 체크를 쓰지 않고 닫고 회차 요약에 센다", async () => {
  const w = live({ pendingTask: false, body: DONE })
  const { f, checks } = await run(w)
  assert.equal(w.closed, true)
  assert.deepEqual(checks.records[0].marks, [])
  const summary = JSON.parse(readFileSync(join(f.repo, ".orch", "state", "refresh-summary.json"), "utf8"))
  assert.deepEqual([summary.closed, summary.checked], [1, 0])
})

test("완료 댓글을 단 뒤 끊기고 사람이 조건을 더하면 다음 회차가 닫지 않았다고 고친다", async () => {
  const make = () => live({ pendingTask: false })
  const at = (await steps(make)).lastIndexOf("POST comment 뒤")
  const { w, checks } = await killed(make, at, (w) => edit(w, w.body + "\n- [ ] 새 할 일"))
  assert.ok(!w.closed)
  assert.match(w.comments[0].body, /닫지 않았/)
  assert.ok(checks.records[0].close?.cancelled)
})

test("끝내지 못한 이슈를 읽지 못해도 다른 이슈의 목록을 만든다", async () => {
  const w = live({ pendingTask: false })
  const f = started(fixture(), {
    records: [
      {
        id: "early",
        issue: KEY.replace("#7", "#8"),
        url: ISSUE.replace("/7", "/8"),
        state: "done",
        at: new Date().toISOString(),
        marks: [],
        close: { token: "token", login: w.viewer, reopened: null, snapshot: "before", body: "완료", comment: 10, sent: true },
      },
    ],
  })
  const result = await rounds(f, w)
  assert.equal(result?.error, undefined)
  assert.equal(w.closed, true)
})

test("완료 댓글을 단 뒤 근거 PR 의 고친 시각만 달라지면 닫는다", async () => {
  const w = live({ pendingTask: false })
  w.live!.after = nth("POST comment", 2, () => {
    w.prs[9].updated = "2"
  })
  await run(w)
  assert.equal(w.closed, true)
})

test("다시 연 기록이 최신순이어도 마지막으로 연 뒤에 머지한 PR 이 없으면 닫지 않는다", async () => {
  const w = live({
    pendingTask: false,
    body: BODY.split("\n- [x]")[0],
    reopened: "2026-12-21T00:00:00Z",
    prs: { 9: { body: marked(), mergedAt: "2026-12-25T00:00:00Z" } },
    onAnswer(page) {
      const repo = page.data.repository
      for (const issue of repo?.issues?.nodes ?? [repo?.issue]) {
        if (!issue?.timelineItems) continue
        issue.timelineItems.totalCount++
        issue.timelineItems.nodes.unshift({ __typename: "ReopenedEvent", createdAt: "2026-12-27T00:00:00Z" })
      }
    },
  })
  await run(w)
  assert.ok(!w.closed)
})
