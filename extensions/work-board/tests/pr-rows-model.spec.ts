// PR 줄의 공용 규칙(modules/work-board/pr-rows.ts)을 보드 파일 없이 본다
import assert from "node:assert/strict"
import { test } from "node:test"
import {
  applyTable,
  branchRowNumber,
  detachRowPr,
  handLineRow,
  hiddenStageLine,
  mergeRowPr,
  moveRowPr,
  pickRow,
  stagePart,
  reconcileRows,
  rowPaneText,
  rowText,
  rowViews,
  rowsItemDone,
  rowsOfPr,
  rowsProgress,
  settleRows,
  type PrRow,
  type TableRow,
} from "../../../modules/work-board/pr-rows.ts"
import { prRowsRev } from "../../../modules/work-board/item.ts"

const entry = (number: number, name: string, predecessors: number[] = []): TableRow => ({ number, name, requirements: [`REQ${number}`], predecessors })
const row = (over: Partial<PrRow>): PrRow => ({ id: "r1", number: 1, name: "저장", requirements: [], after: [], status: "계획 전", prs: [], ...over })

const itemOf = (table: TableRow[], workers: Record<string, unknown>[] = []) => {
  const item: Record<string, unknown> = { id: "a", workers }
  applyTable(item, table, "c1")
  return item
}

const rowsOf = (item: Record<string, unknown>) => item["pr-rows"] as PrRow[]

test("PR 줄 글은 PR 번호, 이름, 실제 PR, 상태 순이고 기다림이 없으면 기다림 칸이 없다", () => {
  assert.equal(rowText(row({ number: 2, name: "화면", prs: [{ repo: "", number: 1109 }], status: "리뷰 대기" })), "PR2 화면 #1109 · 리뷰 대기")
  assert.equal(rowText(row({ status: "계획 전" })), "PR1 저장 · 계획 전")
  assert.equal(rowText(row({ status: "차례 전", wait: "PR1 머지", number: 2 })), "PR2 저장 · 차례 전 · 기다림: PR1 머지")
  // 한 줄에 실제 PR 이 둘이면 번호를 함께 적는다
  assert.equal(
    rowText(
      row({
        prs: [
          { repo: "", number: 11 },
          { repo: "", number: 12, merged: true },
        ],
        status: "CI 대기",
      }),
    ),
    "PR1 저장 #11, #12 · CI 대기",
  )
  // 표에서 빠진 줄은 머리 없이 옛 이름으로 보인다
  assert.equal(rowText(row({ number: null, was: 2, prs: [{ repo: "", number: 102 }], status: "리뷰 대기" })), "저장 #102 · 리뷰 대기")
})

test("보드 창의 줄은 사용자 결정 대기 상태를 보일 때 같은 뜻의 기다림을 빼고, 저장한 값과 보드 명령의 글은 그대로 둔다", () => {
  const waiting = row({ status: "사용자 결정 대기", wait: "사용자 결정", decision: true })
  assert.equal(rowPaneText(waiting), "PR1 저장 · 사용자 결정 대기")
  assert.equal(rowText(waiting), "PR1 저장 · 사용자 결정 대기 · 기다림: 사용자 결정")
  assert.equal(waiting.wait, "사용자 결정")
  // 다른 것을 기다린다고 적었으면 남긴다
  assert.equal(rowPaneText({ ...waiting, "wait-note": "기획 답" }), "PR1 저장 · 사용자 결정 대기 · 기다림: 기획 답")
  // 진행 문구가 상태를 대신하면 기다림이 유일한 안내라 남기고, 상태가 괄호로 붙으면 뺀다
  assert.equal(rowPaneText({ ...waiting, progress: { text: "문구 작성 중", status: "사용자 결정 대기" } }), "PR1 저장 · 문구 작성 중 · 기다림: 사용자 결정")
  assert.equal(rowPaneText({ ...waiting, progress: { text: "문구 작성 중", status: "작업 중" } }), "PR1 저장 · 문구 작성 중 (사용자 결정 대기)")
  // 다른 상태의 기다림은 그대로다
  assert.equal(rowPaneText(row({ status: "차례 전", wait: "PR1 머지", number: 2 })), "PR2 저장 · 차례 전 · 기다림: PR1 머지")
})

test("진행 문구가 있으면 자동 상태 대신 보이고, 적은 뒤 상태가 바뀌면 지금 상태가 괄호로 붙으며, 적은 기다림이 기본 기다림을 덮는다", () => {
  const written = row({ status: "리뷰 대기", progress: { text: "토큰 저장 구현 끝, 인수 검증 중", status: "리뷰 대기" } })
  assert.equal(rowText(written), "PR1 저장 · 토큰 저장 구현 끝, 인수 검증 중")
  assert.equal(rowText({ ...written, status: "머지 대기" }), "PR1 저장 · 토큰 저장 구현 끝, 인수 검증 중 (머지 대기)")
  assert.equal(rowText(row({ status: "CI 대기", wait: "#11 Tests 실패", "wait-note": "배포 뒤 첫 실제 확인" })), "PR1 저장 · CI 대기 · 기다림: 배포 뒤 첫 실제 확인")
})

