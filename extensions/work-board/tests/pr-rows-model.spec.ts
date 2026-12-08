// PR 줄의 공용 규칙(modules/work-board/pr-rows.ts)을 보드 파일 없이 본다
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { applyTable, handLineRow, hiddenStageLine, mergeRowPr, pickRow, reconcileRows, rowText, rowViews, rowsItemDone, rowsOfPr, rowsProgress, settleRows, type PrRow, type TableRow } from '../../../modules/work-board/pr-rows.ts'
import { prRowsRev } from '../../../modules/work-board/item.ts'

const entry = (number: number, name: string, predecessors: number[] = []): TableRow => ({ number, name, requirements: [`REQ${number}`], predecessors })
const row = (over: Partial<PrRow>): PrRow => ({ id: 'r1', number: 1, name: '저장', requirements: [], after: [], status: '계획 전', prs: [], ...over })
const itemOf = (table: TableRow[], workers: Record<string, unknown>[] = []) => {
  const item: Record<string, unknown> = { id: 'a', workers }
  applyTable(item, table, 'c1')
  return item
}
const rowsOf = (item: Record<string, unknown>) => item['pr-rows'] as PrRow[]

test('PR 줄 글은 PR 번호, 이름, 실제 PR, 상태 순이고 기다림이 없으면 기다림 칸이 없다', () => {
  assert.equal(rowText(row({ number: 2, name: '화면', prs: [{ repo: '', number: 1109 }], status: '리뷰 대기' })), 'PR2 화면 #1109 · 리뷰 대기')
  assert.equal(rowText(row({ status: '계획 전' })), 'PR1 저장 · 계획 전')
  assert.equal(rowText(row({ status: '차례 전', wait: 'PR1 머지', number: 2 })), 'PR2 저장 · 차례 전 · 기다림: PR1 머지')
  // 한 줄에 실제 PR 이 둘이면 번호를 함께 적는다
  assert.equal(rowText(row({ prs: [{ repo: '', number: 11 }, { repo: '', number: 12, merged: true }], status: 'CI 대기' })), 'PR1 저장 #11, #12 · CI 대기')
  // 표에서 빠진 줄은 머리 없이 옛 이름으로 보인다
  assert.equal(rowText(row({ number: null, was: 2, prs: [{ repo: '', number: 102 }], status: '리뷰 대기' })), '저장 #102 · 리뷰 대기')
})

test('진행 문구가 있으면 자동 상태 대신 보이고, 적은 뒤 상태가 바뀌면 지금 상태가 괄호로 붙으며, 적은 기다림이 기본 기다림을 덮는다', () => {
  const written = row({ status: '리뷰 대기', progress: { text: '토큰 저장 구현 끝, 인수 검증 중', status: '리뷰 대기' } })
  assert.equal(rowText(written), 'PR1 저장 · 토큰 저장 구현 끝, 인수 검증 중')
  assert.equal(rowText({ ...written, status: '머지 대기' }), 'PR1 저장 · 토큰 저장 구현 끝, 인수 검증 중 (머지 대기)')
  assert.equal(rowText(row({ status: 'CI 대기', wait: '#11 Tests 실패', 'wait-note': '배포 뒤 첫 실제 확인' })), 'PR1 저장 · CI 대기 · 기다림: 배포 뒤 첫 실제 확인')
})

