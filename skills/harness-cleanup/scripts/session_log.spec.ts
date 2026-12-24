// redact 가 JSON 으로 적힌 비밀값을 가리지 못하던 결함의 회귀 테스트. 도구 호출의 입력은 늘 JSON 으로 발췌에 들어간다.

import assert from "node:assert/strict"
import { test } from "node:test"
import { redact } from "./session_log.ts"

test("JSON 키의 비밀값을 가린다", () => {
  assert.equal(redact('login {"password": "hunter2", "note": "ok"}'), 'login {"[가림] "note": "ok"}')
  assert.equal(redact('{"api_key":"zzzz-1234"}'), '{"[가림]')
  assert.equal(redact("{'token': 'abcd'}"), "{'[가림]")
  assert.equal(redact('{"command": "curl -d {\\"secret\\": \\"s3cr3t\\"} x"}'), '{"command": "curl -d {\\"[가림] x"}')
})

test("따옴표 안에 공백이 있는 비밀값은 끝까지 가린다", () => {
  assert.equal(redact('{"password": "my pass phrase", "note": "ok"}'), '{"[가림] "note": "ok"}')
  assert.equal(redact('password="my pass phrase" next'), "[가림] next")
})

test("비밀값이 아닌 글은 그대로 둔다", () => {
  for (const text of ['{"max_tokens": 5}', '"token" 을 쓴다', "password 를 바꾼다"]) assert.equal(redact(text), text)
})

test("이스케이프된 따옴표와 작은따옴표로 감싼 값도 닫는 따옴표까지 가린다", () => {
  assert.equal(redact(JSON.stringify({ command: 'PASSWORD="my pass phrase" run' })), '{"command":"[가림] run"}')
  assert.equal(redact(JSON.stringify({ command: "PASSWORD='my pass phrase' run" })), '{"command":"[가림] run"}')
  assert.equal(redact(JSON.stringify({ body: JSON.stringify({ secret: "a b c", note: "ok" }) })), '{"body":"{\\"[가림]')
  assert.equal(redact(String.raw`password="my \"pass\" phrase" next`), "[가림] next")
})

test("발췌를 자르면서 닫는 따옴표가 없어진 값은 줄 끝까지 가린다", () => {
  assert.equal(redact('{"command": "PASSWORD=\\"my pass phr\n다음 줄'), '{"command": "[가림]\n다음 줄')
})
