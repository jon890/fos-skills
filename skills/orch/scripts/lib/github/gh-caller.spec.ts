import assert from "node:assert/strict"
import { readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import { automaticCaller, callerName, GH_CALLER_ENV, GH_CALLERS, ghCaller, leaveAutomatic, noteGhPoll, noteGhRead, withGhCaller, withGhPolling } from "./gh-caller.ts"

test("caller 이름은 단계 이름, 환경 변수, 스크립트 파일 이름 차례로 고른다", () => {
  assert.equal(callerName("loop readOpenPrs", "queue merge", "/x/merge_queue.ts"), "loop readOpenPrs")
  assert.equal(callerName(undefined, "queue merge", "/x/merge_queue.ts"), "queue merge")
  assert.equal(callerName(undefined, undefined, "/x/merge_queue.ts"), "merge_queue")
  assert.equal(callerName(undefined, undefined, undefined), "unknown")
})

test("단계 안의 호출은 그 단계 이름이고, 단계가 끝나면 자식에게 넘길 환경 변수도 되돌린다", async () => {
  const saved = process.env[GH_CALLER_ENV]
  process.env[GH_CALLER_ENV] = "loop"
  try {
    assert.equal(
      withGhCaller("loop prs", () => [ghCaller(), process.env[GH_CALLER_ENV]].join("|")),
      "loop prs|loop prs",
    )
    assert.equal(ghCaller(), "loop")
    const inner = await withGhCaller("loop board", async () => {
      await new Promise((resolve) => setTimeout(resolve, 1))
      return ghCaller()
    })
    assert.equal(inner, "loop board")
    assert.equal(process.env[GH_CALLER_ENV], "loop")
    assert.throws(
      () =>
        withGhCaller("loop broken", () => {
          throw new Error("boom")
        }),
      /boom/,
    )
    assert.equal(process.env[GH_CALLER_ENV], "loop")
  } finally {
    if (saved === undefined) delete process.env[GH_CALLER_ENV]
    else process.env[GH_CALLER_ENV] = saved
  }
})

// 자동 조회로 분류하지 않은 이름은 다른 서비스의 GitHub 몫을 남기지 않는다. 새 단계가 빠지면 여기서 안다
test("루프의 단계, 이름을 정해 감싼 조회, 머지의 진입점은 모두 자동인지 아닌지가 정해져 있다", () => {
  const scripts = fileURLToPath(new URL("../..", import.meta.url))
  const sources = readdirSync(scripts, { recursive: true, encoding: "utf8" }).filter((file) => file.endsWith(".ts") && !file.endsWith(".spec.ts"))
  const names = new Map<string, string>()
  for (const file of sources) {
    const text = readFileSync(join(scripts, file), "utf8")
    for (const [, name] of text.matchAll(/\b(?:withGhCaller|withGhPolling|leaveAutomatic)\("([^"]+)"/g)) names.set(name, file)
    if (file === join("loop", "orch-loop.ts")) for (const [, name] of text.matchAll(/\bstep\("([^"]+)"/g)) names.set(`loop ${name}`, file)
  }
  assert.ok(names.size > 40, `이름을 ${names.size}개만 찾았다`)
  const missing = [...names].filter(([name]) => !Object.hasOwn(GH_CALLERS, name)).map(([name, file]) => `${name}(${file})`)
  assert.deepEqual(missing, [], "lib/github/gh-caller.ts 의 GH_CALLERS 에 automatic 이나 direct 로 적는다")
  // 없어진 단계의 이름을 남기지 않는다
  const steps = Object.keys(GH_CALLERS).filter((name) => /^loop [a-z]+[A-Z]/.test(name))
  assert.deepEqual(
    steps.filter((name) => !names.has(name)),
    [],
  )
})

test("루프가 띄운 머지의 진입점은 자동 조회에서 빠지고, 사람이 부른 이름은 그대로다", () => {
  const saved = process.env[GH_CALLER_ENV]
  try {
    process.env[GH_CALLER_ENV] = "loop runAutoMerge"
    assert.ok(automaticCaller(ghCaller()))
    leaveAutomatic("queue merge")
    assert.equal(ghCaller(), "queue merge")
    assert.equal(automaticCaller(ghCaller()), false)
    process.env[GH_CALLER_ENV] = "queue reserve"
    leaveAutomatic("queue merge")
    assert.equal(ghCaller(), "queue reserve")
  } finally {
    if (saved === undefined) delete process.env[GH_CALLER_ENV]
    else process.env[GH_CALLER_ENV] = saved
  }
})

test("기다리며 되풀이하는 확인은 첫 확인과 기다릴 것이 없어진 바로 다음 확인만 부른 곳의 이름이고, 나머지는 자동 조회다", async () => {
  await withGhCaller("queue run", () =>
    withGhPolling("queue wait", async () => {
      assert.equal(ghCaller(), "queue run")
      // 첫 확인을 읽지 못해 다시 읽는 것은 아직 첫 확인이다
      noteGhPoll()
      assert.equal(ghCaller(), "queue run")
      noteGhRead(false)
      noteGhPoll()
      await Promise.resolve()
      assert.equal(ghCaller(), "queue wait")
      assert.ok(automaticCaller(ghCaller()))
      noteGhRead(true)
      noteGhPoll()
      assert.equal(ghCaller(), "queue run")
      // 끝난 줄 알았는데 필수 체크가 더 붙기를 기다리면 다시 자동 조회다
      noteGhRead(true)
      noteGhPoll()
      assert.equal(ghCaller(), "queue wait")
    }),
  )
  noteGhPoll()
  assert.equal(
    withGhCaller("queue run", () => ghCaller()),
    "queue run",
  )
})