test("자동 상태는 앞 PR 이 남으면 차례 전, 워커가 없으면 계획 전, 워커가 붙으면 작업 중, 열린 PR 이 있으면 그 상태다", () => {
  const item = itemOf([entry(1, "저장"), entry(2, "화면", [1])], [{ worktree: "w1", status: "working", "pr-row": "r1" }])
  assert.deepEqual(
    rowsOf(item).map((one) => [one.status, one.wait ?? null]),
    [
      ["작업 중", null],
      ["차례 전", "PR1 머지"],
    ],
  )
  rowsOf(item)[0].prs.push({ repo: "", number: 11 })
  rowsOf(item)[0].open = { status: "CI 대기", wait: "#11 Tests 실패" }
  settleRows(item)
  assert.deepEqual([rowsOf(item)[0].status, rowsOf(item)[0].wait], ["CI 대기", "#11 Tests 실패"])
  // 결정 질문은 담당 워커가 일하는 동안만 센다
  rowsOf(item)[0].decision = true
  settleRows(item)
  assert.equal(rowsOf(item)[0].status, "사용자 결정 대기")
  ;(item.workers as Record<string, unknown>[])[0].status = "done"
  settleRows(item)
  assert.equal(rowsOf(item)[0].status, "CI 대기")
  // 워커가 끝났고 열린 PR 조회 값도 없으면 계획 전으로 돌아간다
  delete rowsOf(item)[0].open
  settleRows(item)
  assert.equal(rowsOf(item)[0].status, "계획 전")
})

test("줄의 실제 PR 이 모두 머지돼야 머지됨이고, 그때 문구와 기다림이 지워지고 뒤 줄의 차례가 온다", () => {
  const item = itemOf([entry(1, "저장"), entry(2, "화면", [1])])
  const first = rowsOf(item)[0]
  first.prs.push({ repo: "/repo", number: 11 }, { repo: "/repo", number: 12 })
  first.progress = { text: "둘로 나눔", status: "계획 전" }
  first["wait-note"] = "리뷰"
  assert.equal(mergeRowPr(item, "/repo", 11).length, 1)
  assert.equal(first.status === "머지됨", false)
  assert.equal(rowsOf(item)[1].status, "차례 전")
  mergeRowPr(item, "/repo", 12)
  assert.deepEqual([first.status, first.progress, first["wait-note"]], ["머지됨", undefined, undefined])
  assert.equal(rowsOf(item)[1].status, "계획 전")
  assert.deepEqual(mergeRowPr(item, "/repo", 99), [])
})

test("머지된 줄이 하나면 그대로 보이고 둘 이상이면 한 줄로 묶이며 진행률은 PR 수로 센다", () => {
  const item = itemOf([entry(1, "저장"), entry(2, "화면", [1]), entry(3, "알림", [2])])
  rowsOf(item)[0].prs.push({ repo: "", number: 1060, merged: true })
  settleRows(item)
  assert.deepEqual(
    rowViews(item).map((view) => view.text),
    ["PR1 저장 #1060 · 머지됨", "PR2 화면 · 계획 전", "PR3 알림 · 차례 전 · 기다림: PR2 머지"],
  )
  rowsOf(item)[1].prs.push({ repo: "", number: 1100, merged: true })
  settleRows(item)
  assert.deepEqual(
    rowViews(item).map((view) => view.text),
    ["머지됨: PR1 #1060, PR2 #1100", "PR3 알림 · 계획 전"],
  )
  assert.deepEqual(rowsProgress(item), [2, 3])
  assert.equal(rowsItemDone(item, 0), false)
  rowsOf(item)[2].prs.push({ repo: "", number: 1109, merged: true })
  settleRows(item)
  assert.equal(rowsItemDone(item, 0), true)
  // 다른 미완료 단계가 남으면 끝내지 않는다
  assert.equal(rowsItemDone(item, 1), false)
})

