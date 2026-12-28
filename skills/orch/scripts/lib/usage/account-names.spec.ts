// 대시보드 한도 카드의 계정 이름. `orca account list` 의 응답을 이름으로 바꾸는 규칙과 다시 읽는 때를 본다. 실제 orca 는 부르지 않는다.
import assert from "node:assert/strict"
import { test } from "node:test"
import { accountKey, createAccountNameReader, namesOf } from "./account-names.ts"

const list = (...accounts: Array<Record<string, string>>) => ({ accounts, activeAccountId: null })

test("이메일의 앞부분을 이름으로 쓰고, 개인 조직이 아니면 조직 이름을 붙인다", () => {
  const names = namesOf(
    list({ id: "id-1", email: "first@example.com", organizationName: "first@example.com's Organization" }, { id: "id-2", email: "second@example.com", organizationName: "Example Team" }),
    "claude",
  )
  assert.equal(names.get(accountKey("claude", "id-1")), "first")
  assert.equal(names.get(accountKey("claude", "id-2")), "second (Example Team)")
})

test("이름이 같은 계정이 둘이면 id 앞자리를 붙여 구분한다", () => {
  const names = namesOf(list({ id: "aaaaaaaa-1", email: "same@example.com" }, { id: "bbbbbbbb-2", email: "same@example.com" }), "codex")
  assert.deepEqual([...names.values()], ["same · aaaaaaaa", "same · bbbbbbbb"])
})

test("모양이 다른 응답이면 이름 없이 돌려준다", () => {
  for (const data of [null, {}, { accounts: "x" }]) assert.equal(namesOf(data, "claude").size, 0)
})

test("동시에 물으면 한 번만 읽고 10분 뒤에 다시 읽으며, 읽지 못하면 앞서 읽은 이름을 둔다", async () => {
  const calls: string[] = []
  let failing = false
  const read = createAccountNameReader(async (provider) => {
    calls.push(provider)
    return failing ? null : new Map([[accountKey(provider, "id"), provider]])
  })
  await Promise.all([read(0), read(0)])
  assert.deepEqual(calls, ["claude", "codex"])
  await read(9 * 60_000)
  assert.equal(calls.length, 2)
  failing = true
  const names = await read(11 * 60_000)
  assert.equal(calls.length, 4)
  assert.equal(names.get(accountKey("claude", "id")), "claude")
  await read(11 * 60_000 + 30_000)
  assert.equal(calls.length, 4, "읽지 못한 뒤에는 1분 동안 다시 묻지 않는다")
  await read(12 * 60_000 + 1)
  assert.equal(calls.length, 6)
})
