// core/bot-prs.ts 의 봇 PR 판정(규칙 읽기, 맞춤, 넣을 시각, 큐 로그의 보류 이유)을 본다. 파일과 프로세스에는 닿지 않는다.

import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { botPrRules, dueBotPrs, heldReason, matchesRule } from '../scripts/core/bot-prs.ts'
import { ConfigError } from '../scripts/core/config.ts'

const NOW = Date.parse('2026-12-11T12:00:00Z')

function row(number: number, extra: Partial<{ author: string; branch: string; draft: boolean; createdAt: string }> = {}) {
  return { number, author: 'app/release-bot', branch: 'release-please--main', draft: false, createdAt: '2026-12-11T10:00:00Z', ...extra }
}

describe('queue.bot_prs 읽기', () => {
  test('설정이 없으면 규칙이 없고, after_min 을 빼면 60분이다', () => {
    assert.deepEqual(botPrRules({}), [])
    const [rule] = botPrRules({ queue: { bot_prs: [{ author: 'release-bot[bot]', head: 'release-*' }] } })
    assert.equal(rule.author, 'release-bot')
    assert.equal(rule.afterMin, 60)
  })

  test('빈 목록, 빈 작성자, 음수 after_min, 모르는 키는 설정 오류로 막는다', () => {
    for (const bad of [[], [{ author: '', head: 'x' }], [{ author: 'a', head: 'x', after_min: -1 }], [{ author: 'a', head: 'x', branch: 'y' }]]) {
      assert.throws(() => botPrRules({ queue: { bot_prs: bad } }), ConfigError, JSON.stringify(bad))
    }
  })
})

describe('규칙 맞춤과 넣을 PR 고르기', () => {
  const rules = botPrRules({ queue: { bot_prs: [{ author: 'release-bot', head: 'release-please--*', after_min: 60 }] } })

  test('작성자의 app/ 와 [bot] 표기 차이는 같은 봇으로 보고, 브랜치는 * 자리만 아무 글자로 맞춘다', () => {
    assert.equal(matchesRule(row(1), rules[0]), true)
    assert.equal(matchesRule(row(1, { author: 'release-bot[bot]' }), rules[0]), true)
    assert.equal(matchesRule(row(1, { author: 'someone' }), rules[0]), false)
    assert.equal(matchesRule(row(1, { branch: 'xrelease-please--main' }), rules[0]), false)
  })

  test('after_min 을 넘긴 열린 봇 PR 만 고르고 draft, 덜 오래된 PR, 열린 시각을 모르는 PR 은 넣지 않는다', () => {
    const due = dueBotPrs(
      [row(4), row(2, { createdAt: '2026-12-11T11:30:00Z' }), row(3, { draft: true }), row(5, { createdAt: '' }), row(1, { createdAt: '2026-12-11T11:00:00Z' })],
      rules,
      NOW,
    )
    assert.deepEqual(due.map((d) => [d.row.number, d.openMin]), [[1, 60], [4, 120]])
  })
})

describe('끝난 큐 로그의 보류 이유', () => {
  test('그 PR 의 STOP 줄을 이유로 쓰고, 머지한 PR 은 null 이다', () => {
    const log = 'MERGED 8\nSTOP 7 리뷰 봇 영수증이 없다\nQUEUE-HELD 7\n정리: 끝\n'
    assert.equal(heldReason(log, 7), 'STOP 7 리뷰 봇 영수증이 없다')
    assert.equal(heldReason(log, 8), null)
    assert.equal(heldReason('QUEUE-DONE\n', 8), null)
  })

  test('PR 줄이 없으면 그 PR 이 든 QUEUE-HELD 줄을, 끝 줄도 없으면 끝 줄 없음을 낸다', () => {
    assert.equal(heldReason('QUEUE-HELD 7 9\n', 9), 'QUEUE-HELD 7 9')
    assert.equal(heldReason('마무리 시작\n', 7), '끝 줄 없음')
  })
})