test('자동 상태는 앞 PR 이 남으면 차례 전, 워커가 없으면 계획 전, 워커가 붙으면 작업 중, 열린 PR 이 있으면 그 상태다', () => {
  const item = itemOf([entry(1, '저장'), entry(2, '화면', [1])], [{ worktree: 'w1', status: 'working', 'pr-row': 'r1' }])
  assert.deepEqual(rowsOf(item).map((one) => [one.status, one.wait ?? null]), [['작업 중', null], ['차례 전', 'PR1 머지']])
  rowsOf(item)[0].prs.push({ repo: '', number: 11 })
  rowsOf(item)[0].open = { status: 'CI 대기', wait: '#11 Tests 실패' }
  settleRows(item)
  assert.deepEqual([rowsOf(item)[0].status, rowsOf(item)[0].wait], ['CI 대기', '#11 Tests 실패'])
  // 결정 질문은 담당 워커가 일하는 동안만 센다
  rowsOf(item)[0].decision = true
  settleRows(item)
  assert.equal(rowsOf(item)[0].status, '사용자 결정 대기');
  (item.workers as Record<string, unknown>[])[0].status = 'done'
  settleRows(item)
  assert.equal(rowsOf(item)[0].status, 'CI 대기')
  // 워커가 끝났고 열린 PR 조회 값도 없으면 계획 전으로 돌아간다
  delete rowsOf(item)[0].open
  settleRows(item)
  assert.equal(rowsOf(item)[0].status, '계획 전')
})

test('줄의 실제 PR 이 모두 머지돼야 머지됨이고, 그때 문구와 기다림이 지워지고 뒤 줄의 차례가 온다', () => {
  const item = itemOf([entry(1, '저장'), entry(2, '화면', [1])])
  const first = rowsOf(item)[0]
  first.prs.push({ repo: '/repo', number: 11 }, { repo: '/repo', number: 12 })
  first.progress = { text: '둘로 나눔', status: '계획 전' }
  first['wait-note'] = '리뷰'
  assert.equal(mergeRowPr(item, '/repo', 11).length, 1)
  assert.equal(first.status === '머지됨', false)
  assert.equal(rowsOf(item)[1].status, '차례 전')
  mergeRowPr(item, '/repo', 12)
  assert.deepEqual([first.status, first.progress, first['wait-note']], ['머지됨', undefined, undefined])
  assert.equal(rowsOf(item)[1].status, '계획 전')
  assert.deepEqual(mergeRowPr(item, '/repo', 99), [])
})

test('머지된 줄이 하나면 그대로 보이고 둘 이상이면 한 줄로 묶이며 진행률은 PR 수로 센다', () => {
  const item = itemOf([entry(1, '저장'), entry(2, '화면', [1]), entry(3, '알림', [2])])
  rowsOf(item)[0].prs.push({ repo: '', number: 1060, merged: true })
  settleRows(item)
  assert.deepEqual(rowViews(item).map((view) => view.text), ['PR1 저장 #1060 · 머지됨', 'PR2 화면 · 계획 전', 'PR3 알림 · 차례 전 · 기다림: PR2 머지'])
  rowsOf(item)[1].prs.push({ repo: '', number: 1100, merged: true })
  settleRows(item)
  assert.deepEqual(rowViews(item).map((view) => view.text), ['머지됨: PR1 #1060, PR2 #1100', 'PR3 알림 · 계획 전'])
  assert.deepEqual(rowsProgress(item), [2, 3])
  assert.equal(rowsItemDone(item, 0), false)
  rowsOf(item)[2].prs.push({ repo: '', number: 1109, merged: true })
  settleRows(item)
  assert.equal(rowsItemDone(item, 0), true)
  // 다른 미완료 단계가 남으면 끝내지 않는다
  assert.equal(rowsItemDone(item, 1), false)
})

