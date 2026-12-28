// orch board 의 도움말, set(상태, 제목, 우선순위), 기능 폴더를 진입점(bin/orch.ts)의 main 으로 본다. 준비 도구는 board-edit-world.ts 에 있다.
// 단계 편집은 board-edit-step.spec.ts, 보드 위치와 읽기, 삭제, 되돌리기, worker 줄은 board-edit-repo.spec.ts 가 본다.
// 프로세스를 띄우지 않는다. 진입점과 board-edit.ts 의 main 을 이 프로세스에서 부른다.

import assert from "node:assert/strict"
import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { test } from "node:test"
import { SESSION_ENV } from "../../../../scripts/run-tests.ts"
import { main as entry } from "../../bin/orch.ts"
import { repo, file, save, item, inEntry } from "../../tests/helpers/board-edit-world.ts"

// `node --test` 로 바로 돌리면 실행한 세션의 ORCA, ORCH 변수가 남아 진입점의 안내가 달라진다. run-tests.ts 와 같은 변수를 뺀다
for (const key of Object.keys(process.env)) if (SESSION_ENV.test(key)) delete process.env[key]

// 진입점을 부르는 도우미는 파일마다 둔다. scripts/test-runner/check-subcommand-tests.ts 가 같은 파일 안의 호출만 하위 명령 확인으로 센다
async function orch(args: string[], cwd = repo) {
  const result = await inEntry((start) => entry(["board", ...args], start), cwd)
  assert.deepEqual(result.spawned, [])
  return result
}

async function ok(args: string[], output: string, cwd = repo) {
  const result = await orch(args, cwd)
  assert.equal(result.code, 0, result.err)
  assert.equal(result.out, output + "\n")
  return result
}

async function refused(args: string[], reason: RegExp, code = 1) {
  const before = readFileSync(file, "utf8")
  const result = await orch(args)
  assert.equal(result.code, code, JSON.stringify(result))
  assert.equal(result.out, "")
  assert.match(result.err, reason)
  assert.equal(readFileSync(file, "utf8"), before)
}

test("도움말과 명령 표가 새 명령을 보이고 사용법 오류는 2 다", async () => {
  save([item()])
  const help = await orch(["--help"])
  assert.equal(help.code, 0, help.err)
  for (const verb of ["set", "step", "add-step", "show"]) assert.match(help.out, new RegExp(`orch board ${verb}`))
  for (const args of [
    ["set", "x"],
    ["set", "x", "done", "extra"],
    ["show"],
    ["show", "x", "extra"],
    ["step", "x", "one", "done"],
    ["step", "x", "9", "text"],
    ["step", "x", "9", "done", "--on", "1 merge"],
    ["step", "x", "9", "auto", "조건"],
    ["step", "x", "9", "ask", "--on", "1 merge"],
    ["step", "x", "9", "plain", "조건"],
    ["step", "x", "9", "Auto"],
    ["step", "x", "9", "wait", "a", "b"],
    ["step", "x", "9", "wait", "조건", "--on", "1 merge"],
    ["add-step", "x"],
    ["show", "x", "--bad"],
  ]) {
    await refused(args, /사용법/, 2)
  }
})
test("인자 오류는 그 동작의 사용법만 내고 다른 동작의 사용법은 내지 않는다", async () => {
  save([item()])
  const result = await orch(["set", "x", "done", "extra"])
  assert.equal(result.code, 2, result.err)
  assert.match(result.err, /사용법:\norch board set /)
  assert.doesNotMatch(result.err, /orch board add-step|orch board pr-row|orch board check/)
})
test("- 로 시작하는 글은 번호를 붙여 다시 쓸 수 있게 안내한다", async () => {
  save([item()])
  await refused(["add-step", "x", "- 하위 항목"], /단계 번호를 앞에 붙인다/, 2)
  await ok(["add-step", "x", "10. - 하위 항목"], "BOARD-STEP-ADD x 10")
  assert.equal(JSON.parse(readFileSync(file, "utf8")).items[0].details.at(-1).text, "10. - 하위 항목")
})

