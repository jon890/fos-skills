// 지식 후보에 적는 글의 비밀값 꼴과 이메일 주소 판정(core/knowledge-secrets.ts)을 본다(스펙 REQ4).
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { findSecret } from '../scripts/core/knowledge-secrets.ts'

test('꼴마다 걸리는 글은 그 꼴 이름을 낸다', () => {
  const cases: Array<[string, string]> = [
    ['담당 주소는 ops-team@example.com 이다', 'email'],
    [`토큰 ghp_${'a'.repeat(36)} 를 쓴다`, 'github-token'],
    [`github_pat_${'A1_'.repeat(10)}`, 'github-token'],
    ['xoxb-1234567890-abcdef', 'slack-token'],
    ['AKIAABCDEFGHIJKLMNOP 키', 'aws-access-key'],
    ['-----BEGIN OPENSSH PRIVATE KEY-----', 'private-key'],
    ['eyJhbGciOi.eyJzdWIiOi.c2lnbmF0dXJl', 'jwt'],
    [`sk-${'x'.repeat(24)}`, 'api-key'],
    ['password=hunter2', 'password'],
    ['DB 비밀번호: abc123', 'password'],
    ['token : abc', 'password'],
    ['암호:값', 'password'],
  ]
  for (const [text, name] of cases) assert.equal(findSecret(text), name, text)
})

test('이메일 꼴이 아닌 @ 와 평범한 token 낱말은 걸리지 않는다', () => {
  for (const text of ['@types/node 를 올린다', '리뷰는 @운영 담당 에게 묻는다', 'token 을 새로 받아야 한다', '비밀번호 정책은 보안 담당이 정한다', 'task-35 는 sk-로 시작하지 않는다']) {
    assert.equal(findSecret(text), null, text)
  }
})
