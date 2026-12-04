import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { parseEventTag } from '../hooks/event-tags.js'
import { item, run, tempBoard, write } from './board-run.ts'

test('단계 글만 바꾸며 끝냄 값을 유지하고 앞 표시만 명시적으로 반영한다', () => {
  const t = tempBoard()
  try {
    for (const done of [false, true]) {
      write(t.file, { id: 'a', status: 'decide', details: [{ text: '9. 머지', done }, { text: '참고', done: false }] })
      const result = run(t.file, ['step-edit', 'a', '9', '9. 머지 확인'])
      assert.equal(result.code, 0); const view = JSON.parse(result.stdout)
      assert.equal(view.number, 9); assert.equal(view.lines[0].done, done); assert.equal(view.lines[1].text, '참고')
      assert.equal(view.status, 'decide')
    }
    write(t.file, { id: 'a', status: 'decide', next: ['9. 머지'] })
    const result = run(t.file, ['step-edit', 'a', '9', '✓ 9. 머지'])
    assert.equal(result.code, 0); assert.equal(JSON.parse(result.stdout).status, 'decide')
    assert.deepEqual(item(t.file, 'a').next, [{ text: '9. 머지', done: true }])
  } finally { t.cleanup() }
})
test('단계 글의 다른 번호, 중복 번호, 꼬리표 삭제는 바이트를 보존하며 거절한다', () => {
  const t = tempBoard()
  try {
    for (const [details, args, message] of [
      [['9. 머지'], ['step-edit', 'a', '9', '10. 머지'], '9 번으로'],
      [['9. 머지'], ['step-edit', 'a', '9', '9.머지'], '9 번으로'],
      [['9. 머지'], ['step-edit', 'a', '8', '8. 머지'], '있는 번호: 9'],
      [['9. 머지', '9. 둘째'], ['step-edit', 'a', '9', '9. 머지'], '둘 이상'],
      [['9. 머지 (#1455 merge)'], ['step-edit', 'a', '9', '9. 머지 확인'], '꼬리표'],
      [['2. [merge] 머지'], ['step-edit', 'a', '2', '2. 머지'], '꼬리표'],
    ] as [string[], string[], string][]) {
      write(t.file, { id: 'a', details }); const before = readFileSync(t.file, 'utf8')
      const result = run(t.file, args); assert.equal(result.code, 1); assert.ok(result.stderr.includes(message), result.stderr)
      assert.equal(readFileSync(t.file, 'utf8'), before)
    }
    write(t.file, { id: 'a', details: ['2. [merge] 머지'] })
    assert.equal(run(t.file, ['step-edit', 'a', '2', '2. [merge] develop 머지']).code, 0)
    write(t.file, { id: 'a', details: ['9. 머지 (#1455 merge)'] })
    assert.equal(run(t.file, ['step-edit', 'a', '9', '9. 머지 확인 (#1456 merge)']).code, 0)
    const result = run(t.file, ['step-edit', 'a', '9', '9. 확인 (#1 pr)', '--event', '1456 deploy'])
    assert.equal(result.code, 0); assert.equal(JSON.parse(result.stdout).lines[0].text, '9. 확인 (#1456 deploy)')
  } finally { t.cleanup() }
})
test('단계 글이 자동 진행 표시를 빼면 바이트를 보존하며 거절하고, 새 글에 적으면 그 표시를 쓴다', () => {
  const t = tempBoard()
  try {
    for (const [details, args] of [
      [['9. [wait: 기획 답] 회차'], ['step-edit', 'a', '9', '9. 회차 확인']],
      [['9. [wait: 2026-11-10 19:00] 회차'], ['step-edit', 'a', '9', '9. 회차 확인']],
      [['9. [wait] 회차'], ['step-edit', 'a', '9', '9. 회차 확인']],
      [['9. [auto] 회차'], ['step-edit', 'a', '9', '9. 회차 확인']],
      [['9. [ask] 회차'], ['step-edit', 'a', '9', '9. 회차 확인']],
      [['9. [wait] 회차 (#665 merge)'], ['step-edit', 'a', '9', '9. 회차 확인 (#665 merge)']],
      [['9. [wait: 기획 답] 회차'], ['step-edit', 'a', '9', '9. 회차', '--event', '1456 merge']],
      [[{ text: '9. [wait: 기획 답] 회차', done: true }], ['step-edit', 'a', '9', '✓ 9. 회차 확인']],
    ] as [unknown[], string[]][]) {
      write(t.file, { id: 'a', details }); const before = readFileSync(t.file, 'utf8')
      const result = run(t.file, args)
      assert.equal(result.code, 1, result.stderr); assert.match(result.stderr, /자동 진행 표시/)
      assert.equal(readFileSync(t.file, 'utf8'), before)
    }
    for (const [beforeText, after] of [
      ['9. [Auto] 회차', '9. 회차 확인'],
      ['9. [auto: 추가] 회차', '9. 회차 확인'],
      ['9. [wait:] 회차', '9. 회차 확인'],
      ['9. 회차', '9. 회차 확인'],
    ] as [string, string][]) {
      write(t.file, { id: 'a', details: [beforeText] })
      const result = run(t.file, ['step-edit', 'a', '9', after])
      assert.equal(result.code, 0, result.stderr); assert.equal(JSON.parse(result.stdout).lines[0].text, after)
    }
    for (const done of [false, true]) {
      write(t.file, { id: 'a', status: 'decide', details: [{ text: '9. [wait: 기획 답] 회차', done }] })
      const result = run(t.file, ['step-edit', 'a', '9', '9. [wait: 기획 답] 회차 확인'])
      assert.equal(result.code, 0, result.stderr)
      const line = JSON.parse(result.stdout).lines[0]
      assert.equal(line.done, done); assert.equal(line.text, '9. [wait: 기획 답] 회차 확인'); assert.equal(JSON.parse(result.stdout).status, 'decide')
    }
    write(t.file, { id: 'a', details: ['9. [wait: 기획 답] 회차'] })
    assert.equal(JSON.parse(run(t.file, ['step-edit', 'a', '9', '9. [wait: 2026-11-10 19:00] 회차']).stdout).lines[0].text, '9. [wait: 2026-11-10 19:00] 회차')
    write(t.file, { id: 'a', details: ['9. [wait: 기획 답] 회차'] })
    assert.equal(JSON.parse(run(t.file, ['step-edit', 'a', '9', '9. [auto] 회차']).stdout).lines[0].text, '9. [auto] 회차')
    write(t.file, { id: 'a', details: ['9. [wait] 회차 (#665 merge)'] })
    assert.equal(JSON.parse(run(t.file, ['step-edit', 'a', '9', '9. [wait] 확인 (#665 merge)']).stdout).lines[0].text, '9. [wait] 확인 (#665 merge)')
    write(t.file, { id: 'a', details: ['9. [wait] 회차 (#665 merge)'] })
    const both = run(t.file, ['step-edit', 'a', '9', '9. 회차 확인'])
    assert.equal(both.code, 1); assert.match(both.stderr, /꼬리표/); assert.doesNotMatch(both.stderr, /자동 진행 표시/)
    write(t.file, { id: 'a', details: ['9. [wait: 기획 답] 회차'] })
    const plain = run(t.file, ['step-mark', 'a', '9', 'plain'])
    assert.equal(plain.code, 0, plain.stderr); assert.equal(JSON.parse(plain.stdout).lines[0].text, '9. 회차')
  } finally { t.cleanup() }
})
test('단계를 세는 쪽에 새 번호를 붙이고 끝나지 않은 줄을 더한다', () => {
  const t = tempBoard()
  try {
    write(t.file, { id: 'a', details: Array.from({ length: 9 }, (_, i) => `${i + 1}. 단계`) })
    let result = run(t.file, ['step-add', 'a', '리뷰 반영'])
    assert.equal(result.code, 0); assert.equal(result.stderr, ''); assert.equal(JSON.parse(result.stdout).number, 10)
    assert.deepEqual((item(t.file, 'a').details as unknown[]).at(-1), { text: '10. 리뷰 반영', done: false })
    const before = readFileSync(t.file, 'utf8')
    assert.equal(run(t.file, ['step-add', 'a', '9. 중복']).code, 1); assert.equal(readFileSync(t.file, 'utf8'), before)
    result = run(t.file, ['step-add', 'a', '12. 건너뛴 번호']); assert.equal(JSON.parse(result.stdout).number, 12)
    for (const [extra, key, number] of [[{ next: ['4. 다음'], details: ['참고'] }, 'next', 5], [{ details: ['참고'] }, 'details', 1], [{}, 'details', 1]] as const) {
      write(t.file, { id: 'a', ...extra }); result = run(t.file, ['step-add', 'a', '✓ 정리'])
      assert.equal(result.code, 0); assert.deepEqual((item(t.file, 'a')[key] as unknown[]).at(-1), { text: `${number}. 정리`, done: false })
    }
    write(t.file, { id: 'a', status: 'done' }); const closed = readFileSync(t.file, 'utf8')
    assert.equal(run(t.file, ['step-add', 'a', '글']).code, 1); assert.equal(readFileSync(t.file, 'utf8'), closed)
  } finally { t.cleanup() }
})
test('사건 꼬리표, stages 와 progress 알림과 저장 형식을 확인한다', () => {
  const t = tempBoard()
  try {
    write(t.file, { id: 'a', details: ['1. PR', '2. 머지', '3. 확인'], stages: 'pr=1,merge=2' })
    for (const pr of ['1455', '#1455']) {
      const result = run(t.file, ['step-add', 'a', '확인', '--event', `${pr} merge`])
      assert.equal(result.code, 0); assert.match(result.stderr, /stages/)
      const line = JSON.parse(result.stdout).lines.at(-1)
      assert.deepEqual(parseEventTag(line.text), { pr: '1455', event: 'merge' })
    }
    let result = run(t.file, ['step-edit', 'a', '3', '3. 확인 (#1455 merge)'])
    assert.equal(result.code, 0); assert.match(result.stderr, /stages/)
    for (const event of ['1455 build', 'abc merge', '1455', '0 merge', '01455 merge']) {
      const before = readFileSync(t.file, 'utf8'); result = run(t.file, ['step-add', 'a', '글', '--event', event])
      assert.equal(result.code, 1); assert.equal(readFileSync(t.file, 'utf8'), before)
    }
    write(t.file, { id: 'a', progress: '2/5' }); result = run(t.file, ['step-add', 'a', '글'])
    assert.equal(result.code, 0); assert.match(result.stderr, /progress 값을 지우면 단계 수로 센다/)
    assert.doesNotMatch(result.stderr, /set a --progress auto/)
    const text = readFileSync(t.file, 'utf8'); assert.equal(text, JSON.stringify(JSON.parse(text), null, 1))
    for (const args of [['set', 'a', 'wait', '--event', '1 merge'], ['step-add', 'a', '글', '--exact'], ['step-edit', 'a', '1', '1. 글', '--if-rev', 'x']]) {
      const before = readFileSync(t.file, 'utf8'); result = run(t.file, args)
      assert.equal(result.code, 2); assert.match(result.stderr, /^사용법: board.ts/); assert.equal(readFileSync(t.file, 'utf8'), before)
    }
    assert.equal(run(t.file, ['step-add', 'missing', '글']).code, 1)
  } finally { t.cleanup() }
})
test('단계 줄이 progress 의 전체 값보다 많아지면 progress 를 지우고 단계 줄로 센다', () => {
  const t = tempBoard()
  try {
    write(t.file, { id: 'a', progress: '0/2', details: ['1. 구현', '2. 머지'] })
    let result = run(t.file, ['step-add', 'a', '리뷰 반영'])
    assert.equal(result.code, 0); assert.match(result.stderr, /progress 0\/2 를 지우고 단계 줄로 센다/)
    assert.equal(item(t.file, 'a').progress, undefined); assert.deepEqual(JSON.parse(result.stdout).progress, [0, 3])
    // 같은 값이면 지우지 않고 기존 알림만 낸다
    write(t.file, { id: 'a', progress: '0/3', details: ['1. 구현', '2. 머지'] })
    result = run(t.file, ['step-add', 'a', '리뷰 반영'])
    assert.equal(item(t.file, 'a').progress, '0/3'); assert.match(result.stderr, /progress 값을 지우면 단계 수로 센다/)
    // set 으로 줄을 바꿀 때도 같다. 같은 명령이 --progress 를 주면 그 값을 따른다
    write(t.file, { id: 'a', status: 'doing', progress: '1/2' })
    result = run(t.file, ['set', 'a', '--next', '1. 하나', '--next', '2. 둘', '--next', '3. 셋'])
    assert.equal(result.code, 0); assert.match(result.stderr, /progress 1\/2 를 지우고/)
    assert.equal(item(t.file, 'a').progress, undefined)
    write(t.file, { id: 'a', status: 'doing', progress: '1/2' })
    result = run(t.file, ['set', 'a', '--next', '1. 하나', '--next', '2. 둘', '--next', '3. 셋', '--progress', '1/2'])
    assert.equal(result.code, 0); assert.equal(result.stderr, ''); assert.equal(item(t.file, 'a').progress, '1/2')
  } finally { t.cleanup() }
})
test('stages 가 가리키는 단계 줄의 글이 바뀌면 경고하고 다른 줄은 경고하지 않는다', () => {
  const t = tempBoard()
  try {
    write(t.file, { id: 'a', stages: 'pr=1,merge=2', details: ['1. PR', '2. 머지', '3. 확인'] })
    let result = run(t.file, ['step-edit', 'a', '2', '2. develop 머지'])
    assert.equal(result.code, 0); assert.match(result.stderr, /2 번 줄은 stages 가 가리키는 사건 단계인데 글이 바뀌었다/)
    result = run(t.file, ['step-edit', 'a', '3', '3. 확인 완료'])
    assert.equal(result.code, 0); assert.equal(result.stderr, '')
    result = run(t.file, ['set', 'a', '--detail', '1. PR', '--detail', '2. 머지 뒤', '--detail', '3. 확인 완료'])
    assert.equal(result.code, 0); assert.match(result.stderr, /2 번 줄은 stages/); assert.doesNotMatch(result.stderr, /1 번 줄/)
    result = run(t.file, ['set', 'a', '--detail', '1. PR', '--detail', '2. 머지 뒤', '--detail', '3. 확인 완료'])
    assert.equal(result.stderr, '')
    // stages 와 줄을 함께 새로 정하는 set 은 비교하지 않는다
    write(t.file, { id: 'b', details: ['1. 옛'] })
    result = run(t.file, ['set', 'b', '--stages', 'pr=1', '--detail', '1. 새'])
    assert.equal(result.code, 0); assert.equal(result.stderr, '')
  } finally { t.cleanup() }
})
test('글에 #번호 와 머지·배포·릴리스 낱말이 있는데 --event 가 없으면 경고한다', () => {
  const t = tempBoard()
  try {
    for (const text of ['릴리스 #481 확인', '#481 머지 확인', '#481 배포 확인', 'release #481']) {
      write(t.file, { id: 'a', details: ['1. 구현'] })
      const result = run(t.file, ['step-add', 'a', text])
      assert.equal(result.code, 0, result.stderr); assert.match(result.stderr, /#481 와 머지·배포·릴리스 낱말이 있지만 --event 가 없어/)
      assert.match(result.stderr, /--event "481 merge"/)
    }
    for (const [text, args] of [['릴리스 #481 확인', ['--event', '481 release']], ['릴리스 확인', []], ['#481 구현', []], ['확인 (#481 merge)', []], ['확인 (앞 사건: #481 merge)', []]] as [string, string[]][]) {
      write(t.file, { id: 'a', details: ['1. 구현'] })
      const result = run(t.file, ['step-add', 'a', text, ...args])
      assert.equal(result.code, 0, result.stderr); assert.doesNotMatch(result.stderr, /--event 가 없어/, text)
    }
    write(t.file, { id: 'a', details: ['1. 구현', '2. 확인'] })
    const result = run(t.file, ['step-edit', 'a', '2', '2. 머지 #481 확인'])
    assert.equal(result.code, 0); assert.match(result.stderr, /2 번 단계 글에 #481/)
    // stages 가 가리키는 단계는 사건이 끝내므로 경고하지 않는다
    write(t.file, { id: 'a', stages: 'pr=1,merge=2', details: ['1. PR', '2. 머지'] })
    assert.doesNotMatch(run(t.file, ['step-edit', 'a', '2', '2. #481 머지']).stderr, /--event 가 없어/)
  } finally { t.cleanup() }
})
test('다른 낱말의 일부(나머지)는 머지로 읽지 않고 재배포와 붙여 쓴 머지는 읽는다', () => {
  const t = tempBoard()
  try {
    for (const [text, warned] of [['#481 나머지 테스트 작성', false], ['#481 나머지 머지 확인', true], ['#481 재배포 확인', true], ['#481 PR머지 확인', true], ['#481 머지됨', true], ['#481 releases', true], ['#481 premerge 점검', false]] as [string, boolean][]) {
      write(t.file, { id: 'a', details: ['1. 구현'] })
      const result = run(t.file, ['step-add', 'a', text])
      assert.equal(result.code, 0, result.stderr); assert.equal(/--event 가 없어/.test(result.stderr), warned, text)
    }
  } finally { t.cleanup() }
})

test('옛 목표 항목도 단계 수가 progress 전체 값을 넘으면 단계 줄로 센다', () => {
  const t = tempBoard()
  try {
    write(t.file, { id: 'g', status: 'goal', progress: '1/2', details: ['1. 하나', '2. 둘'] })
    const result = run(t.file, ['step-add', 'g', '셋'])
    assert.equal(result.code, 0, result.stderr)
    assert.equal(item(t.file, 'g').status, 'doing')
    assert.equal(item(t.file, 'g').progress, undefined)
    assert.deepEqual(JSON.parse(result.stdout).progress, [0, 3])
    assert.match(result.stderr, /지우고/)
  } finally { t.cleanup() }
})