test("add-step 은 기능 단계로 읽지 못할 줄도 저장하되 단계 꼴로 고치라고 경고한다", async () => {
  save([item()])
  const warned = await ok(["add-step", "x", "10. 구현 PR(파일 읽기)"], "BOARD-STEP-ADD x 10")
  assert.match(warned.err, /STEP-FORM-WARN x 10: 기능 단계로 읽지 못하는 줄이다.*orch board step x 10 text/)
  assert.equal(JSON.parse(readFileSync(file, "utf8")).items[0].details.at(-1).text, "10. 구현 PR(파일 읽기)")
  const clean = await ok(["add-step", "x", "11. [ask] 기능 implementation 2/3 (PR2 설명)"], "BOARD-STEP-ADD x 11")
  assert.doesNotMatch(clean.err, /STEP-FORM-WARN/)
  assert.doesNotMatch((await ok(["add-step", "x", "12. PR 머지 확인"], "BOARD-STEP-ADD x 12")).err, /STEP-FORM-WARN/)
})

test("최대 단계보다 10 넘게 큰 번호로 시작하면 업무 번호 표기를 안내한다", async () => {
  save([item()])
  await refused(["add-step", "x", "20. 검증"], /현재 최대 단계 번호 9/)
  await refused(["add-step", "x", "575. 업무 575 확인"], /업무 575/)
  await refused(["step", "x", "9", "text", "575. 업무 575 확인"], /업무 575/)
  await ok(["step", "x", "9", "text", "9. 업무 575 확인"], "BOARD-STEP x 9 text")
  await ok(["add-step", "x", "19. 검증"], "BOARD-STEP-ADD x 19")
  await ok(["add-step", "x", "업무 575 확인"], "BOARD-STEP-ADD x 20")
})

test("set 은 상태만 바꾸고 없는 항목과 진행률 없는 doing 을 거절한다", async () => {
  save([item(), item({ id: "empty", status: "wait", details: [] })])
  for (const state of ["decide", "wait", "done", "doing"]) await ok(["set", "x", state], `BOARD-SET x ${state}`)
  await refused(["set", "x", "bad"], /decide.*doing.*wait.*done/)
  await refused(["set", "x", ""], /decide.*doing.*wait.*done/)
  await refused(["set", "missing", "wait"], /항목이 없다/)
  await refused(["set", "99", "wait"], /항목이 없다/)
  await refused(["set", "empty", "doing"], /진행률|단계/)
  const saved = readFileSync(file, "utf8")
  assert.equal(saved, JSON.stringify(JSON.parse(saved), null, 1))
  assert.equal(JSON.parse(saved).items[0].title, "작업")
})

test("doing 으로 바뀔 때 첫 미완료 단계가 worker 몫이면 띄우기 안내를 한 줄 낸다", async () => {
  for (const step of ["2. [auto] 변경 구현", "2. 기능 verify"]) {
    save([
      item({
        status: "wait",
        details: [
          { text: "1. 준비", done: true },
          { text: step, done: false },
        ],
      }),
    ])
    const changed = await ok(["set", "x", "doing"], "BOARD-SET x doing")
    assert.deepEqual(changed.err.trim().split("\n"), [`다음 단계는 ${step}입니다. 지금 worker 를 띄울지 확인하세요.`])
    const repeated = await ok(["set", "x", "doing"], "BOARD-SET x doing")
    assert.doesNotMatch(repeated.err, /지금 worker/)
  }
})

