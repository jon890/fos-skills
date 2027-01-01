import assert from "node:assert/strict"
import { test } from "node:test"
import { authorize, requestKey, type TempRequest } from "./temp-lifecycle.ts"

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
