// 받는 인스턴스의 루프, 되돌아온 기능, 사람 없는 인스턴스에 넘기는 기준을 본다. 준비 도구는 distribute-tick-world.ts 에 있다.

import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { parseMessage, readRecords } from '../scripts/lib/handoff-records.ts'
import { readSpecFiles } from '../scripts/lib/last-pr.ts'
import { readSpecFrontmatter } from '../scripts/lib/spec-frontmatter.ts'
import { A, B, MIN, T0, FOLDER, SLUG, world, gitA, tick, waitFile, enqueue, items, setItems, box, ghState, ledger, kinds, syncB } from './distribute-tick-world.ts'
import type { Mac, World } from './distribute-tick-world.ts'

// 스크립트를 띄우는 도우미는 파일마다 둔다. scripts/check-subcommand-tests.ts 가 같은 파일 안의 호출만 하위 명령 확인으로 센다
const HANDOFF = fileURLToPath(new URL('../scripts/board/board-handoff.ts', import.meta.url))
const node = (mac: Mac, script: string, args: string[], extra: NodeJS.ProcessEnv = {}) =>
  spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', script, ...args], { cwd: mac.repo, env: { ...mac.env, ...extra }, encoding: 'utf8' })

describe('받은 기능과 사람 없는 인스턴스', () => {
  // 맥 B 도 분배를 켜고 맥 A 를 후보로 둔다
  const enableB = (w: World) => {
    writeFileSync(join(w.b.repo, '.orch', 'config.json'), JSON.stringify({ distribute: { enabled: true } }))
    writeFileSync(w.b.machineConfig, JSON.stringify({ distribute: { instances: [{ id: A.id }] } }))
  }

  test('받는 인스턴스의 루프는 받은 기능을 보드에 올리고 알리며, 넘겨받은 기능을 다시 넘기지 않는다', () => {
    const w = world()
    enableB(w)
    enqueue(w.a, 'w1', 'feat-a')
    tick(w.a, 10)
    const received = tick(w.b, 11)
    assert.deepEqual(kinds(received), ['HANDOFF-RECEIVED'])
    assert.match(received.notices[0].text, /^issue-7 ho-/)
    assert.equal(items(w.b)[0].id, 'issue-7')
    // 받은 기능을 이 인스턴스가 자기 대기 목록에서 오래 기다려도 원래 맥으로 되넘기지 않는다
    enqueue(w.b, 'b1', 'issue-7', 12)
    const held = tick(w.b, 40)
    assert.deepEqual(kinds(held), ['DISTRIBUTE-HELD'])
    assert.match(held.notices[0].text, /^issue-7 received /)
    assert.equal(box(w).filter((m) => m.to === A.environment && m.subject.startsWith('[orch 인계] ')).length, 0)
  })

  test('넘길 인스턴스를 적지 않은 받기 전용 인스턴스도 받은 기능을 보드에 올리고, 자기 대기 기능은 넘기지 않는다', () => {
    const w = world()
    writeFileSync(join(w.b.repo, '.orch', 'config.json'), JSON.stringify({ distribute: { enabled: true } }))
    writeFileSync(w.b.machineConfig, JSON.stringify({}))
    enqueue(w.a, 'w1', 'feat-a')
    tick(w.a, 10)
    const received = tick(w.b, 11)
    assert.deepEqual(kinds(received), ['HANDOFF-RECEIVED'])
    assert.equal(items(w.b)[0].id, 'issue-7')
    enqueue(w.b, 'b1', 'issue-7', 12)
    assert.deepEqual(tick(w.b, 40).notices, [])
  })

  test('되돌아온 기능은 되돌아온 뒤 새로 등록한 띄우기부터 다시 넘긴다', () => {
    const w = world()
    enqueue(w.a, 'w1', 'feat-a')
    tick(w.a, 10)
    syncB(w)
    tick(w.a, 11)
    // 받는 맥이 질문이 생겨 같은 기능을 되돌린다
    const back = node(w.b, HANDOFF, ['issue-7', '--on', A.environment, '--summary', '질문이 생겨 되돌린다.', '--repo', w.b.repo, '--board', w.b.board])
    assert.equal(back.status, 0, back.stdout + back.stderr)
    const returned = tick(w.a, 12)
    assert.deepEqual(kinds(returned), ['HANDOFF-RECEIVED'])
    assert.equal(ledger(w.a)[0].endReason, 'returned', '되돌아온 기능은 넘긴 수에서 뺀다')
    const returnedAt = (Date.parse(readRecords(w.a.repo).find((r) => r.role === 'receive')!.recordedAt!) - T0) / MIN
    // 되돌아오기 전에 등록해 둔 띄우기는 다시 넘기지 않는다
    enqueue(w.a, 'old', 'issue-7', returnedAt - 1)
    assert.match(tick(w.a, returnedAt + 20).notices[0].text, /^issue-7 received 되돌아오기 전에 등록한 띄우기/)
    // 코디네이터가 답을 받은 뒤 새로 띄우면 그 등록부터 다시 넘긴다
    writeFileSync(waitFile(w.a), '[]')
    syncB(w)
    enqueue(w.a, 'new', 'issue-7', returnedAt + 1)
    const again = tick(w.a, returnedAt + 30)
    assert.deepEqual(kinds(again), ['DISTRIBUTED'], JSON.stringify(again))
  })

  test('사람 없는 인스턴스에는 확인한 스펙과 기술 설계가 기준 브랜치에 있고 다음 단계가 구현이나 검증인 기능만 넘긴다', () => {
    const w = world()
    writeFileSync(w.a.machineConfig, JSON.stringify({ distribute: { instances: [{ id: B.id, unattended: true }] } }))
    setItems(w.a, [{ ...items(w.a)[0], feature: FOLDER }])
    const commit = (files: Record<string, string>, message: string) => {
      for (const [name, text] of Object.entries(files)) {
        mkdirSync(join(w.a.repo, FOLDER), { recursive: true })
        writeFileSync(join(w.a.repo, FOLDER, name), text)
      }
      gitA(w, w.a.repo, 'add', FOLDER)
      gitA(w, w.a.repo, 'commit', '-q', '-m', message)
      gitA(w, w.a.repo, 'push', '-q', 'origin', 'HEAD:refs/heads/main')
    }
    // 스펙을 아직 확인하지 않았다
    commit({ 'spec.md': '# 기능 A\n\n## 목표\n\n목표 첫 문장이다. 둘째 문장이다.\n' }, 'spec')
    enqueue(w.a, 'w1', 'feat-a', 0, { stage: 'implementation 1/1' })
    const undecided = tick(w.a, 10)
    assert.deepEqual(kinds(undecided), ['DISTRIBUTE-HELD'])
    assert.match(undecided.notices[0].text, /^feat-a needs-decision /)
    // 날짜 없는 확인 줄과 설계만 있으면 확인한 스펙이 아니다
    commit({ 'spec.md': '# 기능 A\n\n확인:\n\n## 목표\n\n목표 첫 문장이다. 둘째 문장이다.\n', 'design.md': '# 기술 설계\n' }, 'empty confirm')
    assert.deepEqual(tick(w.a, 10.5).notices, [], '이유가 같으면 다시 알리지 않는다')
    assert.equal(box(w).length, 0)
    gitA(w, w.a.repo, 'rm', '-q', join(FOLDER, 'design.md'))
    // 확인한 스펙만 있고 기술 설계가 없다
    commit({ 'spec.md': '# 기능 A\n\n확인: 2026-12-07\n\n## 목표\n\n목표 첫 문장이다. 둘째 문장이다.\n' }, 'confirm')
    assert.deepEqual(tick(w.a, 11).notices, [], '이유가 같으면 다시 알리지 않는다')
    assert.equal(box(w).length, 0)
    // 기술 설계까지 기준 브랜치에 올라오면 넘긴다
    commit({ 'design.md': '# 기술 설계\n' }, 'design')
    const sent = tick(w.a, 12)
    assert.deepEqual(kinds(sent), ['DISTRIBUTED'])
    assert.match(box(w)[0].body, /다음 단계 implementation 1\/1\. 목표 첫 문장이다\. 둘째 문장이다\.$/, '요약에 스펙 목표의 앞 두 문장을 붙인다')
  })

  test('사람 없는 인스턴스는 다음 단계가 스펙이나 기술 설계인 기능을 받지 않는다', () => {
    const w = world()
    writeFileSync(w.a.machineConfig, JSON.stringify({ distribute: { instances: [{ id: B.id, unattended: true }] } }))
    enqueue(w.a, 'w1', 'feat-a', 0, { stage: 'technical-design' })
    assert.match(tick(w.a, 10).notices[0].text, /^feat-a needs-decision /)
    assert.equal(box(w).length, 0)
  })

  const specText = (loop: string, body: string) => [
    '---', 'version: 1', 'kind: work', 'branch: fix/small', 'common: spec-common.md',
    'worker: {agent: claude, model: claude-opus-5-5, effort: medium, row: impl-explore, reason: 테스트}',
    'board: {none: 테스트}', loop, 'permissions: []', '---', body, '',
  ].join('\n')

  test('loop none 지시서는 사람 없는 인스턴스로 넘긴다', () => {
    const w = world()
    writeFileSync(w.a.machineConfig, JSON.stringify({ distribute: { instances: [{ id: B.id, unattended: true }] } }))
    const text = specText('loop: {none: 테스트}', '작은 고침 본문이다.')
    writeFileSync(join(w.a.repo, 'w1.md'), text)
    enqueue(w.a, 'w1', 'feat-a')
    const done = tick(w.a, 10)
    assert.deepEqual(kinds(done), ['DISTRIBUTED'], JSON.stringify(done))
    const [record] = readRecords(w.a.repo)
    assert.deepEqual(parseMessage(box(w)[0].subject, box(w)[0].body)?.specs, [text])
    const received = syncB(w)
    assert.match(String(received.stdout), /HANDOFF-RECEIVED/)
    const savedPath = join(w.b.repo, '.orch', 'specs', `spec-handoff-${record.id}.md`)
    assert.equal(readFileSync(savedPath, 'utf8'), text)
    assert.equal(readSpecFiles(join(w.b.repo, '.orch', 'specs')).files.some((file) => file.path === savedPath), true, '상주 루프가 읽는 spec- 이름이다')
  })

  test('기능 루프 지시서의 결정 전 단계는 보류한다', () => {
    const w = world()
    writeFileSync(w.a.machineConfig, JSON.stringify({ distribute: { instances: [{ id: B.id, unattended: true }] } }))
    writeFileSync(join(w.a.repo, 'w1.md'), specText('loop: {new: true, stages: spec}', '기능 루프 본문이다.'))
    enqueue(w.a, 'w1', 'feat-a', 0, { stage: 'spec' })
    const held = tick(w.a, 10)
    assert.match(held.notices[0].text, /^feat-a needs-decision /)
    assert.equal(box(w).length, 0)
  })

  test('지시서 읽기 실패는 보류한다', () => {
    const w = world()
    writeFileSync(w.a.machineConfig, JSON.stringify({ distribute: { instances: [{ id: B.id, unattended: true }] } }))
    enqueue(w.a, 'w1', 'feat-a', 0, { stage: 'implementation 1/1' })
    const held = tick(w.a, 10)
    assert.match(held.notices[0].text, /^feat-a needs-decision /)
    assert.equal(box(w).length, 0)
  })

  test('인계 메시지에 지시서 본문이 들어가고 이슈 본문에는 들어가지 않는다', () => {
    const w = world()
    writeFileSync(w.a.machineConfig, JSON.stringify({ distribute: { instances: [{ id: B.id, unattended: true }] } }))
    setItems(w.a, [{ id: 'feat-b', title: '이슈 없는 기능', status: 'wait' }])
    const sentence = '이 문장은 지시서에만 있다'
    const text = specText('loop: {none: 테스트}', sentence)
    writeFileSync(join(w.a.repo, 'w1.md'), text)
    enqueue(w.a, 'w1', 'feat-b')
    const done = tick(w.a, 10)
    assert.deepEqual(kinds(done), ['DISTRIBUTED'], JSON.stringify(done))
    const mail = box(w)[0]
    assert.equal(mail.body.includes(sentence), false)
    assert.deepEqual(parseMessage(mail.subject, mail.body)?.specs, [text])
    assert.deepEqual(readRecords(w.a.repo)[0].specs, [text])
    assert.equal((ghState(w).issues[`${SLUG}#8`].body ?? '').includes(sentence), false)
  })

  test('받은 지시서는 보드 항목과 공통 지시서 경로를 받는 쪽에 맞춘다', () => {
    const w = world()
    writeFileSync(w.a.machineConfig, JSON.stringify({ distribute: { instances: [{ id: B.id, unattended: true }] } }))
    const senderCommon = '/Users/sender/repo/.orch/specs/spec-common.md'
    const text = [
      '---', 'version: 1', 'kind: work', 'branch: fix/small', `common: ${senderCommon}`,
      'worker: {agent: claude, model: claude-opus-5-5, effort: medium, row: impl-explore, reason: 테스트}',
      'board: {id: feat-a}', 'loop: {none: 테스트}', 'permissions: []', '---', '작은 고침 본문이다.', '',
    ].join('\n')
    writeFileSync(join(w.a.repo, 'w1.md'), text)
    enqueue(w.a, 'w1', 'feat-a')
    const done = tick(w.a, 10)
    assert.deepEqual(kinds(done), ['DISTRIBUTED'], JSON.stringify(done))
    const [record] = readRecords(w.a.repo)
    assert.deepEqual(parseMessage(box(w)[0].subject, box(w)[0].body)?.specs, [text], '메시지에는 보낸 원문을 둔다')
    const received = syncB(w)
    assert.match(String(received.stdout), /HANDOFF-RECEIVED/)
    const savedPath = join(w.b.repo, '.orch', 'specs', `spec-handoff-${record.id}.md`)
    const saved = readFileSync(savedPath, 'utf8')
    const read = readSpecFrontmatter(saved)
    assert.equal(read.format, 'frontmatter', saved)
    if (read.format !== 'frontmatter') return
    assert.equal(read.meta.board.id, 'issue-7', '받은 보드 항목에 worker 가 붙게 id 를 바꾼다')
    assert.equal(read.meta.common, join(w.b.repo, '.orch', 'specs', 'spec-common.md'))
    assert.match(saved, /작은 고침 본문이다/)
    assert.equal(saved.includes(senderCommon), false)
    assert.equal(saved.includes('feat-a'), false)
  })

  const publishFeature = (w: World, folder: string, design: string) => {
    const spec = [
      '# 기능', '', '확인: 2026-12-10', '', '## 목표', '', '목표 문장이다.', '',
      '## 요구사항과 인수 조건', '', '| ID | 내용 |', '| --- | --- |', '| REQ1 | 한다 |', '',
    ].join('\n')
    mkdirSync(join(w.a.repo, folder), { recursive: true })
    writeFileSync(join(w.a.repo, folder, 'spec.md'), spec)
    writeFileSync(join(w.a.repo, folder, 'design.md'), design)
    gitA(w, w.a.repo, 'add', folder)
    gitA(w, w.a.repo, 'commit', '-q', '-m', 'feature')
    gitA(w, w.a.repo, 'push', '-q', 'origin', 'HEAD:refs/heads/main')
    const rows = items(w.a)
    rows[0].feature = folder
    setItems(w.a, rows)
  }
  const featureSpec = (folder: string, board = 'board: {id: feat-a, pr_row: 1}', stage = 'implementation 1/1') => [
    '---', 'version: 1', 'kind: work', 'branch: fix/small', 'common: spec-common.md',
    'worker: {agent: claude, model: claude-opus-5-5, effort: medium, row: impl-explore, reason: 테스트}',
    board,
    `loop: {spec: ${folder}/spec.md, stages: "${stage}"}`,
    'permissions: []', '---', '기능 구현 본문이다.', '',
  ].join('\n')

  test('받은 기능 지시서의 PR 줄은 기준 브랜치 설계 표로 받는 항목에 만든다', () => {
    const w = world()
    writeFileSync(w.a.machineConfig, JSON.stringify({ distribute: { instances: [{ id: B.id, unattended: true }] } }))
    const folder = 'docs/features/retarget-pr'
    publishFeature(w, folder, [
      '# 설계', '', '## PR 나눔', '',
      '| 번호 | 이름 | 맡는 요구사항 | 앞 PR |', '| --- | --- | --- | --- |', '| 1 | 구현 | REQ1 | - |', '',
    ].join('\n'))
    writeFileSync(join(w.a.repo, 'w1.md'), featureSpec(folder))
    enqueue(w.a, 'w1', 'feat-a', 0, { stage: 'implementation 1/1' })
    const done = tick(w.a, 10)
    assert.deepEqual(kinds(done), ['DISTRIBUTED'], JSON.stringify(done))
    const received = syncB(w)
    assert.match(String(received.stdout), /HANDOFF-RECEIVED/)
    assert.match(String(received.stdout), /HANDOFF-PR-ROWS issue-7 설계의 PR 나눔 표로 PR 줄 1 을 맞췄다/)
    const row = items(w.b)[0]
    const rows = row['pr-rows'] as Array<{ number: number }>
    assert.equal(rows.some((one) => one.number === 1), true, JSON.stringify(row['pr-rows']))
    const saved = readFileSync(join(w.b.repo, '.orch', 'specs', `spec-handoff-${readRecords(w.a.repo)[0].id}.md`), 'utf8')
    const read = readSpecFrontmatter(saved)
    assert.equal(read.format, 'frontmatter', saved)
    if (read.format === 'frontmatter') assert.equal(read.meta.board.pr_row, 1)
  })

  test('설계에 PR 나눔 표가 없으면 받은 지시서의 PR 줄을 뺀다', () => {
    const w = world()
    writeFileSync(w.a.machineConfig, JSON.stringify({ distribute: { instances: [{ id: B.id, unattended: true }] } }))
    const folder = 'docs/features/retarget-pr'
    publishFeature(w, folder, '# 설계\n\n## 구조\n\n표가 없다.\n')
    writeFileSync(join(w.a.repo, 'w1.md'), featureSpec(folder))
    enqueue(w.a, 'w1', 'feat-a', 0, { stage: 'implementation 1/1' })
    const done = tick(w.a, 10)
    assert.deepEqual(kinds(done), ['DISTRIBUTED'], JSON.stringify(done))
    const received = syncB(w)
    assert.match(String(received.stdout), /설계에 PR 나눔 표가 없다/)
    const saved = readFileSync(join(w.b.repo, '.orch', 'specs', `spec-handoff-${readRecords(w.a.repo)[0].id}.md`), 'utf8')
    const read = readSpecFrontmatter(saved)
    assert.equal(read.format, 'frontmatter', saved)
    if (read.format === 'frontmatter') assert.equal(read.meta.board.pr_row, undefined)
  })

  test('앞 PR이 이미 머지된 기능 인계는 받은 항목의 그 줄을 머지로 적는다', () => {
    const w = world()
    writeFileSync(w.a.machineConfig, JSON.stringify({ distribute: { instances: [{ id: B.id, unattended: true }] } }))
    const folder = 'docs/features/retarget-pr'
    publishFeature(w, folder, [
      '# 설계', '', '## PR 나눔', '',
      '| 번호 | 이름 | 맡는 요구사항 | 앞 PR |', '| --- | --- | --- | --- |',
      '| 1 | 앞 | REQ1 | - |', '| 2 | 뒤 | REQ1 | 1 |', '',
    ].join('\n'))
    writeFileSync(join(w.a.repo, 'w1.md'), featureSpec(folder, 'board: {id: feat-a, pr_row: 2}', 'implementation 2/2'))
    const sender = items(w.a)
    sender[0]['pr-rows'] = [
      { id: 'r1', number: 1, name: '앞', requirements: ['REQ1'], after: [], status: '머지됨', prs: [{ repo: '/Users/sender/repo', number: 11, merged: true }] },
      { id: 'r2', number: 2, name: '뒤', requirements: ['REQ1'], after: ['r1'], status: '계획 전', prs: [{ repo: '/Users/sender/repo', number: 12 }] },
    ]
    setItems(w.a, sender)
    enqueue(w.a, 'w1', 'feat-a', 0, { stage: 'implementation 2/2' })
    const done = tick(w.a, 10)
    assert.deepEqual(kinds(done), ['DISTRIBUTED'], JSON.stringify(done))
    const mail = box(w)[0]
    const message = parseMessage(mail.subject, mail.body)
    assert.deepEqual(message?.rows, [{ number: 1, pr: 11, merged: true }, { number: 2, pr: 12, merged: false }])
    assert.equal(mail.body.includes('/Users/sender'), false, '보낸 쪽 경로는 메시지에 없다')
    assert.equal(mail.body.includes('"merged"'), false, 'PR 줄 원문은 본문에 그대로 없다')
    const received = syncB(w)
    assert.match(String(received.stdout), /HANDOFF-PR-ROWS issue-7 설계의 PR 나눔 표로 PR 줄 2 을 맞췄다/)
    const row = items(w.b)[0]
    const rows = row['pr-rows'] as Array<{ number: number; status: string; prs: Array<{ repo: string; number: number; merged?: boolean }> }>
    const first = rows.find((one) => one.number === 1)
    const second = rows.find((one) => one.number === 2)
    assert.deepEqual(first?.prs, [{ repo: '', number: 11, merged: true }])
    assert.equal(first?.status, '머지됨')
    assert.deepEqual(second?.prs, [{ repo: '', number: 12 }])
    assert.notEqual(second?.status, '머지됨')
    assert.notEqual(row.status, 'done', '뒤 줄이 열려 있으면 항목을 끝내지 않는다')
  })

  test('PR 나눔 표가 없는 verify 지시서는 받은 항목에 그 단계 줄을 만든다', () => {
    const w = world()
    writeFileSync(w.a.machineConfig, JSON.stringify({ distribute: { instances: [{ id: B.id, unattended: true }] } }))
    const folder = 'docs/features/retarget-stage'
    publishFeature(w, folder, '# 설계\n\n## 구조\n\n표가 없다.\n')
    writeFileSync(join(w.a.repo, 'w1.md'), featureSpec(folder, 'board: {id: feat-a}', 'verify'))
    enqueue(w.a, 'w1', 'feat-a', 0, { stage: 'verify' })
    const done = tick(w.a, 10)
    assert.deepEqual(kinds(done), ['DISTRIBUTED'], JSON.stringify(done))
    const received = syncB(w)
    assert.match(String(received.stdout), /HANDOFF-STAGE issue-7 기능 단계 verify 줄을 만들었다/)
    const details = items(w.b)[0].details as Array<{ text: string }>
    assert.equal(details.some((line) => line.text.includes('기능 verify')), true, JSON.stringify(details))
  })

  test('표에 없는 PR 줄의 verify 지시서는 줄을 뺀 뒤에도 기능 단계 줄을 남긴다', () => {
    const w = world()
    writeFileSync(w.a.machineConfig, JSON.stringify({ distribute: { instances: [{ id: B.id, unattended: true }] } }))
    const folder = 'docs/features/retarget-stage'
    publishFeature(w, folder, [
      '# 설계', '', '## PR 나눔', '',
      '| 번호 | 이름 | 맡는 요구사항 | 앞 PR |', '| --- | --- | --- | --- |', '| 1 | 구현 | REQ1 | - |', '',
    ].join('\n'))
    writeFileSync(join(w.a.repo, 'w1.md'), featureSpec(folder, 'board: {id: feat-a, pr_row: 2}', 'verify'))
    enqueue(w.a, 'w1', 'feat-a', 0, { stage: 'verify' })
    const done = tick(w.a, 10)
    assert.deepEqual(kinds(done), ['DISTRIBUTED'], JSON.stringify(done))
    const received = syncB(w)
    assert.match(String(received.stdout), /표에 PR 줄 2 이 없다/)
    assert.match(String(received.stdout), /HANDOFF-STAGE issue-7 기능 단계 verify 줄을 만들었다/)
    const saved = readFileSync(join(w.b.repo, '.orch', 'specs', `spec-handoff-${readRecords(w.a.repo)[0].id}.md`), 'utf8')
    const read = readSpecFrontmatter(saved)
    assert.equal(read.format, 'frontmatter', saved)
    if (read.format === 'frontmatter') assert.equal(read.meta.board.pr_row, undefined)
    const row = items(w.b)[0]
    const details = row.details as Array<{ text: string }>
    assert.equal(details.some((line) => line.text.includes('기능 verify')), true, JSON.stringify(details))
    const rows = row['pr-rows'] as Array<{ number: number }>
    assert.equal(rows.some((one) => one.number === 1), true, JSON.stringify(row['pr-rows']))
  })

  test('비공개 낱말이 든 지시서는 넘기지 않는다', () => {
    for (const unattended of [true, false]) {
      const w = world()
      if (unattended) writeFileSync(w.a.machineConfig, JSON.stringify({ distribute: { instances: [{ id: B.id, unattended: true }] } }))
      writeFileSync(join(w.a.repo, 'w1.md'), specText('loop: {none: 테스트}', '본문에 secretword 가 있다.'))
      enqueue(w.a, 'w1', 'feat-a')
      const held = tick(w.a, 10)
      assert.deepEqual(kinds(held), ['DISTRIBUTE-HELD'], JSON.stringify(held))
      assert.match(held.notices[0].text, /^feat-a private-words /)
      assert.doesNotMatch(held.notices[0].text, /secretword/i)
      assert.equal(box(w).length, 0)
      assert.deepEqual(ledger(w.a), [])
      assert.deepEqual(tick(w.a, 11).notices, [])
    }
  })

  test('지시서 본문이 저장소 밖 파일이나 orch 폴더의 파일(상대 경로 포함)을 가리키면 넘기지 않고 한 번만 알린다', () => {
    const cases = (w: World) => {
      const outside = join(w.root, 'notes.md')
      writeFileSync(outside, '저장소 밖 근거\n')
      mkdirSync(join(w.a.repo, '.orch', 'handoff'), { recursive: true })
      const orch = join(w.a.repo, '.orch', 'handoff', 'evidence.md')
      writeFileSync(orch, 'orch 폴더 근거\n')
      mkdirSync(join(w.a.repo, '.orch', 'data', 'feat-a'), { recursive: true })
      writeFileSync(join(w.a.repo, '.orch', 'data', 'feat-a', 'plan.md'), '계획\n')
      return [outside, orch, '.orch/data/feat-a/plan.md']
    }
    for (const index of [0, 1, 2]) {
      const w = world()
      const target = cases(w)[index]
      writeFileSync(join(w.a.repo, 'w1.md'), specText('loop: {none: 테스트}', `근거는 ${target} 에 있다.`))
      enqueue(w.a, 'w1', 'feat-a')
      const held = tick(w.a, 10)
      assert.deepEqual(kinds(held), ['DISTRIBUTE-HELD'], JSON.stringify(held))
      assert.match(held.notices[0].text, /^feat-a local-file /)
      assert.ok(held.notices[0].text.includes(target), held.notices[0].text)
      assert.equal(box(w).length, 0, '인계를 보내지 않는다')
      assert.deepEqual(ledger(w.a), [], '넘김 장부에 예약하지 않는다')
      assert.deepEqual(tick(w.a, 11).notices, [], '같은 이유는 다시 알리지 않는다')
    }
  })

  test('지시서 본문이 git 이 무시하지 않는 저장소 안 파일만 가리키면 그대로 넘긴다', () => {
    const w = world()
    writeFileSync(w.a.machineConfig, JSON.stringify({ distribute: { instances: [{ id: B.id, unattended: true }] } }))
    writeFileSync(join(w.a.repo, 'tracked.md'), '저장소 안 근거\n')
    writeFileSync(join(w.a.repo, 'w1.md'), specText('loop: {none: 테스트}', `근거는 ${join(w.a.repo, 'tracked.md')} 와 tracked.md, ./tracked.md 에 있다.`))
    enqueue(w.a, 'w1', 'feat-a')
    assert.deepEqual(kinds(tick(w.a, 10)), ['DISTRIBUTED'])
  })
})