test("첫 미완료 단계가 승인이나 기다림이면 doing 에서 뒤의 worker 단계를 안내하지 않는다", async () => {
  for (const text of ["1. [ask] 설계 확인", "1. [wait: 회신] 결정 확인", "1. PR 머지 확인 (#42 merge)"]) {
    save([
      item({
        status: "wait",
        details: [
          { text, done: false },
          { text: "2. [auto] 구현", done: false },
        ],
      }),
    ])
    const changed = await ok(["set", "x", "doing"], "BOARD-SET x doing")
    assert.doesNotMatch(changed.err, /지금 worker/)
  }
})
test("set --title 은 없는 항목을 만들고, 만들지 못한 거절과 없는 항목의 add-step 은 만드는 명령을 알린다", async () => {
  save([item()])
  await refused(["add-step", "new", "1. 조사"], /항목이 없다[\s\S]*orch board set new wait --title "<제목>"/)
  await refused(["set", "new", "wait"], /항목이 없다[\s\S]*--title 을 주면 만든다/)
  await refused(["set", "new", "--title", "새 일"], /status 가 필요하다[\s\S]*orch board set new wait --title "새 일"/)
  await refused(["set", "new", "doing", "--title", "새 일"], /진행률이 필요하다[\s\S]*add-step new/)
  await refused(["set", "new", "wait", "--title", " "], /비지 않은 제목/, 2)
  await ok(["set", "new", "wait", "--title", "새 일"], "BOARD-SET new wait")
  await ok(["add-step", "new", "조사"], "BOARD-STEP-ADD new 1 status=doing")
  await ok(["set", "new", "doing"], "BOARD-SET new doing")
  // 있는 항목은 --title 로 제목만 바꾼다
  await ok(["set", "x", "--title", "바꾼 제목"], "BOARD-SET x doing")
  const items = JSON.parse(readFileSync(file, "utf8")).items
  assert.deepEqual(
    items.map((one: { id: string; title: string; status: string }) => [one.id, one.title, one.status]),
    [
      ["x", "바꾼 제목", "doing"],
      ["new", "새 일", "doing"],
    ],
  )
})

test("제목 없이 단계 없는 항목을 doing 으로 올리면 set 이 받지 않는 --next, --progress 대신 add-step 뒤 set 을 안내한다", async () => {
  save([item(), item({ id: "empty", status: "wait", details: [] })])
  await refused(["set", "empty", "doing"], /진행률이 필요하다[\s\S]*orch board add-step empty "<글>" 로 단계를 더한 뒤 orch board set empty doing/)
  assert.doesNotMatch((await orch(["set", "empty", "doing"])).err, /--next|--progress/)
  await ok(["add-step", "empty", "1. 구현"], "BOARD-STEP-ADD empty 1 status=doing")
  await ok(["set", "empty", "doing"], "BOARD-SET empty doing")
})

test("set 으로 우선순위를 정하거나 지우고 show 와 list 에서 읽는다", async () => {
  save([item()])
  await ok(["set", "x", "--priority", "2"], "BOARD-SET x doing")
  await ok(["show", "x"], "BOARD x doing 1/2 우선순위 2\n9) 리뷰")
  await ok(["list", "--status", "doing"], "BOARD x doing 1/2 작업 우선순위 2")
  const shown = await orch(["show", "x", "--json"])
  const listed = await orch(["list", "--json"])
  assert.equal(shown.code, 0, shown.err)
  assert.equal(listed.code, 0, listed.err)
  assert.equal(JSON.parse(shown.out).priority, 2)
  assert.equal(JSON.parse(listed.out)[0].priority, 2)
  await ok(["set", "x", "wait", "--priority=1"], "BOARD-SET x wait")
  await refused(["set", "x", "done", "--priority", "-1"], /--priority.*정수/)
  await refused(["list", "--priority", "1"], /사용법/, 2)
  await ok(["set", "x", "--priority", "none"], "BOARD-SET x wait")
  await ok(["list"], "BOARD x wait 1/2 작업")
  assert.ok(!("priority" in JSON.parse((await orch(["show", "x", "--json"])).out)))
})

test("list 는 파일에서 뒤에 있는 진행 중 항목을 대기보다 먼저, 우선순위순으로 보인다", async () => {
  save([item({ id: "w1", status: "wait" }), item({ id: "d2", status: "doing", priority: 5 }), item({ id: "d1", status: "doing", priority: 1 })])
  const ids = (out: string) => [...out.matchAll(/^BOARD (\S+) /gm)].map((row) => row[1])
  assert.deepEqual(ids((await orch(["list"])).out), ["d1", "d2", "w1"])
  assert.deepEqual(
    JSON.parse((await orch(["list", "--json"])).out).map((row: { id: string }) => row.id),
    ["d1", "d2", "w1"],
  )
})