test("표가 바뀌면 이름으로 맞추고, 빠진 줄은 머지됨과 열린 PR 줄만 옛 순번을 남긴 채 표 뒤에 남긴다", () => {
  const old = [
    row({ id: "r1", number: 1, name: "저장", prs: [{ repo: "", number: 11, merged: true }], status: "머지됨" }),
    row({ id: "r2", number: 2, name: "화면", prs: [{ repo: "", number: 12 }], after: ["r1"] }),
    row({ id: "r3", number: 3, name: "알림", after: ["r2"] }),
    row({ id: "r4", number: 4, name: "검색", prs: [{ repo: "", number: 14 }], progress: { text: "리뷰 중", status: "리뷰 대기" } }),
  ]
  const { rows, kept, removed } = reconcileRows(old, [entry(1, "보관"), entry(2, "검색", [1])])
  assert.deepEqual(
    rows.map((one) => [one.id, one.number, one.was ?? null, one.name]),
    [
      ["r5", 1, null, "보관"],
      ["r4", 2, null, "검색"],
      ["r1", null, 1, "저장"],
      ["r2", null, 2, "화면"],
    ],
  )
  // 맞춘 줄은 PR 과 문구를 그대로 가지고 앞 PR 만 새 표를 따른다
  assert.deepEqual([rows[1].prs[0].number, rows[1].progress?.text, rows[1].after], [14, "리뷰 중", ["r5"]])
  assert.deepEqual(
    kept.map((one) => one.id),
    ["r2"],
  )
  assert.deepEqual(
    removed.map((one) => one.id),
    ["r3"],
  )
})

