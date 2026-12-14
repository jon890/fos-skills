// step-edit, step-add 의 상태 규칙은 저장소 interface(tx)로, 경고와 거절의 글과 사용법 오류는 board.ts 의 main(runIn)으로 본다
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { parseEventTag } from '../hooks/event-tags.js'
import { tempBoard } from './board-run.ts'
import { runIn } from './board-main-run.ts'
import { itemOf, kindOf, seed, tx, valueOf, type BoardOp, type TxResult } from './board-tx.ts'

type View = { number: number; status: string; progress: unknown; lines: { text: string; done: boolean }[] }
const view = (result: TxResult) => valueOf(result) as unknown as View
const warned = (result: TxResult, kind: string) => result.warnings.filter((one) => one.kind === kind).length
const edit = (number: number, text: string, event?: string): BoardOp => ({ kind: 'step-edit', id: 'a', number, text, event })
const add = (text: string, event?: string, id = 'a'): BoardOp => ({ kind: 'step-add', id, text, event })

test('단계 글만 바꾸며 끝냄 값을 유지하고 앞 표시만 명시적으로 반영한다', () => {
  const t = tempBoard()
  try {
    for (const done of [false, true]) {
      seed(t.file, {
        id: 'a',
        status: 'decide',
        details: [
          { text: '9. 머지', done },
          { text: '참고', done: false },
        ],
      })
      const result = tx(t.file, edit(9, '9. 머지 확인'))
      assert.equal(kindOf(result), 'ok')
      const value = view(result)
      assert.equal(value.number, 9)
      assert.equal(value.lines[0].done, done)
      assert.equal(value.lines[1].text, '참고')
      assert.equal(value.status, 'decide')
    }
    seed(t.file, { id: 'a', status: 'decide', next: ['9. 머지'] })
    const result = tx(t.file, edit(9, '✓ 9. 머지'))
    assert.equal(kindOf(result), 'ok')
    assert.equal(view(result).status, 'decide')
    assert.deepEqual(itemOf(t.file, 'a')?.next, [{ text: '9. 머지', done: true }])
  } finally {
    t.cleanup()
  }
})
test('단계 글의 다른 번호, 중복 번호, 꼬리표 삭제는 바이트를 보존하며 거절한다', () => {
  const t = tempBoard()
  try {
    const cases: [string[], BoardOp, string][] = [
      [['9. 머지'], edit(9, '10. 머지'), '9 번으로'],
      [['9. 머지'], edit(9, '9.머지'), '9 번으로'],
      [['9. 머지'], edit(8, '8. 머지'), '있는 번호: 9'],
      [['9. 머지', '9. 둘째'], edit(9, '9. 머지'), '둘 이상'],
      [['9. 머지 (#1455 merge)'], edit(9, '9. 머지 확인'), '꼬리표'],
      [['2. [merge] 머지'], edit(2, '2. 머지'), '꼬리표'],
    ]
    for (const [details, op] of cases) {
      seed(t.file, { id: 'a', details })
      const before = readFileSync(t.file, 'utf8')
      assert.equal(kindOf(tx(t.file, op)), 'invalid', JSON.stringify(op))
      assert.equal(readFileSync(t.file, 'utf8'), before)
    }
    // 거절 글은 CLI 가 stderr 로 낸다
    for (const [details, op, message] of cases) {
      seed(t.file, { id: 'a', details })
      const result = runIn(t.file, ['step-edit', 'a', String((op as { number: number }).number), (op as { text: string }).text])
      assert.equal(result.code, 1)
      assert.ok(result.stderr.includes(message), result.stderr)
    }
    seed(t.file, { id: 'a', details: ['2. [merge] 머지'] })
    assert.equal(kindOf(tx(t.file, edit(2, '2. [merge] develop 머지'))), 'ok')
    seed(t.file, { id: 'a', details: ['9. 머지 (#1455 merge)'] })
    assert.equal(kindOf(tx(t.file, edit(9, '9. 머지 확인 (#1456 merge)'))), 'ok')
    const result = tx(t.file, edit(9, '9. 확인 (#1 pr)', '1456 deploy'))
    assert.equal(kindOf(result), 'ok')
    assert.equal(view(result).lines[0].text, '9. 확인 (#1456 deploy)')
  } finally {
    t.cleanup()
  }
})
test('단계 글이 자동 진행 표시를 빼면 바이트를 보존하며 거절하고, 새 글에 적으면 그 표시를 쓴다', () => {
  const t = tempBoard()
  try {
    for (const [details, op] of [
      [['9. [wait: 기획 답] 회차'], edit(9, '9. 회차 확인')],
      [['9. [wait: 2026-11-10 19:00] 회차'], edit(9, '9. 회차 확인')],
      [['9. [wait] 회차'], edit(9, '9. 회차 확인')],
      [['9. [auto] 회차'], edit(9, '9. 회차 확인')],
      [['9. [ask] 회차'], edit(9, '9. 회차 확인')],
      [['9. [wait] 회차 (#665 merge)'], edit(9, '9. 회차 확인 (#665 merge)')],
      [['9. [wait: 기획 답] 회차'], edit(9, '9. 회차', '1456 merge')],
      [[{ text: '9. [wait: 기획 답] 회차', done: true }], edit(9, '✓ 9. 회차 확인')],
    ] as [unknown[], BoardOp][]) {
      seed(t.file, { id: 'a', details })
      const before = readFileSync(t.file, 'utf8')
      assert.equal(kindOf(tx(t.file, op)), 'invalid', JSON.stringify(op))
      assert.equal(readFileSync(t.file, 'utf8'), before)
    }
    // 거절 글은 자동 진행 표시를 말한다. 표시와 꼬리표를 함께 지우면 꼬리표 거절이 먼저다
    seed(t.file, { id: 'a', details: ['9. [wait: 기획 답] 회차'] })
    const refused = runIn(t.file, ['step-edit', 'a', '9', '9. 회차 확인'])
    assert.equal(refused.code, 1)
    assert.match(refused.stderr, /자동 진행 표시/)
    for (const [beforeText, after] of [
      ['9. [Auto] 회차', '9. 회차 확인'],
      ['9. [auto: 추가] 회차', '9. 회차 확인'],
      ['9. [wait:] 회차', '9. 회차 확인'],
      ['9. 회차', '9. 회차 확인'],
    ] as [string, string][]) {
      seed(t.file, { id: 'a', details: [beforeText] })
      const result = tx(t.file, edit(9, after))
      assert.equal(kindOf(result), 'ok', beforeText)
      assert.equal(view(result).lines[0].text, after)
    }
    for (const done of [false, true]) {
      seed(t.file, { id: 'a', status: 'decide', details: [{ text: '9. [wait: 기획 답] 회차', done }] })
      const result = tx(t.file, edit(9, '9. [wait: 기획 답] 회차 확인'))
      assert.equal(kindOf(result), 'ok')
      const line = view(result).lines[0]
      assert.equal(line.done, done)
      assert.equal(line.text, '9. [wait: 기획 답] 회차 확인')
      assert.equal(view(result).status, 'decide')
    }
    seed(t.file, { id: 'a', details: ['9. [wait: 기획 답] 회차'] })
    assert.equal(view(tx(t.file, edit(9, '9. [wait: 2026-11-10 19:00] 회차'))).lines[0].text, '9. [wait: 2026-11-10 19:00] 회차')
    seed(t.file, { id: 'a', details: ['9. [wait: 기획 답] 회차'] })
    assert.equal(view(tx(t.file, edit(9, '9. [auto] 회차'))).lines[0].text, '9. [auto] 회차')
    seed(t.file, { id: 'a', details: ['9. [wait] 회차 (#665 merge)'] })
    assert.equal(view(tx(t.file, edit(9, '9. [wait] 확인 (#665 merge)'))).lines[0].text, '9. [wait] 확인 (#665 merge)')
    seed(t.file, { id: 'a', details: ['9. [wait] 회차 (#665 merge)'] })
    assert.equal(kindOf(tx(t.file, edit(9, '9. 회차 확인'))), 'invalid')
    const both = runIn(t.file, ['step-edit', 'a', '9', '9. 회차 확인'])
    assert.equal(both.code, 1)
    assert.match(both.stderr, /꼬리표/)
    assert.doesNotMatch(both.stderr, /자동 진행 표시/)
    seed(t.file, { id: 'a', details: ['9. [wait: 기획 답] 회차'] })
    const plain = tx(t.file, { kind: 'step-mark', id: 'a', number: 9, mark: 'plain' })
    assert.equal(kindOf(plain), 'ok')
    assert.equal(view(plain).lines[0].text, '9. 회차')
  } finally {
    t.cleanup()
  }
})
test('단계를 세는 쪽에 새 번호를 붙이고 끝나지 않은 줄을 더한다', () => {
  const t = tempBoard()
  try {
    seed(t.file, { id: 'a', details: Array.from({ length: 9 }, (_, i) => `${i + 1}. 단계`) })
    let result = tx(t.file, add('리뷰 반영'))
    assert.equal(kindOf(result), 'ok')
    assert.deepEqual(result.warnings, [])
    assert.equal(view(result).number, 10)
    assert.deepEqual(itemOf(t.file, 'a')?.details?.at(-1), { text: '10. 리뷰 반영', done: false })
    const before = readFileSync(t.file, 'utf8')
    assert.equal(kindOf(tx(t.file, add('9. 중복'))), 'invalid')
    assert.equal(readFileSync(t.file, 'utf8'), before)
    result = tx(t.file, add('12. 건너뛴 번호'))
    assert.equal(view(result).number, 12)
    for (const [extra, key, number] of [
      [{ next: ['4. 다음'], details: ['참고'] }, 'next', 5],
      [{ details: ['참고'] }, 'details', 1],
      [{}, 'details', 1],
    ] as const) {
      seed(t.file, { id: 'a', ...extra })
      result = tx(t.file, add('✓ 정리'))
      assert.equal(kindOf(result), 'ok')
      const steps = itemOf(t.file, 'a')?.[key]
      assert.ok(Array.isArray(steps))
      assert.deepEqual(steps.at(-1), { text: `${number}. 정리`, done: false })
    }
    seed(t.file, { id: 'a', status: 'done' })
    const closed = readFileSync(t.file, 'utf8')
    assert.equal(kindOf(tx(t.file, add('글'))), 'invalid')
    assert.equal(readFileSync(t.file, 'utf8'), closed)
  } finally {
    t.cleanup()
  }
})
test('사건 꼬리표, stages 와 progress 알림과 저장 형식을 확인한다', () => {
  const t = tempBoard()
  try {
    seed(t.file, { id: 'a', details: ['1. PR', '2. 머지', '3. 확인'], stages: 'pr=1,merge=2' })
    for (const pr of ['1455', '#1455']) {
      const result = tx(t.file, add('확인', `${pr} merge`))
      assert.equal(kindOf(result), 'ok')
      assert.equal(warned(result, 'stages-tag'), 1)
      const line = view(result).lines.at(-1)!
      assert.deepEqual(parseEventTag(line.text), { pr: '1455', event: 'merge' })
    }
    let result = tx(t.file, edit(3, '3. 확인 (#1455 merge)'))
    assert.equal(kindOf(result), 'ok')
    assert.equal(warned(result, 'stages-tag'), 1)
    for (const event of ['1455 build', 'abc merge', '1455', '0 merge', '01455 merge']) {
      const before = readFileSync(t.file, 'utf8')
      result = tx(t.file, add('글', event))
      assert.equal(kindOf(result), 'invalid', event)
      assert.equal(readFileSync(t.file, 'utf8'), before)
    }
    // stages 알림의 글
    seed(t.file, { id: 'a', details: ['1. PR', '2. 머지', '3. 확인'], stages: 'pr=1,merge=2' })
    assert.match(runIn(t.file, ['step-add', 'a', '확인', '--event', '1455 merge']).stderr, /stages/)
    seed(t.file, { id: 'a', progress: '2/5' })
    result = tx(t.file, add('글'))
    assert.equal(kindOf(result), 'ok')
    assert.equal(warned(result, 'progress-ahead'), 1)
    const text = readFileSync(t.file, 'utf8')
    assert.equal(text, JSON.stringify(JSON.parse(text), null, 1))
    seed(t.file, { id: 'a', progress: '2/5' })
    const ahead = runIn(t.file, ['step-add', 'a', '글'])
    assert.equal(ahead.code, 0)
    assert.match(ahead.stderr, /progress 값을 지우면 단계 수로 센다/)
    assert.doesNotMatch(ahead.stderr, /set a --progress auto/)
    for (const args of [
      ['set', 'a', 'wait', '--event', '1 merge'],
      ['step-add', 'a', '글', '--exact'],
      ['step-edit', 'a', '1', '1. 글', '--if-rev', 'x'],
    ]) {
      const before = readFileSync(t.file, 'utf8')
      const usage = runIn(t.file, args)
      assert.equal(usage.code, 2)
      assert.match(usage.stderr, /^사용법: board.ts/)
      assert.equal(readFileSync(t.file, 'utf8'), before)
    }
    assert.equal(kindOf(tx(t.file, add('글', undefined, 'missing'))), 'no-item')
  } finally {
    t.cleanup()
  }
})
test('단계 줄이 progress 의 전체 값보다 많아지면 progress 를 지우고 단계 줄로 센다', () => {
  const t = tempBoard()
  try {
    seed(t.file, { id: 'a', progress: '0/2', details: ['1. 구현', '2. 머지'] })
    let result = tx(t.file, add('리뷰 반영'))
    assert.equal(kindOf(result), 'ok')
    assert.deepEqual(
      result.warnings.map((one) => one.kind),
      ['progress-dropped'],
    )
    assert.equal(itemOf(t.file, 'a')?.progress, undefined)
    assert.deepEqual(view(result).progress, [0, 3])
    seed(t.file, { id: 'a', progress: '0/2', details: ['1. 구현', '2. 머지'] })
    assert.match(runIn(t.file, ['step-add', 'a', '리뷰 반영']).stderr, /progress 0\/2 를 지우고 단계 줄로 센다/)
    // 같은 값이면 지우지 않고 기존 알림만 낸다
    seed(t.file, { id: 'a', progress: '0/3', details: ['1. 구현', '2. 머지'] })
    result = tx(t.file, add('리뷰 반영'))
    assert.equal(itemOf(t.file, 'a')?.progress, '0/3')
    assert.deepEqual(
      result.warnings.map((one) => one.kind),
      ['progress-ahead'],
    )
    // set 으로 줄을 바꿀 때도 같다. 같은 명령이 --progress 를 주면 그 값을 따른다
    seed(t.file, { id: 'a', status: 'doing', progress: '1/2' })
    result = tx(t.file, { kind: 'set', id: 'a', next: ['1. 하나', '2. 둘', '3. 셋'] })
    assert.equal(kindOf(result), 'ok')
    assert.deepEqual(
      result.warnings.map((one) => one.kind),
      ['progress-dropped'],
    )
    assert.equal(itemOf(t.file, 'a')?.progress, undefined)
    seed(t.file, { id: 'a', status: 'doing', progress: '1/2' })
    assert.match(runIn(t.file, ['set', 'a', '--next', '1. 하나', '--next', '2. 둘', '--next', '3. 셋']).stderr, /progress 1\/2 를 지우고/)
    seed(t.file, { id: 'a', status: 'doing', progress: '1/2' })
    result = tx(t.file, { kind: 'set', id: 'a', next: ['1. 하나', '2. 둘', '3. 셋'], fields: { progress: '1/2' } })
    assert.equal(kindOf(result), 'ok')
    assert.deepEqual(result.warnings, [])
    assert.equal(itemOf(t.file, 'a')?.progress, '1/2')
  } finally {
    t.cleanup()
  }
})
test('stages 가 가리키는 단계 줄의 글이 바뀌면 경고하고 다른 줄은 경고하지 않는다', () => {
  const t = tempBoard()
  try {
    seed(t.file, { id: 'a', stages: 'pr=1,merge=2', details: ['1. PR', '2. 머지', '3. 확인'] })
    let result = tx(t.file, edit(2, '2. develop 머지'))
    assert.equal(kindOf(result), 'ok')
    assert.deepEqual(
      result.warnings.map((one) => one.kind),
      ['stage-text'],
    )
    result = tx(t.file, edit(3, '3. 확인 완료'))
    assert.equal(kindOf(result), 'ok')
    assert.deepEqual(result.warnings, [])
    // 1 번 줄은 그대로이고 2 번 줄만 바뀌었으니 경고는 하나다
    const set: BoardOp = { kind: 'set', id: 'a', detail: ['1. PR', '2. 머지 뒤', '3. 확인 완료'] }
    result = tx(t.file, set)
    assert.equal(kindOf(result), 'ok')
    assert.equal(warned(result, 'stage-text'), 1)
    result = tx(t.file, set)
    assert.deepEqual(result.warnings, [])
    // stages 와 줄을 함께 새로 정하는 set 은 비교하지 않는다
    seed(t.file, { id: 'b', details: ['1. 옛'] })
    result = tx(t.file, { kind: 'set', id: 'b', fields: { stages: 'pr=1' }, detail: ['1. 새'] })
    assert.equal(kindOf(result), 'ok')
    assert.deepEqual(result.warnings, [])
    // 경고 글
    seed(t.file, { id: 'a', stages: 'pr=1,merge=2', details: ['1. PR', '2. 머지', '3. 확인'] })
    const out = runIn(t.file, ['step-edit', 'a', '2', '2. develop 머지'])
    assert.equal(out.code, 0)
    assert.match(out.stderr, /2 번 줄은 stages 가 가리키는 사건 단계인데 글이 바뀌었다/)
    seed(t.file, { id: 'a', stages: 'pr=1,merge=2', details: ['1. PR', '2. 머지', '3. 확인'] })
    const bySet = runIn(t.file, ['set', 'a', '--detail', '1. PR', '--detail', '2. 머지 뒤', '--detail', '3. 확인 완료'])
    assert.match(bySet.stderr, /2 번 줄은 stages/)
    assert.doesNotMatch(bySet.stderr, /1 번 줄/)
  } finally {
    t.cleanup()
  }
})
test('글에 #번호 와 머지·배포·릴리스 낱말이 있는데 --event 가 없으면 경고한다', () => {
  const t = tempBoard()
  try {
    for (const text of ['릴리스 #481 확인', '#481 머지 확인', '#481 배포 확인', 'release #481']) {
      seed(t.file, { id: 'a', details: ['1. 구현'] })
      const result = tx(t.file, add(text))
      assert.equal(kindOf(result), 'ok')
      assert.equal(warned(result, 'missing-event'), 1, text)
    }
    for (const [text, event] of [
      ['릴리스 #481 확인', '481 release'],
      ['릴리스 확인', undefined],
      ['#481 구현', undefined],
      ['확인 (#481 merge)', undefined],
      ['확인 (앞 사건: #481 merge)', undefined],
    ] as [string, string | undefined][]) {
      seed(t.file, { id: 'a', details: ['1. 구현'] })
      const result = tx(t.file, add(text, event))
      assert.equal(kindOf(result), 'ok')
      assert.equal(warned(result, 'missing-event'), 0, text)
    }
    seed(t.file, { id: 'a', details: ['1. 구현', '2. 확인'] })
    const result = tx(t.file, edit(2, '2. 머지 #481 확인'))
    assert.equal(kindOf(result), 'ok')
    assert.equal(warned(result, 'missing-event'), 1)
    // stages 가 가리키는 단계는 사건이 끝내므로 경고하지 않는다
    seed(t.file, { id: 'a', stages: 'pr=1,merge=2', details: ['1. PR', '2. 머지'] })
    assert.equal(warned(tx(t.file, edit(2, '2. #481 머지')), 'missing-event'), 0)
    // 경고 글은 고칠 --event 값을 알려 준다
    seed(t.file, { id: 'a', details: ['1. 구현'] })
    const out = runIn(t.file, ['step-add', 'a', '#481 머지 확인'])
    assert.equal(out.code, 0)
    assert.match(out.stderr, /#481 와 머지·배포·릴리스 낱말이 있지만 --event 가 없어/)
    assert.match(out.stderr, /--event "481 merge"/)
    seed(t.file, { id: 'a', details: ['1. 구현', '2. 확인'] })
    assert.match(runIn(t.file, ['step-edit', 'a', '2', '2. 머지 #481 확인']).stderr, /2 번 단계 글에 #481/)
  } finally {
    t.cleanup()
  }
})
test('다른 낱말의 일부(나머지)는 머지로 읽지 않고 재배포와 붙여 쓴 머지는 읽는다', () => {
  const t = tempBoard()
  try {
    for (const [text, expected] of [
      ['#481 나머지 테스트 작성', false],
      ['#481 나머지 머지 확인', true],
      ['#481 재배포 확인', true],
      ['#481 PR머지 확인', true],
      ['#481 머지됨', true],
      ['#481 releases', true],
      ['#481 premerge 점검', false],
    ] as [string, boolean][]) {
      seed(t.file, { id: 'a', details: ['1. 구현'] })
      const result = tx(t.file, add(text))
      assert.equal(kindOf(result), 'ok')
      assert.equal(warned(result, 'missing-event') === 1, expected, text)
    }
  } finally {
    t.cleanup()
  }
})

test('옛 목표 항목도 단계 수가 progress 전체 값을 넘으면 단계 줄로 센다', () => {
  const t = tempBoard()
  try {
    seed(t.file, { id: 'g', status: 'goal', progress: '1/2', details: ['1. 하나', '2. 둘'] })
    const result = tx(t.file, add('셋', undefined, 'g'))
    assert.equal(kindOf(result), 'ok')
    assert.equal(itemOf(t.file, 'g')?.status, 'doing')
    assert.equal(itemOf(t.file, 'g')?.progress, undefined)
    assert.deepEqual(view(result).progress, [0, 3])
    assert.deepEqual(
      result.warnings.map((one) => one.kind),
      ['progress-dropped'],
    )
  } finally {
    t.cleanup()
  }
})