test("기능 폴더와 저장소를 함께 적고 폴더를 바꾸거나 지울 수 있다", async () => {
  const folder = "docs/features/a"
  const other = "docs/features/b"
  mkdirSync(join(repo, folder), { recursive: true })
  mkdirSync(join(repo, other), { recursive: true })
  await ok(["set", "x", "wait", "--title", "기능", "--feature", folder], "BOARD-SET x wait")
  await ok(["get", "x", "feature"], folder)
  assert.equal(JSON.parse((await orch(["show", "x", "--json"])).out)["feature-repo"], repo)
  await ok(["set", "x", "--feature", join(repo, other)], "BOARD-SET x wait")
  await ok(["get", "x", "feature"], other)
  await ok(["set", "x", "--feature", ""], "BOARD-SET x wait")
  const result = await orch(["get", "x", "feature"])
  assert.equal(result.code, 4, result.err)
  assert.equal(result.out, "")
})

test("항목이 가리키는 저장소에 있는 폴더만 기록하고 틀린 경로는 보드를 그대로 둔다", async () => {
  const checkout = join(repo, "other")
  const folder = "docs/features/a"
  mkdirSync(join(checkout, folder), { recursive: true })
  mkdirSync(join(repo, "only-here"))
  writeFileSync(join(checkout, "file.md"), "")
  symlinkSync(join(repo, "only-here"), join(checkout, "outside"))
  save([item({ "feature-repo": checkout })])
  await ok(["set", "x", "--feature", folder], "BOARD-SET x doing")
  await ok(["get", "x", "feature"], folder)
  assert.equal(JSON.parse((await orch(["show", "x", "--json"])).out)["feature-repo"], checkout)
  for (const invalid of ["missing", "file.md", "../only-here", "outside"]) {
    await refused(["set", "x", "done", "--feature", invalid], /--feature 에는 기능 저장소 안에 있는 폴더/)
  }
  await refused(["show", "x", "--feature", folder], /사용법/, 2)
})

test("get 에 모르는 칸을 주면 받는 칸 목록을 알리고 사용법 오류로 끝낸다", async () => {
  save([item({})])
  for (const args of [
    ["get", "x", "foo"],
    ["get", "x", "foo", "1"],
  ])
    await refused(args, /모르는 칸이다: foo\. 받는 칸: .*branch.*step <번호>/, 2)
  // 칸 이름은 맞고 인자 수가 틀리면 칸 탓으로 알리지 않는다
  await refused(["get", "x", "step"], /^(?![\s\S]*모르는 칸)[\s\S]*사용법/, 2)
})

test("끝나지 않은 wait 단계가 있으면 set done 을 거절하고, 이유를 주면 done-reason 에 남긴다", async () => {
  save([
    item({
      details: [
        { text: "1. 구현", done: true },
        { text: "2. [wait: 기획 확인] 기획 확인", done: false },
      ],
    }),
  ])
  await refused(["set", "x", "done"], /끝나지 않은 wait 단계가 남아 done 으로 바꾸지 않는다: 2\. \[wait: 기획 확인\]/)
  await refused(["set", "x", "doing", "--reason", "이유"], /--reason 은 상태를 done 으로 바꿀 때만/, 2)
  await refused(["set", "x", "done", "--reason", ""], /비지 않은 이유/, 2)
  await ok(["set", "x", "done", "--reason", "기획 확인 없이 닫음"], "BOARD-SET x done")
  const saved = JSON.parse(readFileSync(file, "utf8")).items[0]
  assert.equal(saved.status, "done")
  assert.equal(saved["done-reason"], "기획 확인 없이 닫음")
  assert.equal(saved.details[1].done, false)
})

test("끝난 wait 단계와 wait 가 아닌 남은 단계는 set done 을 막지 않는다", async () => {
  save([
    item({
      details: [
        { text: "1. [wait: 기획 확인] 기획 확인", done: true },
        { text: "2. 리뷰", done: false },
      ],
    }),
  ])
  await ok(["set", "x", "done"], "BOARD-SET x done")
  assert.equal(JSON.parse(readFileSync(file, "utf8")).items[0].status, "done")
})