test("줄을 고를 때 번호와 PR 이 가리키는 줄이 다르면 이유를 돌려주고, 저장소가 다른 같은 번호의 PR 은 다른 PR 로 본다", () => {
  const item = itemOf([entry(1, "저장"), entry(2, "화면", [1])])
  rowsOf(item)[0].prs.push({ repo: "/repo-a", number: 7 })
  assert.equal((pickRow(item, { pr: 7, repo: "/repo-a" }) as PrRow).id, "r1")
  assert.match(String(pickRow(item, { number: 2, pr: 7, repo: "/repo-a" })), /PR 줄 PR2 과 PR #7 가 걸린 줄 PR1 이 다르다/)
  assert.deepEqual(rowsOfPr(item, "/repo-b", 7), [])
  // 저장소를 모르는 조회는 번호만 본다
  assert.equal(rowsOfPr(item, "", 7).length, 1)
  // 앞서 배정된 줄이 있으면 다시 띄울 때 그 줄을 유지한다
  assert.equal((pickRow(item, { keep: "r2" }) as PrRow).id, "r2")
})

test("줄을 고를 근거는 지시서 번호, PR, 맡던 줄, 브랜치 이름의 -prN, 설계 PR 나눔 번호 순이고, 근거가 없으면 맨 앞 줄로 추측하지 않고 null 이다", () => {
  const item = itemOf([entry(1, "저장"), entry(2, "화면", [1]), entry(3, "알림", [1, 2])])
  // 근거가 없으면 고르지 않는다. 예전에는 맨 앞 미머지 줄(r1)에 붙어 문서 PR 이 구현 줄에 걸렸다
  assert.equal(pickRow(item, {}), null)
  assert.equal(pickRow(item, { branch: "jon890/handoff-screen-docs" }), null)
  assert.equal((pickRow(item, { branch: "jon890/handoff-screen-pr2" }) as PrRow).id, "r2")
  assert.equal((pickRow(item, { part: 3 }) as PrRow).id, "r3")
  // 브랜치 이름이 설계 나눔 번호보다 앞서고, 지시서 번호는 둘보다 앞선다
  assert.equal((pickRow(item, { branch: "feat/a-pr2", part: 3 }) as PrRow).id, "r2")
  assert.equal((pickRow(item, { number: 1, branch: "feat/a-pr2", part: 3 }) as PrRow).id, "r1")
  assert.equal((pickRow(item, { keep: "r3", branch: "feat/a-pr2" }) as PrRow).id, "r3")
  // 근거가 가리키는 줄이 표에 없으면 있는 줄과 함께 이유를 돌려준다
  assert.match(String(pickRow(item, { branch: "feat/a-pr9" })), /브랜치 이름 feat\/a-pr9 의 PR 번호 9 에 맞는 PR 줄이 없다\. 있는 줄: 1 저장, 2 화면, 3 알림/)
  assert.match(String(pickRow(item, { part: 7 })), /설계 PR 나눔 번호 7 에 맞는 PR 줄이 없다/)
})

test("브랜치 이름은 마지막 -prN 을 읽고, 단계 글은 기능 implementation N/M 의 N 만 설계 나눔 번호로 읽는다", () => {
  assert.equal(branchRowNumber("jon890/fb-pr1-board-pr3"), 3)
  assert.equal(branchRowNumber("jon890/feat-pr12"), 12)
  assert.equal(branchRowNumber("jon890/fb-board-pr-rows"), undefined)
  assert.equal(branchRowNumber("jon890/pr2"), undefined)
  assert.equal(branchRowNumber(null), undefined)
  assert.equal(stagePart(["기능 implementation 2/4"]), 2)
  assert.equal(stagePart(["[ask] 기능 implementation 3/4"]), 3)
  assert.equal(stagePart(["기능 verify"]), undefined)
  assert.equal(stagePart(undefined), undefined)
})

test("PR 을 다른 줄로 옮기면 걸린 줄에서 떼어 대상 줄에 머지 여부를 지닌 채 걸고, 어느 줄에도 없던 PR 은 주어진 머지 여부로 건다", () => {
  const item = itemOf([entry(1, "저장"), entry(2, "화면", [1])])
  const [first, second] = rowsOf(item)
  first.prs.push({ repo: "/repo", number: 1682, merged: true })
  const moved = moveRowPr(item, second, "/repo", 1682, false)
  assert.deepEqual([moved.from.map((one) => one.id), moved.changed], [["r1"], true])
  assert.deepEqual([first.prs, second.prs], [[], [{ repo: "/repo", number: 1682, merged: true }]])
  // 줄에 없던 머지 PR 을 걸면 머지로 적는다
  assert.equal(moveRowPr(item, first, "/repo", 1665, true).changed, true)
  assert.deepEqual(first.prs, [{ repo: "/repo", number: 1665, merged: true }])
  // 이미 그 줄에만 걸려 있으면 바뀐 것이 없다
  assert.equal(moveRowPr(item, first, "/repo", 1665, true).changed, false)
  assert.equal(detachRowPr(first, "/repo", 1665), true)
  assert.equal(detachRowPr(first, "/repo", 1665), false)
})

test("PR 줄이 모두 머지되면 끝나지 않은 기능 verify, docs-consolidate 줄만 숨기지 않고, 끝난 줄과 구현 단계 줄과 끝났는지 모르는 줄은 그대로 숨긴다", () => {
  const item = itemOf([entry(1, "저장")])
  rowsOf(item)[0].prs.push({ repo: "", number: 101, merged: true })
  assert.equal(hiddenStageLine(item, "4. 기능 verify", false), false)
  assert.equal(hiddenStageLine(item, "5. [ask] 기능 docs-consolidate: 공통 후보", false), false)
  assert.equal(hiddenStageLine(item, "4. 기능 verify", true), true)
  assert.equal(hiddenStageLine(item, "3. 기능 implementation 1/1", false), true)
  assert.equal(hiddenStageLine(item, "4. 기능 verify"), true)
})

test("일반 줄이 PR 줄의 번호, 이름, 실제 PR 을 진행 낱말과 함께 쓰면 그 줄을 찾고, 진행이 아닌 메모는 찾지 않는다", () => {
  const item = itemOf([entry(1, "저장"), entry(2, "화면", [1])])
  rowsOf(item)[1].prs.push({ repo: "", number: 1100 })
  assert.equal(handLineRow(item, "PR1 #1060, PR2 #1100 머지")?.id, "r1")
  assert.equal(handLineRow(item, "#1100 리뷰 통과")?.id, "r2")
  assert.equal(handLineRow(item, "화면 PR opened")?.id, "r2")
  assert.equal(handLineRow(item, "PR2 뒤 배포 확인"), null)
  assert.equal(handLineRow(item, "PR12 머지"), null)
  assert.equal(handLineRow({ id: "b" }, "PR1 머지"), null)
})

test("PR 줄이 있는 항목만 구현 이후 자동 단계 줄을 숨기고, 자동 상태만 바뀐 것은 지문을 바꾸지 않는다", () => {
  const item = itemOf([entry(1, "저장")])
  assert.equal(hiddenStageLine(item, "3. [ask] 기능 implementation 1/1"), true)
  assert.equal(hiddenStageLine(item, "3. [auto] 기능 implementation 1/1 (앞 사건: #5 merge)"), true)
  assert.equal(hiddenStageLine(item, "4. 기능 verify: 인수 확인"), true)
  assert.equal(hiddenStageLine(item, "2. 기능 technical-design"), false)
  assert.equal(hiddenStageLine(item, "5. 배포 뒤 확인"), false)
  assert.equal(hiddenStageLine({ id: "b" }, "3. 기능 implementation 1/1"), false)
  // PR 줄이 남아 있으면 끝나지 않은 기능 verify 도 숨긴다
  assert.equal(hiddenStageLine(item, "4. 기능 verify", false), true)
  const rev = prRowsRev(item)
  rowsOf(item)[0].open = { status: "CI 대기" }
  settleRows(item)
  assert.equal(prRowsRev(item), rev)
  rowsOf(item)[0]["wait-note"] = "확인"
  assert.notEqual(prRowsRev(item), rev)
})