test('표가 바뀌면 이름으로 맞추고, 빠진 줄은 머지됨과 열린 PR 줄만 옛 순번을 남긴 채 표 뒤에 남긴다', () => {
  const old = [
    row({ id: 'r1', number: 1, name: '저장', prs: [{ repo: '', number: 11, merged: true }], status: '머지됨' }),
    row({ id: 'r2', number: 2, name: '화면', prs: [{ repo: '', number: 12 }], after: ['r1'] }),
    row({ id: 'r3', number: 3, name: '알림', after: ['r2'] }),
    row({ id: 'r4', number: 4, name: '검색', prs: [{ repo: '', number: 14 }], progress: { text: '리뷰 중', status: '리뷰 대기' } }),
  ]
  const { rows, kept, removed } = reconcileRows(old, [entry(1, '보관'), entry(2, '검색', [1])])
  assert.deepEqual(rows.map((one) => [one.id, one.number, one.was ?? null, one.name]), [['r5', 1, null, '보관'], ['r4', 2, null, '검색'], ['r1', null, 1, '저장'], ['r2', null, 2, '화면']])
  // 맞춘 줄은 PR 과 문구를 그대로 가지고 앞 PR 만 새 표를 따른다
  assert.deepEqual([rows[1].prs[0].number, rows[1].progress?.text, rows[1].after], [14, '리뷰 중', ['r5']])
  assert.deepEqual(kept.map((one) => one.id), ['r2'])
  assert.deepEqual(removed.map((one) => one.id), ['r3'])
})

test('줄을 고를 때 번호와 PR 이 가리키는 줄이 다르면 이유를 돌려주고, 저장소가 다른 같은 번호의 PR 은 다른 PR 로 본다', () => {
  const item = itemOf([entry(1, '저장'), entry(2, '화면', [1])])
  rowsOf(item)[0].prs.push({ repo: '/repo-a', number: 7 })
  assert.equal((pickRow(item, { pr: 7, repo: '/repo-a' }) as PrRow).id, 'r1')
  assert.match(String(pickRow(item, { number: 2, pr: 7, repo: '/repo-a' })), /PR 줄 PR2 과 PR #7 가 걸린 줄 PR1 이 다르다/)
  assert.deepEqual(rowsOfPr(item, '/repo-b', 7), [])
  // 저장소를 모르는 조회는 번호만 본다
  assert.equal(rowsOfPr(item, '', 7).length, 1)
  // 앞서 배정된 줄이 있으면 다시 띄울 때 그 줄을 유지한다
  assert.equal((pickRow(item, { keep: 'r2' }) as PrRow).id, 'r2')
  assert.equal((pickRow(item, {}) as PrRow).id, 'r1')
})

test('일반 줄이 PR 줄의 번호, 이름, 실제 PR 을 진행 낱말과 함께 쓰면 그 줄을 찾고, 진행이 아닌 메모는 찾지 않는다', () => {
  const item = itemOf([entry(1, '저장'), entry(2, '화면', [1])])
  rowsOf(item)[1].prs.push({ repo: '', number: 1100 })
  assert.equal(handLineRow(item, 'PR1 #1060, PR2 #1100 머지')?.id, 'r1')
  assert.equal(handLineRow(item, '#1100 리뷰 통과')?.id, 'r2')
  assert.equal(handLineRow(item, '화면 PR opened')?.id, 'r2')
  assert.equal(handLineRow(item, 'PR2 뒤 배포 확인'), null)
  assert.equal(handLineRow(item, 'PR12 머지'), null)
  assert.equal(handLineRow({ id: 'b' }, 'PR1 머지'), null)
})

test('PR 줄이 있는 항목만 구현 이후 자동 단계 줄을 숨기고, 자동 상태만 바뀐 것은 지문을 바꾸지 않는다', () => {
  const item = itemOf([entry(1, '저장')])
  assert.equal(hiddenStageLine(item, '3. [ask] 기능 implementation 1/1'), true)
  assert.equal(hiddenStageLine(item, '4. 기능 verify: 인수 확인'), true)
  assert.equal(hiddenStageLine(item, '2. 기능 technical-design'), false)
  assert.equal(hiddenStageLine(item, '5. 배포 뒤 확인'), false)
  assert.equal(hiddenStageLine({ id: 'b' }, '3. 기능 implementation 1/1'), false)
  const rev = prRowsRev(item)
  rowsOf(item)[0].open = { status: 'CI 대기' }
  settleRows(item)
  assert.equal(prRowsRev(item), rev)
  rowsOf(item)[0]['wait-note'] = '확인'
  assert.notEqual(prRowsRev(item), rev)
})