test("보드 저장소로 바로 쓰는 고침은 board.ts 가 거절하던 잘못된 입력을 사용법 오류 2 로 막고 보드를 고치지 않는다", async () => {
  save([item()])
  const bad = [
    // 확인 붙이기: 0 번 단계, 빈 명령, 비어 있는 기대값, PR 번호가 아닌 값
    ["check", "x", "0", "--command", "gh pr view 1", "--expect", "MERGED", "--pr", "1"],
    ["check", "x", "1", "--command", " ", "--expect", "MERGED", "--pr", "1"],
    ["check", "x", "1", "--command", "gh pr view 1", "--expect", "", "--pr", "1"],
    ["check", "x", "1", "--command", "gh pr view 1", "--expect", "MERGED", "--pr", "abc"],
    // PR 줄: --detach 와 --move 는 PR 번호 하나이고 다른 고침과 함께 쓰지 않는다. --drop 은 --row-id 와만 쓴다
    ["pr-row", "x", "1", "--detach", "abc"],
    ["pr-row", "x", "1", "--detach", "12", "--progress", "1/2"],
    ["pr-row", "x", "1", "--drop"],
  ]
  for (const args of bad) await refused(args, /사용법|check 에는|--detach, --move|--drop 은/, 2)
})

const stepTexts = () => (JSON.parse(readFileSync(file, "utf8")).items[0].details as { text: string }[]).map((line) => line.text)

test("이유 없는 날짜 대기는 step wait, step text, add-step 모두 거절하고 두 기준과 대신 할 일을 알리며 보드는 그대로다", async () => {
  save([item({ details: ["1. Docker 를 다시 띄운다", "2. [wait: 2099-01-01 09:00] 옛 확인"] })])
  const told = /날짜를 기다리는 단계에는 이유가 필요해[\s\S]*--only-then "<이유>"[\s\S]*--no-alert "<이유>"[\s\S]*지금 확인하고 끝내거나 확인 없이 끝낸다[\s\S]*설정이나 지침/
  for (const args of [
    ["step", "x", "1", "wait", "2099-01-02 09:00"],
    ["step", "x", "1", "wait", "2099-01-02"],
    ["step", "x", "1", "text", "1. [wait: 2099-01-02 09:00] Docker 를 다시 띄운다"],
    ["step", "x", "2", "text", "2. [wait: 2099-01-01 09:00] 고친 글"],
    ["add-step", "x", "[wait: 2099-01-02 09:00] 며칠 뒤 확인"],
    ["add-step", "x", "3. [wait: 운영 2099-01-02] 며칠 뒤 확인"],
  ])
    await refused(args, told)
})

test("날짜 대기에 이유를 주면 줄에 적히고 show 가 보이며, 다시 주면 새 이유로 바꾼다", async () => {
  save([item({ details: ["1. Docker 를 다시 띄운다"] })])
  await ok(["step", "x", "1", "wait", "2099-01-01 19:00", "--only-then", "퇴근 뒤에만 끌 수 있다"], "BOARD-STEP x 1 wait status=wait")
  await ok(["show", "x"], "BOARD x wait 0/1\n1. [wait: 2099-01-01 19:00] Docker 를 다시 띄운다 (그때만: 퇴근 뒤에만 끌 수 있다)")
  await ok(["step", "x", "1", "wait", "2099-01-02 19:00", "--no-alert", "지난 자료가 지워진다"], "BOARD-STEP x 1 wait")
  assert.deepEqual(stepTexts(), ["1. [wait: 2099-01-02 19:00] Docker 를 다시 띄운다 (알림 없음: 지난 자료가 지워진다)"])
  await ok(["add-step", "x", "[wait: 2099-01-03 09:00] 결제가 나갔는지 본다", "--no-alert", "결제", "--on", "12 merge"], "BOARD-STEP-ADD x 2")
  assert.equal(stepTexts()[1], "2. [wait: 2099-01-03 09:00] 결제가 나갔는지 본다 (알림 없음: 결제) (#12 merge)")
  await ok(["step", "x", "2", "text", "2. [wait: 2099-01-04 09:00] 결제를 본다 (#12 merge)", "--only-then", "청구일"], "BOARD-STEP x 2 text")
  assert.equal(stepTexts()[1], "2. [wait: 2099-01-04 09:00] 결제를 본다 (그때만: 청구일) (#12 merge)")
  // 글에 이유를 이미 적었으면 옵션이 없어도 받는다
  await ok(["add-step", "x", "[wait: 2099-01-05 09:00] 담당자에게 묻는다 (그때만: 휴가에서 돌아온다)"], "BOARD-STEP-ADD x 3")
  // 이유 괄호는 본문 80자에서 뺀다
  const long = "가".repeat(80)
  await ok(["add-step", "x", `4. [wait: 2099-01-06 09:00] ${long}`, "--only-then", "회차"], "BOARD-STEP-ADD x 4")
})

