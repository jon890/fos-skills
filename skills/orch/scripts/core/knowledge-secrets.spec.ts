// 지식 후보에 적는 글의 비밀값 꼴과 이메일 주소 판정(core/knowledge-secrets.ts)을 본다(스펙 REQ4).
import assert from "node:assert/strict"
import { test } from "node:test"
import { textProblems } from "./knowledge-public.ts"
import { findSecret } from "./knowledge-secrets.ts"

test("꼴마다 걸리는 글은 그 꼴 이름을 낸다", () => {
  const cases: Array<[string, string]> = [
    ["담당 주소는 ops-team@example.com 이다", "email"],
    [`토큰 ghp_${"a".repeat(36)} 를 쓴다`, "github-token"],
    [`github_pat_${"A1_".repeat(10)}`, "github-token"],
    ["xoxb-1234567890-abcdef", "slack-token"],
    ["AKIAABCDEFGHIJKLMNOP 키", "aws-access-key"],
    ["-----BEGIN OPENSSH PRIVATE KEY-----", "private-key"],
    ["eyJhbGciOi.eyJzdWIiOi.c2lnbmF0dXJl", "jwt"],
    [`sk-${"x".repeat(24)}`, "api-key"],
    ["password=hunter2", "password"],
    ["DB 비밀번호: abc123", "password"],
    ["token : abc", "password"],
    ["암호:값", "password"],
    [`ghu_${"a".repeat(36)}`, "github-token"],
    [`ghr_${"a".repeat(36)}`, "github-token"],
    ['{"password": "hunter2"}', "password"],
    ['{"db_password":"hunter2","port":5432}', "password"],
    ["{'secret' : 'abc'}", "password"],
    ['"비밀번호": "abc123"', "password"],
    ['curl -d "{\\"password\\":\\"hunter2\\"}"', "password"],
    ['{"secret": {"password": "hunter2"}}', "password"],
    ['{"token": ["abc"]}', "password"],
  ]
  for (const [text, name] of cases) assert.equal(findSecret(text), name, text)
})

test("이메일 꼴이 아닌 @ 와 평범한 token 낱말은 걸리지 않는다", () => {
  for (const text of ["@types/node 를 올린다", "리뷰는 @운영 담당 에게 묻는다", "token 을 새로 받아야 한다", "비밀번호 정책은 보안 담당이 정한다", "task-35 는 sk-로 시작하지 않는다"]) {
    assert.equal(findSecret(text), null, text)
  }
})

test("비밀값이 없는 JSON 과 CI 로그의 따옴표 친 낱말은 걸리지 않는다", () => {
  for (const text of [
    '{"password": "", "token": null, "secret": false}',
    '{"token": undefined, "secret": None}',
    '{"secret": {"type": "string"}}',
    '"{\\"password\\": \\"\\"}"',
    '{"max_tokens": 4096, "tokenizer": "bpe"}',
    "error TS2339: Property 'token' does not exist on type 'Config'.",
    "error TS2741: Property 'password' is missing in type '{ id: string }'",
    'SyntaxError: Unexpected token \'}\', "{"a":}" is not valid JSON',
    '설정 화면의 "secret" 칸은 비워 둔다',
    // CI 로그는 여러 줄을 한 번에 검사한다(ci/ci-log.ts)
    "FAIL auth.spec.ts\n  expected: 'token'\n  received: 'session'\n1 test failed",
  ]) {
    assert.equal(findSecret(text), null, text)
    // 공개 문서 검사도 같은 함수를 쓴다
    assert.equal(
      textProblems(text).some((problem) => problem.startsWith("비밀값 꼴")),
      false,
      text,
    )
  }
})
