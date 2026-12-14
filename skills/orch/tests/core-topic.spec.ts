// 공부 후보와 지식 후보가 함께 쓰는 같은 주제 판정(core/topic.ts)을 본다.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { normTopic, sameTopic } from '../scripts/core/topic.ts'
import { sameTopic as studySameTopic } from '../scripts/lib/records/study.ts'

test('빈칸, 대소문자, 한글 정규화 차이만 다른 주제는 같은 주제다', () => {
  assert.ok(sameTopic('배포 서버  DNS', ' 배포 서버 dns'))
  assert.ok(sameTopic('한글'.normalize('NFD'), '한글'))
  assert.equal(sameTopic('a', 'b'), false)
  assert.equal(normTopic(' A  b '), 'a b')
})

test('공부 후보 모듈은 같은 판정 함수를 다시 내보낸다', () => {
  assert.equal(studySameTopic, sameTopic)
})