test("이유는 하나만, 40자 안으로, 날짜 대기에만 준다", async () => {
  save([item({ details: ["1. 확인"] })])
  const date = ["step", "x", "1", "wait", "2099-01-01 09:00"]
  await refused([...date, "--only-then", "가", "--no-alert", "나"], /하나만 준다/, 2)
  await refused([...date, "--only-then", " "], /비어 있다/, 2)
  await refused([...date, "--only-then", "가".repeat(41)], /40자 안/, 2)
  await refused([...date, "--only-then", "#12 배포 뒤"], /PR 번호/, 2)
  await refused([...date, "--only-then", "회차(19시)"], /괄호/, 2)
  await refused(["add-step", "x", `[wait: 2099-01-01 09:00] 확인 (그때만: ${"가".repeat(41)})`], /40자 안/)
  for (const args of [
    ["step", "x", "1", "wait", "PR #12 머지", "--only-then", "회차"],
    ["step", "x", "1", "wait", "--only-then", "회차"],
    ["step", "x", "1", "done", "--only-then", "회차"],
    ["step", "x", "1", "text", "1. 글", "--no-alert", "결제"],
    ["add-step", "x", "글", "--no-alert", "결제"],
    ["set", "x", "wait", "--only-then", "회차"],
    ["show", "x", "--only-then", "회차"],
  ])
    await refused(args, /사용법/, 2)
})

test("PR 머지, 사건, 사람을 기다리는 단계에는 이유를 묻지 않는다", async () => {
  save([item({ details: ["1. 확인"] })])
  for (const condition of ["PR #12 머지", "사건 release-done", "사건 deploy-2099-01-01", "운영 팀 회신", "사용자 확인"]) {
    const result = await orch(["step", "x", "1", "wait", condition])
    assert.equal(result.code, 0, condition + result.err)
    assert.equal(stepTexts()[0], `1. [wait: ${condition}] 확인`)
  }
  await ok(["step", "x", "1", "text", "1. [wait] 고친 글"], "BOARD-STEP x 1 text")
  const added = await orch(["add-step", "x", "[wait: PR #13 머지] 정리한다"])
  assert.equal(added.code, 0, added.err)
})

test("줄 규칙보다 먼저 적힌 긴 옛 줄에도 날짜 대기의 이유를 붙이고, 본문을 고치면 줄 규칙을 다시 본다", async () => {
  const long = "가".repeat(81)
  save([item({ details: [`1. ${long}`, "2. 확인(운영) 뒤 재시작"] })])
  await ok(["step", "x", "1", "wait", "2099-01-01 09:00", "--no-alert", "결제"], "BOARD-STEP x 1 wait")
  await ok(["step", "x", "2", "wait", "2099-01-01 09:00", "--only-then", "회차"], "BOARD-STEP x 2 wait status=wait")
  assert.deepEqual(stepTexts(), [`1. [wait: 2099-01-01 09:00] ${long} (알림 없음: 결제)`, "2. [wait: 2099-01-01 09:00] 확인(운영) 뒤 재시작 (그때만: 회차)"])
  await refused(["step", "x", "1", "text", `1. [wait: 2099-01-01 09:00] ${long}나`, "--no-alert", "결제"], /80자 안/)
})
