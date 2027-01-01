// 보드 맞추기의 PR 연결, 머지 반영, 마지막 PR 판정, 마일스톤 항목을 본다. 준비 도구는 board-sync-world.ts 에 있다.

import assert from "node:assert/strict"
import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { basename, join } from "node:path"
import { describe, test } from "node:test"
import { tmp, board, states, run, sync, load, step, worker, git, gitRepo } from "../../tests/helpers/board-sync-world.ts"
import type { Json } from "../../tests/helpers/board-sync-world.ts"
import { tagFirst } from "../../tests/helpers/tag-first-git.ts"
import { MemoryGit } from "../../../../modules/testkit/git-memory.ts"
import { MemoryGitHub } from "../../tests/fixtures/github-memory-model.ts"
import { ghArgv } from "../lib/github/gh-port.ts"
import { withGitHub } from "../lib/github/port.ts"
import type { PrFacts, PrListQuery, PrRow } from "../lib/github/types.ts"
import { PrLookup } from "../lib/pr/pr-lookup.ts"
import { notifyAuto } from "../lib/board/board-auto-notice.ts"
import { main } from "./board-sync.ts"

describe("board-sync", () => {
  test("리뷰 완료 보고는 PR 이 열려 있어도 리뷰 항목의 남은 단계를 끝낸다", async () => {
    states["7"] = "OPEN"
    const result = await sync([{ id: "review-pr-7", status: "doing", details: ["1. 리뷰", "2. 결과 보고"], worktree: "review" }], ["--completed-reviews", "[7]"])
    assert.equal(result.code, 0, result.result.stderr)
    assert.equal(result.board["review-pr-7"].status, "done")
    assert.ok((result.board["review-pr-7"].details as Json[]).every((detail) => detail.done))
  })

  test("대상 PR 이 머지되면 PR 칸이 빈 리뷰 항목도 끝내고 열린 리뷰는 남긴다", async () => {
    states["7"] = "MERGED"
    states["8"] = "OPEN"
    const result = await sync([
      { id: "review-pr-7", status: "doing", details: ["1. 리뷰", "2. 결과 보고"] },
      { id: "review-pr-8", status: "doing", details: ["1. 리뷰"] },
    ])
    assert.equal(result.code, 0, result.result.stderr)
    assert.equal(result.board["review-pr-7"].status, "done")
    assert.equal(result.board["review-pr-8"].status, "doing")
  })

  test("리뷰 대상 PR 이 머지되면 대기 표시만 떼고 다음 동기화에도 결과 정리를 남긴다", async () => {
    const details = ["1. 리뷰", "2. [wait: #7 머지] 결과 정리"]
    const row = (extra: string[] = []) => [{ id: "review-pr-7", status: "doing", details: [...details, ...extra] }]

    states["7"] = "OPEN"
    const open = await sync(row(), ["--completed-reviews", "[7]"])
    assert.equal(open.board["review-pr-7"].status, "doing")

    states["7"] = "MERGED"
    states["8"] = "OPEN"
    const merged = await sync(row())
    const next = await sync([merged.board["review-pr-7"]])
    for (const result of [merged, next]) {
      assert.equal(result.board["review-pr-7"].status, "doing")
      assert.deepEqual(result.board["review-pr-7"].details, [step("1. 리뷰", true), step("2. 결과 정리", false)])
    }

    const other = await sync(row(["3. [wait: #8 머지] 뒤 확인"]))
    assert.equal(other.board["review-pr-7"].status, "doing")
    assert.deepEqual(
      (other.board["review-pr-7"].details as Json[]).map((detail) => Boolean(detail.done)),
      [true, false, false],
    )
  })

  test("리뷰 대상 PR 의 번호를 적은 후속 작업은 대상 PR 이 머지돼도 남긴다", async () => {
    states["7"] = "MERGED"
    const details = ["1. 리뷰", "2. #7 다음 PR 준비"]
    const result = await sync([{ id: "review-pr-7", status: "doing", details }])
    assert.equal(result.board["review-pr-7"].status, "doing")
    assert.deepEqual(result.board["review-pr-7"].details, [step(details[0], true), step(details[1], false)])
  })

  test("리뷰 중인 항목은 대표 브랜치의 PR 을 잇지 않고 다른 PR 의 사건으로 단계를 끝내지 않는다", async () => {
    states["7"] = "MERGED"
    states["8"] = states["9"] = "OPEN"
    const item = { id: "review-pr-8", status: "doing", branch: "feat/a", details: [step("1. 확인", false)] }
    const tagged = { id: "review-pr-9", status: "doing", details: [step("1. 확인 (#7 merge)", false)] }
    const r = await sync([item, tagged], ["--open-prs", JSON.stringify([{ number: 9, headRefName: "feat/a" }])])
    assert.equal(r.code, 0, r.result.stderr)
    assert.deepEqual([r.board["review-pr-8"], r.board["review-pr-9"]], [item, tagged])
  })

  test("재리뷰, 다시 띄운 리뷰, 인수 검증 항목도 worker_done 이나 대상 PR 머지 뒤 끝낸다", async () => {
    states["477"] = "OPEN"
    states["486"] = "MERGED"
    states["9"] = "OPEN"
    const result = await sync(
      [
        { id: "review-pr-477-r2", status: "doing", details: ["1. 리뷰"] },
        { id: "review-pr-486-b", status: "doing", details: ["1. 리뷰"] },
        { id: "verify-pr-486", status: "doing", details: ["1. 검증"] },
        { id: "review-pr-9-r2", status: "doing", details: ["1. 리뷰"] },
      ],
      ["--completed-items", '["review-pr-477-r2"]', "--completed-reviews", "[9]"],
    )
    assert.equal(result.code, 0, result.result.stderr)
    assert.equal(result.board["review-pr-477-r2"].status, "done")
    assert.equal(result.board["review-pr-486-b"].status, "done")
    assert.equal(result.board["verify-pr-486"].status, "done")
    assert.equal(result.board["review-pr-9-r2"].status, "doing")
  })

  test("review-pr-12abc 같은 다른 꼴의 id 는 리뷰 항목으로 보지 않는다", async () => {
    states["12"] = "MERGED"
    const result = await sync([{ id: "review-pr-12abc", status: "doing", details: ["1. 리뷰"] }], ["--completed-reviews", "[12]"])
    assert.equal(result.code, 0, result.result.stderr)
    assert.equal(result.board["review-pr-12abc"].status, "doing")
  })

  test("board.ts 를 띄우지 않고 보드 저장소로 항목을 done 으로 바꾼다", async () => {
    states["7"] = "MERGED"
    const r = await sync([{ id: "a", status: "doing", pr: "#7", details: ["1. PR #7 머지"] }], [])
    assert.equal(r.code, 0, r.result.stderr)
    assert.equal(r.board.a.status, "done")
  })

  test("짧은 출력은 BOARD <id> 와 BOARD-SYNC 판정 줄이고 설명 줄이 없다", async () => {
    states["7"] = "MERGED"
    writeFileSync(join(tmp, "state.json"), JSON.stringify(states))
    writeFileSync(board, JSON.stringify({ items: [{ id: "a", status: "doing", pr: "#7", details: ["1. PR #7 머지"] }] }))
    // 이번 호출의 ORCH_OUTPUT 신호가 짧은 출력에 반영되는지 본다
    const r = await run(["--board", board, "--repo", tmp], { env: { ORCH_OUTPUT: "short" } })
    assert.equal(r.code, 0, r.stderr)
    assert.deepEqual(r.stdout.trim().split("\n"), ["BOARD a done", "BOARD-SYNC 1"])
    assert.equal(load().a.status, "done")
  })

  test("PR 번호가 없는 남은 단계는 머지로 끝내지 않는다", async () => {
    states["7"] = "MERGED"
    const r = await sync([{ id: "a", status: "doing", pr: "#7", details: ["✓ 1. 구현", "2. PR 리뷰 반영", "✓ 3. 머지"] }])
    assert.equal(r.code, 0, r.result.stderr)
    assert.equal(r.board.a.status, "doing")
    assert.equal(r.board.a.pr, undefined)
    assert.deepEqual(r.board.a.details, [step("1. 구현", true), step("2. PR 리뷰 반영", false), step("3. 머지", true)])
    assert.match(r.result.stdout, /BOARD-UNMATCHED a PR #7/)
  })

  test("PR 머지 단계를 끝내고 검증과 번호가 비슷한 후속 PR 은 남긴다", async () => {
    states["7"] = "MERGED"
    const r = await sync([{ id: "a", status: "doing", pr: "#7", details: ["1. PR #7 머지", "2. dev 테스트", "3. 후속 PR #70"] }])
    assert.equal(r.code, 0, r.result.stderr)
    assert.equal(r.board.a.status, "doing")
    assert.equal("pr" in r.board.a, false)
    assert.deepEqual(r.board.a.details, [step("1. PR #7 머지", true), step("2. dev 테스트", false), step("3. 후속 PR #70", false)])
  })

  test("남은 일이 머지 자체인 옛 단계도 PR 이 머지되면 끝난다", async () => {
    states["7"] = "MERGED"
    const r = await sync([{ id: "a", status: "doing", pr: "#7", details: ["✓ 1. 구현", "2. 머지 #7"] }])
    assert.equal(r.board.a.status, "done")
    assert.deepEqual(r.board.a.details, [step("1. 구현", true), step("2. 머지 #7", true)])
  })

  test("PR 2466 머지에서 본문에 같은 PR 번호가 있어도 514 10차 비교 대기를 남긴다", async () => {
    states["2466"] = "MERGED"
    const waiting = "38. [wait: 514 10차 비교 끝] #2466 머지. dev DB VM 반영은 514 10차 비교 뒤"
    const r = await sync([{ id: "rotation", status: "doing", pr: 2466, details: ["37. PR #2466 반영", waiting] }])
    assert.equal(r.code, 0, r.result.stderr)
    assert.notEqual(r.board.rotation.status, "done")
    assert.deepEqual(r.board.rotation.details, [step("37. PR #2466 반영", false), step(waiting, false)])
  })

  test("PR 머지로 같은 PR 의 대기 표시만 떼고 다른 PR 과 사건 대기는 그대로 둔다", async () => {
    states["2466"] = "MERGED"
    const same = "1. [wait: PR #2466 머지] 다음 단계 준비"
    const other = "2. [wait: #2467 merge] 후속 PR 반영 준비 (#2466)"
    const event = "3. [wait: 사건 dev-deploy] PR #2466 배포 확인"
    const r = await sync([{ id: "merge-wait", status: "doing", pr: 2466, details: [same, other, event] }])
    assert.equal(r.code, 0, r.result.stderr)
    assert.deepEqual(r.board["merge-wait"].details, [step("1. 다음 단계 준비", false), step(other, false), step(event, false)])
  })

  test("연결된 PR 하나를 기다리던 여러 단계는 머지 뒤에도 할 일로 남고 항목은 열려 있다", async () => {
    states["7"] = "MERGED"
    const details = ["1. PR #7 머지", "2. [wait: PR #7 머지] 로컬에서 처음부터 끝까지 확인", "3. [wait: #7 merge] [auto] 통합 검사", "4. [wait: PR #7 머지] [ask] 배포 여부 확인", "5. #7 다음 PR 준비"]
    const result = await sync([{ id: "follow", status: "wait", pr: 7, details }])
    assert.equal(result.code, 0, result.result.stderr)
    const item = result.board.follow
    assert.equal(item.status, "doing")
    assert.equal(item.pr, undefined)
    assert.equal(item["merged-pr"], 7)
    assert.deepEqual(item.details, [
      step(details[0], true),
      step("2. 로컬에서 처음부터 끝까지 확인", false),
      step("3. [auto] 통합 검사", false),
      step("4. [ask] 배포 여부 확인", false),
      step(details[4], false),
    ])
    assert.match(result.result.stdout, /orch board step follow 5 done/)
    const again = await sync([item])
    assert.deepEqual(again.board.follow, item)
    assert.doesNotMatch(again.result.stdout, /갱신 필요/)
  })

  test("머지 조건만 적은 대기 단계는 끝내고, 뒤에 할 일을 적은 단계는 끝내지 않는다", async () => {
    states["7"] = "MERGED"
    const wait = "1. [wait: PR #7 머지]"
    const got = await sync([
      { id: "only", status: "doing", pr: 7, details: [wait] },
      { id: "work", status: "doing", pr: 7, details: [wait, "2. [wait: PR #7 머지] 확인"] },
    ])
    assert.equal(got.board.only.status, "done")
    assert.deepEqual(got.board.only.details, [step(wait, true)])
    assert.equal(got.board.work.status, "doing")
    assert.deepEqual(got.board.work.details, [step(wait, true), step("2. 확인", false)])
  })

  test("동기화 기록으로 남은 일을 알리고, 머지 직후와 다음 동기화에 닫힌 항목 모두 완료를 바로 알린다", async () => {
    gitRepo()
    states["7"] = "MERGED"
    const merged = { status: "doing", pr: 7, details: ["1. PR #7 머지"] }
    const result = await sync([
      { ...merged, id: "follow", details: [...merged.details, "2. [wait: PR #7 머지] 설치 확인", "3. #7 다음 PR"] },
      { ...merged, id: "done" },
      { ...merged, id: "combined", stages: "merge=1", absorbed: ["old"] },
    ])
    assert.equal(result.code, 0, result.result.stderr)
    assert.equal(result.board.combined.status, "doing")
    const notices = async () => {
      const sent: { text: string; now: boolean }[] = []
      const got = await run([], {
        command: () => {
          notifyAuto(tmp, board, "run", (_kind, _pr, text, _run, now) => sent.push({ text, now }))
          return 0
        },
      })
      assert.equal(got.code, 0, got.stderr)
      return sent
    }
    const first = await notices()
    assert.equal(first.length, 3)
    assert.match(first[0].text, /2\. 설치 확인.*orch board step follow 2 done.*3\. #7 다음 PR.*orch board step follow 3 done/)
    assert.deepEqual(
      first.map(({ now }) => now),
      [false, true, false],
    )
    assert.match(first[1].text, /BOARD-AUTO done .*항목 완료/)
    assert.deepEqual(await notices(), [])
    const next = await run(["--board", board, "--repo", tmp])
    assert.equal(next.code, 0, next.stderr)
    assert.equal(load().combined.status, "done")
    const closed = await notices()
    assert.equal(closed.length, 1)
    assert.equal(closed[0].now, true)
    assert.match(closed[0].text, /BOARD-AUTO combined .*항목 완료/)
    assert.deepEqual(await notices(), [])
  })

  test("PR 번호를 언급하거나 머지 뒤 할 일을 적은 줄은 한 줄만 남아도 끝내지 않는다", async () => {
    states["7"] = "MERGED"
    const texts = ["PR #7", "구현 #7", "다음에 확인할 일: PR #7 머지 여부", "PR #7 머지 뒤 확인", "#7 다음 PR", "PR #7 머지와 검증", "다음 (앞 사건: #7 merge)", "[ask] PR #7 머지", "[auto] #7 배포"]
    const rows = texts.map((text, index) => ({ id: `item-${index}`, status: "doing", pr: 7, details: [step(`1. ${text}`, false)] }))
    const got = await sync(rows)
    assert.equal(got.code, 0, got.result.stderr)
    for (const row of rows) {
      assert.notEqual(got.board[row.id].status, "done", row.details[0].text)
      assert.deepEqual(got.board[row.id].details, row.details)
    }
  })

  test("같은 PR 의 머지 꼬리표는 단계를 끝내고, 번호만 있는 줄과 다음 일은 남긴다", async () => {
    states["7"] = "MERGED"
    const got = await sync([{ id: "tags", status: "doing", pr: 7, details: ["1. 구현 (#7 merge)", "2. #7 다음 PR", "3. [wait: PR #7 머지] 확인", "4. 배포 (#7 deploy)"] }])
    assert.equal(got.board.tags.status, "doing")
    assert.deepEqual(got.board.tags.details, [step("1. 구현 (#7 merge)", true), step("2. #7 다음 PR", false), step("3. 확인", false), step("4. 배포 (#7 deploy)", false)])
  })

  test("배포 꼬리표가 아직 기다리는 중이어도 연결된 PR 의 머지 대기는 풀린다", async () => {
    states["7"] = "MERGED"
    const details = ["1. [wait: PR #7 머지] 배포 (#7 deploy)", "2. [wait: PR #7 머지] 설치 확인", "3. [wait: PR #7 머지]"]
    const got = await sync([{ id: "deploy", status: "doing", pr: 7, details }])
    assert.equal(got.code, 0, got.result.stderr)
    assert.deepEqual(got.board.deploy.details, [step("1. 배포 (#7 deploy)", false), step("2. 설치 확인", false), step(details[2], true)])
    assert.equal(got.board.deploy.status, "doing")
  })

  test("merge 사건을 지정한 대기 단계는 지정한 PR 이 머지될 때 끝낸다", async () => {
    states["2466"] = "MERGED"
    const waiting = "1. [wait] 다음 단계 준비 (#2466 merge)"
    const r = await sync([{ id: "tagged-wait", status: "wait", details: [waiting] }])
    assert.equal(r.code, 0, r.result.stderr)
    assert.deepEqual(r.board["tagged-wait"].details, [step(waiting, true)])
  })

  test("체크박스 단계는 보드 명령이 done 값으로 끝내고 본문에 표시를 저장하지 않는다", async () => {
    states["7"] = "MERGED"
    const r = await sync([
      { id: "a", status: "doing", pr: "#7", details: ["[x] 1. 구현", "[ ] 2. 머지 #7", "[ ] 3. 배포"] },
      { id: "b", status: "doing", pr: "#7", next: "[x] 1. 구현\n[ ] 2. 머지 #7" },
    ])
    assert.equal(r.code, 0, r.result.stderr)
    assert.deepEqual(r.board.a.details, [step("1. 구현", true), step("2. 머지 #7", true), step("3. 배포", false)])
    assert.equal(r.board.a.status, "doing")
    assert.deepEqual(r.board.b.next, [step("1. 구현", true), step("2. 머지 #7", true)])
    assert.equal(r.board.b.status, "done")
  })

  test("참고 줄은 끝나지 않은 단계로 세지 않는다", async () => {
    states["7"] = "MERGED"
    const r = await sync([{ id: "a", status: "doing", pr: "#7", details: ["✓ 1. 구현", "2. 머지 #7", "참고: 후속 검토"] }])
    assert.equal(r.board.a.status, "done")
    assert.deepEqual(r.board.a.details, [step("1. 구현", true), step("2. 머지 #7", true), step("참고: 후속 검토", false)])
  })

  test("열린 PR 은 단계를 건드리지 않고 상태 줄도 쓰지 않는다", async () => {
    states["8"] = "OPEN"
    const items = [{ id: "a", status: "doing", pr: "8", details: ["1. 구현", "2. 리뷰"] }]
    const before = JSON.stringify({ items })
    const r = await sync(items)
    assert.equal(r.code, 0, r.result.stderr)
    assert.equal(readFileSync(board, "utf8"), before)
  })

  test("옛 자동 줄은 지운다", async () => {
    states["8"] = "OPEN"
    const r = await sync([{ id: "a", status: "doing", pr: "8", details: ["1. 구현", "자동: PR #8 OPEN CLEAN"] }])
    assert.deepEqual(r.board.a.details, [step("1. 구현", false)])
    assert.equal(r.board.a.status, "doing")
  })

  test("객체 단계는 옛 줄을 지우고 다시 돌려도 같다", async () => {
    states["7"] = "MERGED"
    const r = await sync([{ id: "a", status: "doing", pr: "7", details: [step("1. 구현", true), step("2. 머지 #7", false), step("3. 배포", false), step("자동: PR #7 OPEN", false)] }])
    assert.equal(r.code, 0, r.result.stderr)
    assert.deepEqual(r.board.a.details, [step("1. 구현", true), step("2. 머지 #7", true), step("3. 배포", false)])
    const again = await sync(Object.values(r.board))
    assert.equal(again.code, 0, again.result.stderr)
    assert.deepEqual(again.board, r.board)
  })

  test("done 항목, 조회에 실패한 PR 은 건너뛴다", async () => {
    states["7"] = "MERGED"
    const items = [
      { id: "d", status: "done", pr: "7" },
      { id: "x", status: "doing", pr: "99", details: ["1. 구현"] },
    ]
    const before = JSON.stringify({ items })
    const r = await sync(items)
    assert.equal(r.code, 0, r.result.stderr)
    assert.equal(readFileSync(board, "utf8"), before)
    assert.match(r.result.stdout, /board-sync: 바뀐 항목 없음/)
  })

  test("--dry-run 은 보드를 고치지 않고 바뀔 항목과 부를 명령을 낸다", async () => {
    states["7"] = "MERGED"
    const items = [{ id: "a", status: "doing", pr: "7", details: ["1. PR #7 머지"] }]
    const before = JSON.stringify({ items })
    const r = await sync(items, ["--dry-run"])
    assert.equal(r.code, 0, r.result.stderr)
    assert.equal(readFileSync(board, "utf8"), before)
    assert.equal(r.result.stdout, "a -> done\n  step a 1 --auto merge:7\n  set a done --worktree  --auto merge:7\nboard-sync: a\n")
  })

  test("--board-bin 은 더 받지 않아 사용법 오류 2 로 끝나고 보드를 고치지 않는다", async () => {
    states["7"] = "MERGED"
    const r = await sync([{ id: "a", status: "doing", pr: "7", details: ["1. PR #7 머지"] }], ["--board-bin", join(tmp, "board.ts")])
    assert.equal(r.code, 2)
    assert.equal(r.board.a.status, "doing")
    assert.match(r.result.stderr, /사용법: board-sync\.ts/)
  })

  test("조회 중 사람이 머지 단계를 다른 일로 고치면 새 글을 보존하고 끝내지 않는다", async () => {
    states["7"] = "MERGED"
    states.editOnce = { board, id: "a", fields: { title: "사람이 고친 제목" }, firstLine: "1. 구현 #7 사람이 고침" }
    const r = await sync([{ id: "a", status: "doing", title: "원래 제목", pr: "#7", details: ["1. PR #7 머지", "남은 일: PR 9"] }])
    assert.equal(r.code, 0, r.result.stderr)
    assert.equal(r.board.a.status, "doing")
    assert.equal(r.board.a.title, "사람이 고친 제목")
    assert.deepEqual(r.board.a.details, [step("1. 구현 #7 사람이 고침", false)])
  })

  test("조회 중 사람이 pr 칸에 새 PR 을 더하면 그 항목은 다음 틱으로 미루고 사람 값을 남기며, 다음 항목은 반영한다(REQ2)", async () => {
    states["7"] = "MERGED"
    states["8"] = "MERGED"
    states.editOnce = { board, id: "a", fields: { pr: "#5, #7" } }
    const r = await sync(
      [
        { id: "a", status: "doing", pr: "#7", stages: "pr=1,merge=2", details: ["1. PR", "2. 머지"] },
        { id: "b", status: "doing", pr: "#8", details: ["1. PR #8 머지"] },
      ],
      [],
      { env: { ORCH_OUTPUT: "short" } },
    )
    assert.equal(r.code, 0, r.result.stderr)
    assert.match(r.result.stdout, /BOARD a stale/)
    assert.match(r.result.stderr, /board-sync: a 의 줄이 바뀌어 다음 틱에 다시 읽는다/)
    assert.equal(r.board.a.pr, "#5, #7")
    assert.deepEqual(r.board.a.details, [step("1. PR", false), step("2. 머지", false)])
    assert.equal(r.board.a.status, "doing")
    assert.equal(r.board.b.status, "done")
    assert.match(r.result.stdout, /BOARD-SYNC 1/)
  })

  test("조회 중 항목의 id 가 바뀌면 그 항목은 두고 다음 항목을 반영한다", async () => {
    states["7"] = states["8"] = "MERGED"
    states.editOnce = { board, id: "a", fields: { id: "renamed" } }
    const item = (id: string, pr: number) => ({ id, status: "doing", pr, details: [step(`1. PR #${pr} 머지`, false)] })
    const r = await sync([item("a", 7), item("b", 8)])
    assert.equal(r.code, 0, r.result.stderr)
    assert.equal(r.board.renamed.status, "doing")
    assert.equal(r.board.b.status, "done")
  })

  test("보드를 읽지 못하면 1 이다", async () => {
    // 보드 파일을 못 읽으면 진입점이 실패로 끝나는지 본다
    assert.equal((await run(["--board", join(tmp, "none.json")])).code, 1)
  })
})

test("같은 브랜치의 열린 PR 만 연결하고 다음 틱에도 보존한다", async () => {
  states["9"] = "OPEN"
  const r = await sync(
    [{ id: "a", status: "doing", branch: "feat/a", details: ["1. 구현"] }],
    [
      "--open-prs",
      JSON.stringify([
        { number: 8, headRefName: "feat/ab" },
        { number: 9, headRefName: "feat/a" },
      ]),
    ],
  )
  assert.equal(r.code, 0, r.result.stderr)
  // board.ts 가 PR 번호 하나를 숫자로 저장한다
  assert.equal(r.board.a.pr, 9)
  assert.equal(r.board.a.status, "doing")
  assert.equal((await run(["--board", board, "--repo", tmp])).code, 0)
  assert.equal(load().a.pr, 9)
})

test("pr 칸이 비어도 같은 브랜치의 머지 PR 로 남은 단계를 끝낸다", async () => {
  const merged = [{ number: 9, headRefName: "feat/a", state: "MERGED" }]
  const r = await sync([{ id: "a", status: "doing", branch: "feat/a", details: ["✓ 1. 구현", "2. 머지 #9"] }], ["--open-prs", "[]"])
  writeFileSync(join(tmp, "state.json"), JSON.stringify({ list: merged }))
  const result = await run(["--board", board, "--repo", tmp, "--open-prs", "[]"])
  assert.equal(r.code, 0, r.result.stderr)
  assert.equal(result.code, 0, result.stderr)
  assert.equal(load().a.status, "done")
  assert.deepEqual(load().a.details, [step("1. 구현", true), step("2. 머지 #9", true)])
})

test("후속 단계가 여럿 남아 비운 PR 은 다음 틱에 다시 연결하지 않는다", async () => {
  await sync([{ id: "a", status: "doing", branch: "feat/a", details: ["1. PR #9 머지", "2. 검증"] }])
  writeFileSync(
    join(tmp, "state.json"),
    JSON.stringify({
      list: [
        { number: 9, headRefName: "feat/a", state: "MERGED" },
        { number: 8, headRefName: "feat/a", state: "MERGED" },
      ],
    }),
  )
  for (let n = 0; n < 3; n++) {
    const r = await run(["--board", board, "--repo", tmp, "--open-prs", "[]"])
    assert.equal(r.code, 0, r.stderr)
    assert.equal(load().a.status, "doing")
    assert.equal(load().a.pr, undefined)
    assert.deepEqual(load().a.details, [step("1. PR #9 머지", true), step("2. 검증", false)])
  }
})

test("저장한 브랜치가 없어도 워크트리의 브랜치로 PR 을 연결한다", async () => {
  git(tmp, "init", "-b", "feat/a")
  states["9"] = "OPEN"
  const r = await sync([{ id: "a", status: "doing", worktree: basename(tmp), details: ["1. 구현"] }], ["--open-prs", JSON.stringify([{ number: 9, headRefName: "feat/a" }])])
  assert.equal(r.code, 0, r.result.stderr)
  assert.equal(r.board.a.pr, 9)
  assert.equal(r.board.a.branch, "feat/a")
})

describe("board-sync 마지막 PR 판정", () => {
  // finish 절의 판정 규칙을 둔다. 지시서 폴더는 tmp/specs 다
  function rules(): void {
    mkdirSync(join(tmp, ".orch"), { recursive: true })
    mkdirSync(join(tmp, "specs"), { recursive: true })
    writeFileSync(join(tmp, ".orch", "config.json"), JSON.stringify({ finish: { task_pattern: "^\\[(PROJ-[0-9]+)\\]", spec_task_pattern: "^업무: (PROJ-[0-9]+)", specs_dir: "specs" } }))
  }

  test("마지막 PR 이어도 수동 단계는 보존한다", async () => {
    rules()
    states["7"] = "MERGED"
    states["info:7"] = { title: "[PROJ-1] 마무리", headRefName: "feat/b" }
    states.open = [{ number: 8, title: "[PROJ-2] 다른 업무" }]
    const r = await sync([{ id: "a", status: "doing", pr: "#7", details: ["1. PR #7 머지", "2. dev 확인", "3. 문서"] }])
    assert.equal(r.code, 0, r.result.stderr)
    assert.equal(r.board.a.status, "doing")
    assert.deepEqual(r.board.a.details, [step("1. PR #7 머지", true), step("2. dev 확인", false), step("3. 문서", false)])
    assert.match(r.result.stdout, /a 마지막 PR 판정: 마지막\(업무 PROJ-1, 남은 PR 없음, 남은 지시서 없음\)/)
  })

  test("끝나지 않은 wait 단계가 있으면 마지막 PR 이어도 항목을 done 으로 바꾸지 않는다", async () => {
    rules()
    states["7"] = "MERGED"
    states["info:7"] = { title: "[PROJ-1] 마무리", headRefName: "feat/b" }
    const r = await sync([{ id: "a", status: "doing", pr: "#7", details: ["1. PR #7 머지", "2. [wait: 기획 확인] 기획 확인"] }])
    assert.equal(r.code, 0, r.result.stderr)
    assert.equal(r.board.a.status, "doing")
    assert.equal(r.board.a.pr, undefined)
    assert.equal(r.board.a["merged-pr"], 7)
    assert.deepEqual(r.board.a.details, [step("1. PR #7 머지", true), step("2. [wait: 기획 확인] 기획 확인", false)])
  })

  test("같은 업무의 열린 PR 이나 지시서가 남으면 그 PR 단계만 끝내고 남은 일을 적는다", async () => {
    rules()
    writeFileSync(join(tmp, "specs", "spec-c.md"), "# c\n업무: PROJ-1\n브랜치: `feat/c`\n")
    states["7"] = "MERGED"
    states["info:7"] = { title: "[PROJ-1] 앞부분", headRefName: "feat/b" }
    states.open = [{ number: 9, title: "[PROJ-1] 뒷부분" }]
    const r = await sync([{ id: "a", status: "doing", pr: "7", details: ["1. PR #7 머지", "2. 마무리", "남은 일: 옛 줄"] }])
    assert.equal(r.code, 0, r.result.stderr)
    assert.equal(r.board.a.status, "doing")
    assert.equal(r.board.a.pr, undefined)
    assert.equal(r.board.a["merged-pr"], 7)
    assert.deepEqual(r.board.a.details, [step("1. PR #7 머지", true), step("2. 마무리", false), step("남은 일: PR #9, 지시서 spec-c.md", false)])
  })

  test("남은 단계가 하나여도 중간 PR 이면 done 으로 바꾸지 않는다", async () => {
    rules()
    states["7"] = "MERGED"
    states["info:7"] = { title: "[PROJ-1] 앞부분", headRefName: "feat/b" }
    states.open = [{ number: 9, title: "[PROJ-1] 뒷부분" }]
    const r = await sync([{ id: "a", status: "doing", pr: "#7", details: ["1. 구현"] }])
    assert.equal(r.code, 0, r.result.stderr)
    assert.equal(r.board.a.status, "doing")
    assert.deepEqual(r.board.a.details, [step("1. 구현", false), step("남은 일: PR #9", false)])
  })

  test("그 PR 의 마무리가 돌고 있으면 항목을 고치지 않고 마무리에 맡긴다", async () => {
    rules()
    states["7"] = "MERGED"
    states["info:7"] = { title: "[PROJ-1] 마무리", headRefName: "feat/b" }
    mkdirSync(join(tmp, ".orch", "queue"), { recursive: true })
    writeFileSync(join(tmp, ".orch", "queue", "finish-7.pid"), String(process.pid))
    const r = await sync([{ id: "a", status: "doing", pr: "#7", details: ["1. 구현"] }])
    assert.equal(r.code, 0, r.result.stderr)
    assert.equal(r.board.a.status, "doing")
    assert.equal(r.board.a.pr, "#7")
    assert.match(r.result.stdout, /a 는 PR 7 의 마무리\(finish-pr\)가 돌고 있어 그쪽에 맡긴다/)
  })

  test("연동 요청에 연결된 항목만 최종 닫기를 PR 마무리에 맡긴다", async () => {
    rules()
    states["7"] = states["8"] = states["9"] = "MERGED"
    for (const pr of [7, 8, 9]) states[`info:${pr}`] = { title: `[PROJ-${pr}] 마무리`, headRefName: `feat/pr-${pr}` }
    const dir = join(tmp, ".orch/state/requests")
    mkdirSync(dir, { recursive: true })
    writeFileSync(
      join(dir, "R1.json"),
      JSON.stringify({ id: "R1", number: 1, repo: tmp, title: "연동 요청", state: "accepted", from: { repo: tmp, run: "r" }, delivery_id: "approval", board: { to: "integrated" }, scope_version: 2 }),
    )
    writeFileSync(join(dir, "R2.json"), JSON.stringify({ id: "R2", number: 2, repo: tmp, title: "기존 요청", state: "accepted", from: { repo: tmp, run: "r" }, board: { to: "legacy" } }))
    const r = await sync(["integrated", "legacy", "ordinary"].map((id, index) => ({ id, status: "doing", pr: String(index + 7), details: [`1. PR #${index + 7} 머지`] })))
    assert.equal(r.code, 0, r.result.stderr)
    assert.equal(r.board.integrated.status, "doing")
    assert.equal(r.board.integrated.pr, "7")
    assert.deepEqual(r.board.integrated.details, [step("1. PR #7 머지", false)], "마무리가 적을 표시를 먼저 덮지 않는다")
    assert.equal(r.board.legacy.status, "done")
    assert.equal(r.board.ordinary.status, "done")
  })

  test("마무리가 도는 PR 은 사람 차례만 남은 항목의 상태도 바꾸지 않고, 아직 열린 PR 이면 [pr] 단계는 끝낸다", async () => {
    states["7"] = "MERGED"
    states["8"] = "OPEN"
    mkdirSync(join(tmp, ".orch", "queue"), { recursive: true })
    for (const pr of [7, 8]) writeFileSync(join(tmp, ".orch", "queue", `finish-${pr}.pid`), String(process.pid))
    const human = { id: "human", status: "doing", pr: "7", details: [step("1. [ask] 확인", false)] }
    const r = await sync([human, { id: "open", status: "doing", pr: "8", stages: "pr=1,merge=2", details: [step("1. PR", false), step("2. 머지", false)] }])
    assert.equal(r.code, 0, r.result.stderr)
    assert.deepEqual(r.board.human, human)
    assert.deepEqual(r.board.open.details, [step("1. PR", true), step("2. 머지", false)])
  })

  test("머지된 PR 의 제목 조회가 실패하거나 객체가 아니면 어느 항목도 고치지 않는다", async () => {
    rules()
    states["7"] = "MERGED"
    const items = [
      { id: "plain", status: "doing", pr: "7", details: [step("1. [ask] 확인", false), step("2. [ask] PR #7 머지", false)] },
      { id: "stages", status: "doing", pr: "7", stages: "merge=2", details: [step("1. [ask] 확인", false), step("2. 머지 #7", true)] },
    ]
    for (const info of [undefined, null, "제목"]) {
      states["info:7"] = info
      const r = await sync(items)
      assert.equal(r.code, 0, r.result.stderr)
      assert.deepEqual([r.board.plain, r.board.stages], items, String(info))
    }
  })

  test("제목에 업무 번호가 없으면 항목의 task-ref 로 같은 업무의 열린 PR 을 찾아 닫지 않는다", async () => {
    rules()
    states["7"] = "MERGED"
    states["info:7"] = { title: "번호 없는 제목", headRefName: "feat/a" }
    states.open = [{ number: 9, title: "[PROJ-1] 뒤 PR" }]
    const r = await sync([{ id: "a", status: "doing", pr: "7", "task-ref": "PROJ-1", details: [step("1. PR #7 머지", false)] }])
    assert.equal(r.code, 0, r.result.stderr)
    assert.equal(r.board.a.status, "doing")
    assert.deepEqual(r.board.a.details, [step("1. PR #7 머지", true), step("남은 일: PR #9", false)])
  })

  test("머지된 PR 의 브랜치에 PR 뒤 로컬 커밋이 남았으면 마지막 PR 로 보지 않는다", async () => {
    rules()
    gitRepo()
    git(tmp, "checkout", "-q", "-b", "feat/a")
    const head = git(tmp, "rev-parse", "HEAD")
    git(tmp, "commit", "--allow-empty", "-qm", "PR 뒤 커밋")
    states["7"] = "MERGED"
    states["info:7"] = { title: "[PROJ-1] 작업", headRefName: "feat/a", headRefOid: head }
    const r = await sync([{ id: "a", status: "doing", pr: "7", details: [step("1. PR #7 머지", false)] }])
    assert.equal(r.code, 0, r.result.stderr)
    assert.equal(r.board.a.status, "doing")
  })

  test("합친 항목과 기능 항목은 남은 PR 의 상태를 읽지 못하면 머지된 PR 도 반영하지 않는다", async () => {
    states["5"] = "MERGED"
    const items = [
      { id: "absorbed", status: "doing", absorbed: ["b"], pr: "5, 6", details: [step("1. PR #5 머지", false)] },
      {
        id: "feature",
        status: "doing",
        feature: "docs/features/a",
        pr: "5, 6",
        details: [step("1. 기능 docs-consolidate", false)],
        workers: [worker("impl", "w", "d1", { pr: 5, "feature-steps": "1", status: "done" })],
      },
      {
        id: "ended",
        status: "doing",
        feature: "docs/features/a",
        pr: "5, 6",
        details: [step("1. 기능 spec", true), step("2. 확인", false)],
        workers: [worker("impl", "w", "d2", { pr: 5, "feature-steps": "1", status: "done" })],
      },
    ]
    const r = await sync(items)
    assert.equal(r.code, 0, r.result.stderr)
    assert.deepEqual([r.board.absorbed, r.board.feature, r.board.ended], items)
  })

  test("gh 조회가 실패해 판정하지 못하면 고치지 않고 다음 틱에 다시 판정한다", async () => {
    rules()
    states["7"] = "MERGED"
    // 제목과 브랜치 조회(info:7)가 없어 실패한다
    const r = await sync([{ id: "a", status: "doing", pr: "#7", details: ["1. 구현"] }])
    assert.equal(r.code, 0, r.result.stderr)
    assert.equal(r.board.a.status, "doing")
    assert.equal(r.board.a.pr, "#7")
    assert.match(r.result.stdout, /다음 틱에 다시 판정\(PR 7 의 제목과 브랜치를 읽지 못했다\)/)
  })

  test("마지막 PR 로 done 이 되면 남은 일 줄을 지운다", async () => {
    rules()
    states["7"] = "MERGED"
    states["info:7"] = { title: "[PROJ-1] 마무리", headRefName: "feat/b" }
    const r = await sync([{ id: "a", status: "doing", pr: "#7", details: ["✓ 1. 구현", "남은 일: PR #6", "2. 머지 #7"] }])
    assert.equal(r.code, 0, r.result.stderr)
    assert.equal(r.board.a.status, "done")
    assert.deepEqual(r.board.a.details, [step("1. 구현", true), step("2. 머지 #7", true)])
  })

  test("판정하지 못해도 PR 번호 없는 한 단계는 남긴다", async () => {
    rules()
    states["7"] = "MERGED"
    states["info:7"] = { title: "업무 번호 없는 제목", headRefName: "feat/b" }
    const r = await sync([{ id: "a", status: "doing", pr: "#7", details: ["1. 구현"] }])
    assert.equal(r.code, 0, r.result.stderr)
    assert.equal(r.board.a.status, "doing")
    assert.match(r.result.stdout, /BOARD-UNMATCHED a PR #7/)
    assert.match(r.result.stdout, /머지 단계만 끝냄\(판정하지 못했다: PR 제목, 브랜치 이름, 보드 업무 번호에서 업무 번호를 찾지 못했다/)
  })

  test("done 이 아닌 항목이면 wait 이어도 같은 브랜치의 열린 PR 을 연결한다", async () => {
    states["9"] = "OPEN"
    const r = await sync([{ id: "a", status: "wait", branch: "feat/a" }], ["--open-prs", JSON.stringify([{ number: 9, headRefName: "feat/a" }])])
    assert.equal(r.code, 0, r.result.stderr)
    assert.equal(r.board.a.pr, 9)
  })
})

describe("board-sync 마일스톤 항목", () => {
  const four = [step("1. PR", false), step("2. 머지", false), step("3. 배포", false), step("4. 릴리스", false)]
  const config = (body: unknown) => {
    mkdirSync(join(tmp, ".orch"), { recursive: true })
    writeFileSync(join(tmp, ".orch", "config.json"), JSON.stringify(body))
  }
  // tmp 를 커밋 하나가 있는 git 저장소로 만들고 그 커밋을 낸다
  const mergeSha = (): string => {
    gitRepo()
    return git(tmp, "rev-parse", "HEAD")
  }

  test("PR 이 열려 있으면 [pr] 단계만 끝낸다", async () => {
    states["7"] = "OPEN"
    const r = await sync([{ id: "a", status: "doing", pr: 7, stages: "pr=1,merge=2", details: [step("1. PR", false), step("2. 머지", false)] }])
    assert.equal(r.code, 0, r.result.stderr)
    assert.equal(r.board.a.status, "doing")
    assert.deepEqual(r.board.a.details, [step("1. PR", true), step("2. 머지", false)])
  })

  test("요청 항목의 PR 머지 단계에는 연결된 번호를 붙이고 머지되면 항목을 닫는다", async () => {
    states["7"] = "OPEN"
    const opened = await sync([{ id: "req-7", "request-from": "repo", status: "doing", pr: 7, stages: "merge=1", details: ["1. PR 머지"] }])
    assert.deepEqual(opened.board["req-7"].details, [step("1. PR #7 머지", false)])
    states["7"] = "MERGED"
    const merged = await sync([opened.board["req-7"]])
    assert.equal(merged.code, 0, merged.result.stderr)
    assert.deepEqual(merged.board["req-7"].details, [step("1. PR #7 머지", true)])
    assert.equal(merged.board["req-7"].status, "done")
  })

  test("머지 앞의 설명과 뒤의 괄호는 허용하고, 머지 뒤의 할 일은 마일스톤 유무와 관계없이 남긴다", async () => {
    config({ finish: { task_pattern: "^\\[(PROJ-[0-9]+)\\]" } })
    states["7"] = "MERGED"
    states["info:7"] = { title: "[PROJ-1] 작업", headRefName: "feat/a" }
    const cases: [string, boolean, string?][] = [
      ["CI 의 집계 job 을 없애는 PR #7 머지", true],
      ["PR #7 머지(담당자가 리뷰 뒤에 머지한다)", true],
      ["PR #7 머지 (docker-cache-cap-guide)", true],
      ["임시 폴더의 판정을 구현하기(#7 머지)", true],
      ["팀 저장소 PR #7 을 머지한다", true],
      ["다음에 확인할 일: PR #7 머지", true],
      ["PR #7 머지 뒤 설치본 확인", false],
      ["PR #7 머지하고 배포 확인", false],
      ["#7 결과를 알린다", false],
      ["[wait: PR #7 머지] 할 일", false, "할 일"],
      ["[wait: PR #7 머지] 정리 PR #7 머지", false, "정리 PR #7 머지"],
      ["PR #8 확인 뒤 PR #7 머지", false],
      ["PR #7 머지 (PR #8 도 기다림)", false],
    ]
    const rows = cases.flatMap(([text], i) => [
      { id: `plain-${i}`, status: "doing", pr: 7, details: [`1. ${text}`] },
      { id: `stages-${i}`, status: "doing", pr: 7, stages: "merge=2", details: [`1. ${text}`, "2. PR #7 머지"] },
    ])
    const first = await sync(rows)
    const next = await sync(Object.values(first.board))
    for (const result of [first, next]) {
      assert.equal(result.code, 0, result.result.stderr)
      for (const [i, [text, done, left]] of cases.entries()) {
        const expected = step(`1. ${left ?? text}`, done)
        const plain = result.board[`plain-${i}`]
        const staged = result.board[`stages-${i}`]
        assert.deepEqual(plain.details, [expected], text)
        assert.deepEqual(staged.details, [expected, step("2. PR #7 머지", true)], text)
        for (const item of [plain, staged]) assert.equal(item.status, done ? "done" : "doing", text)
      }
    }
  })

  test("마일스톤의 머지 단계 앞뒤에 있는 후속 작업은 대기 표시를 떼고 다음 동기화에도 남긴다", async () => {
    config({ finish: { task_pattern: "^\\[(PROJ-[0-9]+)\\]" } })
    states["7"] = "MERGED"
    states["info:7"] = { title: "[PROJ-1] 작업", headRefName: "feat/a" }
    const details = ["1. [wait: PR #7 머지] 화면 확인", "2. #7 다음 PR", "3. PR 머지", "4. [wait: PR #7 머지] 배포 확인", "5. [wait: PR #7 머지]"]
    const first = await sync([{ id: "milestone", status: "doing", pr: 7, stages: "merge=3", details }])
    const next = await sync([first.board.milestone])
    for (const result of [first, next]) {
      assert.equal(result.code, 0, result.result.stderr)
      assert.equal(result.board.milestone.status, "doing")
      assert.deepEqual(result.board.milestone.details, [step("1. 화면 확인", false), step(details[1], false), step("3. PR #7 머지", true), step("4. 배포 확인", false), step(details[4], true)])
    }
  })

  test("합친 항목은 옮겨 온 머지 단계까지 끝내되 같은 번호를 언급하거나 기다리던 일은 남긴다", async () => {
    states["7"] = "MERGED"
    const details = ["1. PR #7 머지", "2. 이전 작업: 정리 PR #7 머지", "3. 이전 작업: #7 다음 PR", "4. [wait: PR #7 머지] 새 버전 확인"]
    const got = await sync([{ id: "combined", absorbed: ["old"], status: "doing", pr: 7, stages: "merge=1", details }])
    assert.equal(got.code, 0, got.result.stderr)
    assert.deepEqual(got.board.combined.details, [step(details[0], true), step(details[1], true), step(details[2], false), step("4. 새 버전 확인", false)])
    assert.equal(got.board.combined.status, "doing")
    assert.equal((await sync([got.board.combined])).board.combined.status, "doing")
  })

  test("pr 칸이 비면 branch 로 머지된 PR 을 찾고, 판정 규칙이 없으면 마지막 PR 로 보고 기본 done 지점(merge)에서 done 으로 바꾼다", async () => {
    states.list = [{ number: 7, headRefName: "feat/a", state: "MERGED" }]
    const r = await sync([{ id: "a", status: "doing", branch: "feat/a", stages: "pr=1,merge=2", details: [step("1. PR", false), step("2. 머지", false)] }], ["--open-prs", "[]"])
    assert.equal(r.code, 0, r.result.stderr)
    assert.equal(r.board.a.status, "done")
    assert.deepEqual(r.board.a.details, [step("1. PR", true), step("2. 머지", true)])
    assert.equal(r.board.a.pr, 7)
    assert.equal(r.board.a["merged-pr"], 7)
  })

  test("done 지점이 release 면 머지 뒤에도 doing 으로 두고 pr 칸을 남기며 다시 판정하지 않는다", async () => {
    config({ board: { done_after: "release" }, finish: { task_pattern: "^\\[(PROJ-[0-9]+)\\]" } })
    states["7"] = "MERGED"
    states["info:7"] = { title: "[PROJ-1] 작업", headRefName: "feat/a" }
    const r = await sync([{ id: "a", status: "doing", pr: 7, stages: "pr=1,merge=2,deploy=3,release=4", details: four }])
    assert.equal(r.code, 0, r.result.stderr)
    assert.equal(r.board.a.status, "doing")
    assert.equal(r.board.a.pr, 7)
    assert.equal(r.board.a["merged-pr"], 7)
    assert.deepEqual(r.board.a.details, [step("1. PR", true), step("2. 머지", true), step("3. 배포", false), step("4. 릴리스", false)])
    const again = await run(["--board", board, "--repo", tmp])
    assert.equal(again.code, 0, again.stderr)
    assert.match(again.stdout, /바뀐 항목 없음/)
  })

  test("done 지점 앞의 wait 단계가 남아 있으면 머지해도 항목을 done 으로 바꾸지 않는다", async () => {
    config({ finish: { task_pattern: "^\\[(PROJ-[0-9]+)\\]" } })
    states["7"] = "MERGED"
    states["info:7"] = { title: "[PROJ-1] 작업", headRefName: "feat/a" }
    const details = [step("1. PR", true), step("2. [wait: 기획 확인] 확인", false), step("3. 머지", false)]
    const r = await sync([{ id: "a", status: "doing", pr: 7, stages: "pr=1,merge=3", details }])
    assert.equal(r.code, 0, r.result.stderr)
    assert.equal(r.board.a.status, "wait")
    assert.equal(r.board.a["merged-pr"], 7)
    assert.deepEqual(r.board.a.details, [step("1. PR", true), step("2. [wait: 기획 확인] 확인", false), step("3. 머지", true)])
    assert.match(r.result.stdout, /끝나지 않은 wait 단계 2/)
  })

  test("이미 반영한 머지에서 다시 연 수동 단계는 끝내지 않고 항목을 닫지 않는다", async () => {
    config({ finish: { task_pattern: "^\\[(PROJ-[0-9]+)\\]" } })
    states["7"] = "MERGED"
    states["info:7"] = { title: "[PROJ-1] 작업", headRefName: "feat/a" }
    const details = [step("1. PR", true), step("2. 수동 확인", false), step("3. 머지", true)]
    const r = await sync([{ id: "a", status: "doing", pr: 7, "merged-pr": 7, stages: "pr=1,merge=3", details }])
    assert.equal(r.code, 0, r.result.stderr)
    assert.equal(r.board.a.status, "doing")
    assert.deepEqual(r.board.a.details, details)
  })

  test("확인 대기가 남은 채 다시 연 수동 단계는 다음 동기화가 끝내지 않는다", async () => {
    config({ finish: { task_pattern: "^\\[(PROJ-[0-9]+)\\]" } })
    states["7"] = "MERGED"
    states["info:7"] = { title: "[PROJ-1] 작업", headRefName: "feat/a" }
    const details = [step("1. PR", true), step("2. [wait: 기획 확인] 확인", false), step("3. 수동 확인", false), step("4. 머지", true)]
    const r = await sync([{ id: "a", status: "doing", pr: 7, "merged-pr": 7, stages: "pr=1,merge=4", details }])
    assert.equal(r.code, 0, r.result.stderr)
    assert.notEqual(r.board.a.status, "done")
    assert.equal(r.board.a.details[2].done, false)
    assert.equal(r.board.a.details[1].done, false)
  })

  test("wait 단계를 끝내면 이미 반영한 머지의 항목을 done 으로 바꾼다", async () => {
    config({ finish: { task_pattern: "^\\[(PROJ-[0-9]+)\\]" } })
    states["7"] = "MERGED"
    states["info:7"] = { title: "[PROJ-1] 작업", headRefName: "feat/a" }
    const details = [step("1. PR", true), step("2. [wait: 기획 확인] 확인", true), step("3. 머지", true)]
    const r = await sync([{ id: "a", status: "doing", pr: 7, "merged-pr": 7, stages: "pr=1,merge=3", details }])
    assert.equal(r.code, 0, r.result.stderr)
    assert.equal(r.board.a.status, "done")
  })

  test("마지막 PR 을 판정하지 못해도 모든 단계와 작업이 끝났으면 done 으로 바꾼다", async () => {
    states["7"] = "MERGED"
    const r = await sync([{ id: "a", status: "doing", pr: 7, stages: "pr=1,merge=2", details: [step("1. PR", false), step("2. 머지", false)] }])
    assert.equal(r.code, 0, r.result.stderr)
    assert.equal(r.board.a.status, "done")
    assert.deepEqual(r.board.a.details, [step("1. PR", true), step("2. 머지", true)])
    assert.match(r.result.stdout, /마지막 PR 을 판정하지 못했지만 모든 단계가 끝났고 열린 PR, 작업 중 worker, 남은 일 줄이 없어 done 으로 바꾼다/)
  })

  test("마지막 PR 판정 규칙이 없어도 마일스톤의 머지를 반영하고 후속 작업은 남긴다", async () => {
    states["7"] = "MERGED"
    const details = ["1. PR 머지", "2. [wait: PR #7 머지] 설치 확인", "3. #7 다음 PR"]
    const first = await sync([{ id: "later", status: "doing", pr: 7, stages: "merge=1", details }])
    const again = await sync([first.board.later])
    for (const result of [first, again]) {
      assert.equal(result.code, 0, result.result.stderr)
      assert.equal(result.board.later.status, "doing")
      assert.deepEqual(result.board.later.details, [step("1. PR #7 머지", true), step("2. 설치 확인", false), step(details[2], false)])
    }
  })

  test("마지막 PR 판정 규칙을 읽지 못하면 모든 단계가 끝나도 done 으로 바꾸지 않는다", async () => {
    config({ finish: { task_pattern: "[" } })
    states["7"] = "MERGED"
    const details = [step("1. PR", false), step("2. 머지", false)]
    const r = await sync([{ id: "a", status: "doing", pr: 7, stages: "pr=1,merge=2", details }])
    assert.equal(r.code, 0, r.result.stderr)
    assert.equal(r.board.a.status, "doing")
    assert.deepEqual(r.board.a.details, details)
    assert.match(r.result.stderr, /마지막 PR 판정 규칙을 읽지 못해 머지 단계만 끝낸다/)
    assert.match(r.result.stdout, /마지막 PR 판정 규칙을 읽지 못해 done 으로 바꾸지 않는다/)
  })

  test("마지막 PR 을 판정하지 못했을 때 작업 중 worker, 열린 PR, 남은 단계가 있으면 그대로 둔다", async () => {
    states["7"] = "MERGED"
    states["8"] = "OPEN"
    const cases = [
      { id: "worker", pr: 7, stages: "pr=1,merge=2", details: [step("1. PR", false), step("2. 머지", false)], workers: [worker("impl", "r", "d1")] },
      { id: "open", pr: "7, 8", stages: "pr=1,merge=2", details: [step("1. PR", false), step("2. 머지", false)] },
      { id: "step", pr: 7, stages: "pr=1,merge=2", details: [step("1. PR", false), step("2. 머지", false), step("3. 추가 확인", false)] },
    ].map((item) => ({ status: "doing", ...item }))
    const r = await sync(cases)
    assert.equal(r.code, 0, r.result.stderr)
    for (const id of ["worker", "step"]) {
      assert.equal(r.board[id].status, "doing")
      assert.deepEqual(r.board[id].details, cases.find((item) => item.id === id)?.details)
    }
    assert.equal(r.board.open.status, "doing")
    assert.deepEqual(r.board.open.details, [step("1. PR", true), step("2. 머지", true)])
    assert.equal(String(r.board.open.pr), "8")
    assert.equal(String(r.board.open["merged-pr"]), "7")
  })

  test("판정하지 못한 PR 은 다른 Run 의 끝난 구현 worker 줄이 working 으로 남았을 뿐이면 done 으로 바꾼다", async () => {
    states["7"] = "MERGED"
    states.dispatches = { d1: "completed" }
    const r = await sync([{ id: "a", status: "doing", pr: 7, stages: "pr=1,merge=2", details: [step("1. PR", false), step("2. 머지", false)], workers: [worker("impl", "r", "d1", { pr: 7 })] }])
    assert.equal(r.code, 0, r.result.stderr)
    assert.equal(r.board.a.status, "done")
    assert.deepEqual(r.board.a.details, [step("1. PR", true), step("2. 머지", true)])
    // worker 생존은 잠금 밖에서 한 번만 묻고, 잠금 안의 다시 계산은 그 결과를 쓴다
    assert.equal(
      readFileSync(join(tmp, "orca-calls.log"), "utf8")
        .split("\n")
        .filter((line) => line.includes("worker-show")).length,
      1,
    )
  })

  test("판정하지 못한 PR 은 살아 있거나 조회하지 못한 worker 줄이 있으면 done 으로 바꾸지 않는다", async () => {
    states["7"] = "MERGED"
    states.dispatches = { live: "running", empty: "", odd: "unknown", gone: "abandoned" }
    for (const dispatch of ["live", "empty", "odd", "gone", "missing"]) {
      const r = await sync([{ id: "a", status: "doing", pr: 7, stages: "pr=1,merge=2", details: [step("1. PR", false), step("2. 머지", false)], workers: [worker("impl", "r", dispatch, { pr: 7 })] }])
      assert.equal(r.code, 0, r.result.stderr)
      assert.equal(r.board.a.status, "doing", dispatch)
    }
  })

  test("판정하지 못한 PR 은 살아 있는 리뷰와 검증 worker 가 있어도 상태를 묻지 않고 done 으로 바꾼다", async () => {
    states["7"] = "MERGED"
    states.dispatches = { d1: "running", d2: "running" }
    const workers = [worker("review", "r", "d1", { pr: 7 }), worker("verify", "v", "d2")]
    const r = await sync([{ id: "a", status: "doing", pr: 7, stages: "pr=1,merge=2", details: [step("1. PR", false), step("2. 머지", false)], workers }])
    assert.equal(r.code, 0, r.result.stderr)
    assert.equal(r.board.a.status, "done")
    assert.equal(r.board.a.workers.length, 2, "끝날 때까지 줄은 남는다")
  })

  test("배포 워크플로가 머지 커밋을 성공으로 배포했으면 [deploy] 단계까지 끝낸다", async () => {
    const sha = mergeSha()
    config({ board: { done_after: "release" }, finish: { deploy_workflow: "deploy.yml", deploy_branch: "main" } })
    states["7"] = "MERGED"
    states["merge:7"] = sha
    states.runs = [{ headSha: sha, status: "completed", conclusion: "success" }]
    const r = await sync([{ id: "a", status: "doing", pr: 7, "merged-pr": 7, stages: "pr=1,merge=2,deploy=3,release=4", details: four.map((d, i) => (i < 2 ? { ...d, done: true } : d)) }])
    assert.equal(r.code, 0, r.result.stderr)
    assert.equal(r.board.a.status, "doing")
    assert.deepEqual(r.board.a.details, [step("1. PR", true), step("2. 머지", true), step("3. 배포", true), step("4. 릴리스", false)])
  })

  test("다른 항목의 PR 대기를 푼 다음 배포가 성공해도 설치 확인은 끝내지 않는다", async () => {
    const sha = mergeSha()
    config({ board: { done_after: "deploy" }, finish: { task_pattern: "^\\[(PROJ-[0-9]+)\\]", deploy_workflow: "deploy.yml", deploy_branch: "main" } })
    states["7"] = "MERGED"
    states["info:7"] = { title: "[PROJ-1] 작업", headRefName: "feat/a" }
    states["merge:7"] = sha
    states["99"] = "OPEN"
    states.runs = [{ headSha: sha, status: "in_progress", conclusion: null }]
    const wait = "2. [wait: PR #99 머지] 설치 확인"
    const merged = await sync([{ id: "other", status: "doing", pr: 7, stages: "merge=1,deploy=3", details: ["1. PR 머지", wait, "3. 배포"] }])
    assert.equal(merged.code, 0, merged.result.stderr)
    assert.deepEqual(merged.board.other.details, [step("1. PR #7 머지", true), step(wait, false), step("3. 배포", false)])

    states["99"] = "MERGED"
    const released = await sync([merged.board.other])
    assert.equal(released.code, 0, released.result.stderr)
    assert.deepEqual(released.board.other.details, [step("1. PR #7 머지", true), step("2. 설치 확인", false), step("3. 배포", false)])

    states.runs = [{ headSha: sha, status: "completed", conclusion: "success" }]
    const deployed = await sync([released.board.other])
    assert.equal(deployed.code, 0, deployed.result.stderr)
    assert.deepEqual(deployed.board.other.details, [step("1. PR #7 머지", true), step("2. 설치 확인", false), step("3. 배포", true)])
    assert.equal(deployed.board.other.status, "doing")
  })

  test("머지를 처음 보는 틱에 배포가 이미 끝났으면 [deploy] 단계까지 끝내고 닫는다", async () => {
    const sha = mergeSha()
    config({ board: { done_after: "deploy" }, finish: { task_pattern: "^\\[(PROJ-[0-9]+)\\]", deploy_workflow: "deploy.yml", deploy_branch: "main" } })
    states["7"] = "MERGED"
    states["info:7"] = { title: "[PROJ-1] 작업", headRefName: "feat/a" }
    states["merge:7"] = sha
    states.runs = [{ headSha: sha, status: "completed", conclusion: "success" }]
    const r = await sync([{ id: "a", status: "doing", pr: 7, stages: "pr=1,merge=2,deploy=3", details: four.slice(0, 3) }])
    assert.equal(r.code, 0, r.result.stderr)
    assert.equal(r.board.a.status, "done")
    assert.equal(r.board.a.details[2].done, true)
  })

  test("보드 설정을 읽지 못하면 처음 보는 머지도 이미 반영한 머지도 닫지 않는다", async () => {
    config({ board: { done_after: "없는 지점" } })
    states["7"] = states["8"] = "MERGED"
    const items = [
      { id: "fresh", status: "doing", pr: "7", stages: "merge=1", details: [step("1. PR #7 머지", false)] },
      { id: "reflected", status: "doing", pr: "8", "merged-pr": "8", stages: "merge=1", details: [step("1. PR #8 머지", true)] },
    ]
    const r = await sync(items)
    assert.equal(r.code, 0, r.result.stderr)
    assert.match(r.result.stderr, /보드 설정을 읽지 못해/)
    assert.deepEqual([r.board.fresh, r.board.reflected], items)
  })

  test("이미 반영해 pr 칸에서 뺀 중간 PR 은 브랜치로 다시 잇지 않아 항목을 닫지 않는다", async () => {
    states["7"] = "MERGED"
    states.list = [{ number: 7, headRefName: "feat/a", state: "MERGED" }]
    const item = { id: "a", status: "doing", branch: "feat/a", "merged-pr": 7, stages: "merge=1", details: [step("1. PR #7 머지", true)] }
    const r = await sync([item], ["--open-prs", "[]"])
    assert.equal(r.code, 0, r.result.stderr)
    assert.deepEqual(r.board.a, item)
  })

  test("PR 번호를 더하면 줄 길이를 넘는 머지 줄은 두고 나머지 단계는 반영한다", async () => {
    states["123"] = "OPEN"
    const line = `1. PR ${"가".repeat(76)}`
    const r = await sync([{ id: "a", status: "doing", pr: 123, stages: "merge=1", details: [step(line, false), step("2. [wait: 2020-01-01 00:00] 확인", false)] }])
    assert.equal(r.code, 0, r.result.stderr)
    assert.deepEqual(r.board.a.details, [step(line, false), step("2. 확인", false)])
  })

  test("워크트리가 새 브랜치를 열었으면 그 브랜치의 PR 을 이으며 대표 브랜치 칸도 바꾼다", async () => {
    git(tmp, "init", "-b", "feat/new")
    states["9"] = "OPEN"
    const here = basename(tmp)
    const r = await sync(
      [{ id: "a", status: "doing", worktree: here, branch: "feat/old", details: [step("1. 구현", false)], workers: [worker("impl", here, "d1", { branch: "feat/old" })] }],
      ["--open-prs", JSON.stringify([{ number: 9, headRefName: "feat/new" }])],
    )
    assert.equal(r.code, 0, r.result.stderr)
    assert.equal(r.board.a.pr, 9)
    assert.equal(r.board.a.branch, "feat/new")
  })

  test("배포 브랜치와 이름이 같은 태그가 있어도 원격에만 있던 머지 커밋의 배포를 확인한다", async (t) => {
    mergeSha()
    const [origin, dev] = [join(tmp, "origin.git"), join(tmp, "dev")]
    git(tmp, "init", "-q", "--bare", "-b", "main", origin)
    git(tmp, "remote", "add", "origin", origin)
    git(tmp, "push", "-q", "origin", "main")
    git(tmp, "push", "-q", "origin", "HEAD:refs/tags/main")
    git(tmp, "clone", "-q", origin, dev)
    git(dev, "commit", "--allow-empty", "-qm", "merge 7")
    git(dev, "push", "-q", "origin", "HEAD:refs/heads/main")
    const sha = git(dev, "rev-parse", "HEAD")
    tagFirst(t, MemoryGit.prototype, "main")
    config({ board: { done_after: "release" }, finish: { deploy_workflow: "deploy.yml", deploy_branch: "main" } })
    states["7"] = "MERGED"
    states["merge:7"] = sha
    states.runs = [{ headSha: sha, status: "completed", conclusion: "success" }]
    const r = await sync([{ id: "a", status: "doing", pr: 7, "merged-pr": 7, stages: "pr=1,merge=2,deploy=3,release=4", details: four.map((d, i) => (i < 2 ? { ...d, done: true } : d)) }])
    assert.equal(r.code, 0, r.result.stderr)
    assert.deepEqual((r.board.a.details as Json[])[2], step("3. 배포", true))
  })

  test("배포가 끝나지 않았으면 [deploy] 단계를 그대로 둔다", async () => {
    const sha = mergeSha()
    config({ board: { done_after: "release" }, finish: { task_pattern: "^\\[(PROJ-[0-9]+)\\]", deploy_workflow: "deploy.yml", deploy_branch: "main" } })
    states["7"] = "MERGED"
    states["info:7"] = { title: "[PROJ-1] 작업", headRefName: "feat/a" }
    states["merge:7"] = sha
    states.runs = [{ headSha: sha, status: "in_progress", conclusion: null }]
    const r = await sync([{ id: "a", status: "doing", pr: 7, stages: "pr=1,merge=2,deploy=3,release=4", details: four }])
    assert.equal(r.code, 0, r.result.stderr)
    assert.deepEqual(r.board.a.details, [step("1. PR", true), step("2. 머지", true), step("3. 배포", false), step("4. 릴리스", false)])
  })

  test("중간 PR 은 pr 칸을 비우고 merged-pr 에 쌓고 남은 일 줄을 둔다", async () => {
    mkdirSync(join(tmp, ".orch"), { recursive: true })
    writeFileSync(join(tmp, ".orch", "config.json"), JSON.stringify({ finish: { task_pattern: "^\\[(PROJ-[0-9]+)\\]" } }))
    states["7"] = "MERGED"
    states["info:7"] = { title: "[PROJ-1] 앞 PR", headRefName: "feat/a" }
    states.open = [{ number: 8, title: "[PROJ-1] 뒤 PR" }]
    const r = await sync([{ id: "a", status: "doing", pr: 7, "merged-pr": 5, stages: "pr=1,merge=2", details: [step("1. PR", false), step("2. 머지", false)] }])
    assert.equal(r.code, 0, r.result.stderr)
    assert.equal(r.board.a.status, "doing")
    assert.equal("pr" in r.board.a, false)
    assert.equal(r.board.a["merged-pr"], "5, 7")
    assert.deepEqual(r.board.a.details, [step("1. PR", true), step("2. 머지", true), step("남은 일: PR #8", false)])
  })

  test("git 워크트리 목록에 없는 worktree 칸은 done 항목도 비운다", async () => {
    gitRepo()
    const r = await sync([
      { id: "gone", status: "done", worktree: "removed-wt" },
      { id: "here", status: "wait", worktree: basename(tmp) },
    ])
    assert.equal(r.code, 0, r.result.stderr)
    assert.equal("worktree" in r.board.gone, false)
    assert.equal(r.board.here.worktree, basename(tmp))
  })
})

describe("board-sync 의 GitHub 조회 묶기", () => {
  type Options = { batch?: boolean; missingHeads?: string[]; missingNumbers?: number[]; failures?: string[] }

  // batch 가 false 면 저장소 주소를 읽지 못해 브랜치와 PR 을 하나씩 묻는다. 묶기 전과 같은 조회다.
  // missingHeads, missingNumbers 는 묶음 응답에서 빠지는 이름과 번호, failures 는 하나씩 물어도 실패하는 gh 명령 조각이다
  class BatchGitHub extends MemoryGitHub {
    private readonly options: Options

    constructor(prs: Record<string, PrFacts>, options: Options) {
      super({ prs, repo: options.batch === false ? {} : { url: "https://github.example/owner/repo" } })
      this.options = options
      this.pulls = {
        ...this.pulls,
        byNumbers: (ref, numbers, withHead, read) =>
          this.answer("pulls.byNumbers", [ref, numbers, withHead, read], ghArgv.byNumbers(ref, numbers, withHead, read), ref.host, () => {
            const seen = numbers.filter((n) => prs[n] && !options.missingNumbers?.includes(n))
            return new Map(seen.map((n) => [n, { state: prs[n].state, ...(read.draft ? { isDraft: prs[n].isDraft ?? false } : {}) }] as const))
          }),
      }
    }

    protected override failureOf(_method: unknown, call: { args: string[] }) {
      return this.options.failures?.some((part) => call.args.join(" ").includes(part)) ? { kind: "exit" as const, code: 1, stderr: "HTTP 502" } : undefined
    }

    protected override byHead(head: string): PrRow[] | undefined {
      return this.options.missingHeads?.includes(head) ? undefined : super.byHead(head)
    }

    // gh pr list 처럼 만든 시각 역순으로 준다
    protected override listRows(query: PrListQuery): PrFacts[] | number | undefined {
      const rows = super.listRows({ ...query, limit: undefined, fields: `${query.fields},createdAt` })
      return Array.isArray(rows) ? rows.sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt))).slice(0, query.limit) : rows
    }
  }

  const pr = (state: string, headRefName: string, at = 1, isDraft = false): PrFacts => ({
    state,
    headRefName,
    isDraft,
    title: "제목",
    createdAt: `2026-01-${String(at).padStart(2, "0")}T00:00:00Z`,
  })

  async function syncWith(items: Json[], prs: Record<string, PrFacts>, options: Options = {}) {
    const github = new BatchGitHub(structuredClone(prs), options)
    writeFileSync(join(tmp, "state.json"), "{}")
    writeFileSync(board, JSON.stringify({ items }))
    const result = await run(["--board", board, "--repo", tmp], { command: (args) => withGitHub(github, () => main(args)) })
    assert.equal(result.code, 0, result.stderr)
    const methods = github.calls.map(({ method }) => method)
    const count = (method: string) => methods.filter((one) => one === method).length
    const byHead = github.calls.filter(({ method, args }) => method === "pulls.list" && (args[0] as PrListQuery).head !== undefined).map(({ args }) => (args[0] as PrListQuery).head)
    // 새로 연결한 PR 을 캐시 없이 확인하는 조회(noteLinked)는 묶지 않으므로 뺀다
    const viewed = github.calls
      .filter(({ method, args }) => method === "pulls.viewJson" && args[1] === "state,isDraft" && (args[2] as { cache?: boolean }).cache !== false)
      .map(({ args }) => Number(args[0]))
    return { board: load(), stdout: result.stdout, total: methods.length, count, byHead, viewed }
  }

  // 묶어 읽은 결과가 하나씩 읽은 결과와 같은지 보고 묶어 읽은 쪽을 돌려준다
  async function sameAsBefore(items: Json[], prs: Record<string, PrFacts>, options: Options = {}) {
    const before = await syncWith(items, prs, { ...options, batch: false })
    const after = await syncWith(items, prs, options)
    // 두 실행이 초 경계를 넘으면 기록 시각만 달라지므로 시각은 비교하지 않는다
    const untimed = (value: unknown) => JSON.parse(JSON.stringify(value, (key, item) => (key === "at" || key === "stepAt" || key === "completedAt" ? null : item)))
    assert.deepEqual(untimed(after.board), untimed(before.board))
    assert.equal(after.stdout, before.stdout)
    return after
  }

  test("브랜치 20개와 PR 20개를 맞출 때 조회는 4번을 넘지 않는다", async () => {
    const numbers = Array.from({ length: 20 }, (_, i) => i + 1)
    const items = [
      ...numbers.map((n) => ({ id: `branch-${n}`, status: "doing", branch: `feat/${n}`, details: ["1. 구현"] })),
      ...numbers.map((n) => ({ id: `pr-${n}`, status: "doing", pr: 100 + n, details: [`1. PR #${100 + n} 머지`] })),
    ]
    const prs = Object.fromEntries(numbers.map((n) => [100 + n, pr(n % 2 ? "MERGED" : "OPEN", `other/${n}`)]))
    const got = await sameAsBefore(items, prs)
    assert.equal(got.board["pr-1"].status, "done")
    assert.equal(got.board["pr-2"].status, "doing")
    // 저장소 주소, 열린 PR 목록, 브랜치 묶음, 번호 묶음이 하나씩이다
    assert.ok(got.total <= 4, `조회 ${got.total}번`)
    assert.deepEqual([got.count("repos.info"), got.count("pulls.byHeads"), got.count("pulls.byNumbers"), got.byHead, got.viewed], [1, 1, 1, [], []])
  })

  test("다른 항목의 PR 머지를 기다리는 단계가 20개여도 그 PR 을 한 번에 묶어 읽는다", async () => {
    const numbers = Array.from({ length: 20 }, (_, i) => i + 1)
    const items = numbers.map((n) => ({ id: `wait-${n}`, status: "wait", details: [step(`1. [wait: PR #${100 + n} 머지] 이어서`, false)] }))
    const prs = Object.fromEntries(numbers.map((n) => [100 + n, pr(n % 2 ? "MERGED" : "OPEN", `other/${n}`)]))
    const got = await sameAsBefore(items, prs)
    assert.deepEqual([got.board["wait-1"].status, got.board["wait-2"].status], ["doing", "wait"])
    assert.deepEqual([got.count("pulls.byNumbers"), got.viewed], [1, []])
  })

  test("물을 브랜치와 PR 이 하나뿐이면 저장소 주소를 묻지 않고 바로 읽는다", async () => {
    const got = await syncWith([{ id: "a", status: "doing", pr: 7, details: ["1. PR #7 머지"] }], { 7: pr("MERGED", "feat/a") })
    assert.equal(got.board.a.status, "done")
    assert.deepEqual([got.total, got.viewed], [1, [7]])
  })

  test("PR 이 6개인 브랜치는 다시 읽어 여섯째로 오래된 머지 PR 을 연결한다", async () => {
    const items = [
      { id: "a", status: "doing", branch: "feat/a", details: ["1. 구현"] },
      { id: "b", status: "doing", branch: "feat/b", details: ["1. 구현"] },
    ]
    const closed = [2, 3, 4, 5, 6].map((n) => [n, pr("CLOSED", "feat/a", n)] as const)
    const got = await sameAsBefore(items, { 1: pr("MERGED", "feat/a", 1), ...Object.fromEntries(closed), 7: pr("MERGED", "feat/b", 7) })
    assert.equal(got.board.a["merged-pr"], 1)
    assert.equal(got.board.b["merged-pr"], 7)
    assert.deepEqual(got.byHead, ["feat/a"])
  })

  test("묶음에서 빠진 브랜치와 PR 만 하나씩 다시 읽어 같은 판정을 낸다", async () => {
    const items = [
      { id: "a", status: "doing", branch: "feat/a", details: ["1. 구현"] },
      { id: "b", status: "doing", branch: "feat/b", details: ["1. 구현"] },
      { id: "c", status: "doing", pr: 8, details: ["1. PR #8 머지"] },
      { id: "d", status: "doing", pr: 9, details: ["1. PR #9 머지"] },
    ]
    const prs = { 6: pr("MERGED", "feat/a"), 7: pr("MERGED", "feat/b"), 8: pr("MERGED", "feat/c"), 9: pr("MERGED", "feat/d") }
    const got = await sameAsBefore(items, prs, { missingHeads: ["feat/a"], missingNumbers: [8] })
    assert.equal(got.board.a["merged-pr"], 6)
    assert.equal(got.board.c.status, "done")
    assert.deepEqual([got.byHead, got.viewed], [["feat/a"], [8]])
  })

  test("묶어 읽은 PR 가운데 머지 없이 닫힌 PR 은 잇지 않는다", async () => {
    const items = ["feat/a", "feat/b"].map((branch, i) => ({ id: branch, status: "doing", branch, details: [step(`1. PR #${i + 5} 머지`, false), step("2. 확인", false)] }))
    const { board } = await sameAsBefore(items, { "5": pr("MERGED", "feat/a", 1), "9": pr("CLOSED", "feat/a", 2), "6": pr("MERGED", "feat/b") })
    assert.equal(board["feat/a"]["merged-pr"], 5)
  })

  test("묶음이 실패하면 모두 하나씩 읽고, 그것도 실패한 PR 은 닫지 않는다", async () => {
    const items = [
      { id: "a", status: "doing", pr: 8, details: ["1. PR #8 머지"] },
      { id: "b", status: "doing", pr: 9, details: ["✓ 1. 구현"] },
    ]
    const got = await sameAsBefore(items, { 8: pr("MERGED", "feat/a"), 9: pr("CLOSED", "feat/b") }, { failures: ["graphql", "pr view 9"] })
    assert.equal(got.board.a.status, "done")
    assert.equal(got.board.b.status, "doing")
    assert.deepEqual(got.viewed, [8, 9])
  })

  test("Draft 를 푼 PR 은 다음 동기화에서 wait 항목을 doing 으로 되돌린다", async () => {
    const items = [
      { id: "a", status: "wait", pr: 8, details: ["1. [ask] 확인", "2. 머지"] },
      { id: "b", status: "wait", pr: 9, details: ["1. [ask] 확인", "2. 머지"] },
    ]
    const draft = await sameAsBefore(items, { 8: pr("OPEN", "feat/a", 1, true), 9: pr("OPEN", "feat/b", 1, true) })
    assert.deepEqual([draft.board.a.status, draft.board.b.status], ["wait", "wait"])
    const ready = await sameAsBefore(items, { 8: pr("OPEN", "feat/a", 1, false), 9: pr("OPEN", "feat/b", 1, true) })
    assert.deepEqual([ready.board.a.status, ready.board.b.status], ["doing", "wait"])
    assert.deepEqual(ready.viewed, [])
  })

  test("complete 는 PR 이 5개 찬 이름과 읽지 않은 이름에 null 을 돌려준다", () => {
    const rows = (head: string, count: number, from: number) => Array.from({ length: count }, (_, i) => [String(from + i), { state: "CLOSED", headRefName: head }] as const)
    const memory = new MemoryGitHub({ repo: { url: "https://github.example/owner/repo" }, prs: Object.fromEntries([...rows("full", 5, 1), ...rows("four", 4, 11)]) })
    withGitHub(memory, () => {
      const prs = new PrLookup("/repo", "number,state")
      prs.prefetch(["full", "four", "none"])
      assert.equal(prs.complete("full"), null)
      assert.equal(prs.complete("four")?.length, 4)
      assert.deepEqual(prs.complete("none"), [])
      assert.equal(prs.complete("unread"), null)
    })
  })

  test("snapshots 는 draft 를 읽지 못한 번호를 빼고, GraphQL 이 받지 못하는 큰 번호를 묶음에 넣지 않는다", () => {
    const memory = new MemoryGitHub({ repo: { url: "https://github.example/owner/repo" } })
    const stdout = JSON.stringify({ data: { repository: { n0: { state: "OPEN", isDraft: true }, n1: { state: "OPEN" }, n2: null } } })
    memory.failNext("pulls.byNumbers", { kind: "exit", code: 1, stdout })
    const got = withGitHub(memory, () => new PrLookup("/repo", "number,state").snapshots([41, 42, 43, 20261224145000]))
    assert.deepEqual([...got], [[41, { state: "OPEN", draft: true }]])
    assert.deepEqual(memory.calls.at(-1)?.args[1], [41, 42, 43])
  })
})
