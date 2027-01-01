import assert from "node:assert/strict"
import { test } from "node:test"
import { quiet, isolated, changeUsage, firstUsage, validUsage, usageHold, authorize, requestKey, type TempRequest } from "./temp-lifecycle.ts"

const request: TempRequest = { task: "t", dispatch: "d", session: "s", purpose: "copy", request: "1" }
const owner = { ...request, instance: "local", recipient: "review", until: "verify-end" }

test("실행 기록이 없거나 작업, 세션, 용도, 요청 번호가 다르면 발급하지 않는다", () => {
  assert.deepEqual(authorize(request, owner), owner)
  assert.throws(() => authorize(request, null))
  for (const key of Object.keys(request)) assert.throws(() => authorize({ ...request, [key]: "other" }, owner))
  for (const key of Object.keys(owner)) assert.throws(() => authorize(request, { ...owner, [key]: " " }))
})

test("요청 번호는 작업과 용도 안에서 구분하고 세션 변경으로 재발급하지 않는다", () => {
  const key = requestKey(request)
  assert.equal(requestKey({ ...request, session: "s2" }), key)
  for (const change of [{ task: "t2" }, { purpose: "home" as const }, { request: "2" }]) assert.notEqual(requestKey({ ...request, ...change }), key)
})

test("다른 세션의 반납과 끝난 번호의 재사용을 막고 늦은 중복 반납은 새 사용을 유지한다", () => {
  const initial = firstUsage("one")
  const release = { key: "first", session: "one", kind: "release" as const }
  assert.throws(() => changeUsage(initial, { ...release, session: "two" }, true))
  assert.equal(changeUsage(initial, release, false), initial)
  const ended = changeUsage(initial, release, true)
  assert.equal(usageHold(ended), null)
  assert.throws(() => changeUsage(ended, { ...release, kind: "use" }, false))
  const again = changeUsage(ended, { ...release, key: "next", kind: "use" }, false)
  assert.equal(changeUsage(again, release, true), again)
  assert.ok(usageHold(again))
  assert.ok(validUsage(again, "one"))
  assert.ok(!validUsage({ ...again, generation: 1 }, "one"))
  assert.ok(!validUsage({ ...again, uses: [again.uses[0], again.uses[0]] }, "one"))
})

test("서비스 중지와 그룹 소멸 또는 자식 종료를 함께 확인하며 모순된 관측은 거부한다", () => {
  const state = {
    systemService: true,
    dedicatedAccount: true,
    privateDisk: true,
    protectedRegistry: true,
    noOtherWriters: true,
    confined: true,
    entryBlocked: true,
    restartBlocked: true,
    serviceStopped: true,
    group: "present" as const,
    events: "populated 0\nfrozen 0\n",
  }
  assert.ok(quiet(state))
  for (const key of Object.keys(state)) assert.equal(quiet({ ...state, [key]: false }), false, key)
  for (const events of ["", "populated 1", "populated 0\npopulated 1", "populated 0\nx", "populated 00"]) assert.equal(quiet({ ...state, events }), false)
  assert.equal(quiet({ ...state, group: "removed" }), false)
  assert.ok(quiet({ ...state, group: "removed", events: undefined }))
  assert.equal(isolated(null), false)
})
