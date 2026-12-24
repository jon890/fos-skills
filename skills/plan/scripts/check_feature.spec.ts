// check_feature 가 틀린 문서를 통과시키거나 맞는 문서를 막던 입력을 본다.

import assert from "node:assert/strict"
import { join } from "node:path"
import { test } from "node:test"
import { DESIGN, FEATURE, memoryCommand, Repo, type Result, run, tempDir, VALID_REQ, write } from "../tests/helpers.ts"

// 스펙과 설계를 저장소 밖 임시 폴더에 두고 검사한다
function check(spec: string, design?: string): Result {
  const root = tempDir("check-feature-")
  write(join(root, "spec.md"), spec)
  if (design !== undefined) write(join(root, "design.md"), design)
  return run(FEATURE, { cwd: root, args: ["spec.md", ...(design === undefined ? [] : ["--design", "design.md"])] })
}

function edited(text: string, from: string | RegExp, to: string): string {
  const next = text.replace(from, () => to)
  assert.notEqual(next, text, String(from))
  return next
}

function refused(done: Result, message: RegExp): void {
  assert.equal(done.code, 1, done.stdout)
  assert.match(done.stdout, message)
}

test("바꾸지 않은 예는 통과한다", () => {
  assert.equal(check(VALID_REQ, DESIGN).code, 0)
})

test("주석뿐인 필수 절은 빈 절이다", () => {
  refused(check(edited(VALID_REQ, "작업 취소\n", "<!-- 나중에 쓴다 -->\n")), /비었다: 목표/)
  refused(check(VALID_REQ, edited(DESIGN, "작업 모듈이 상태를 소유한다.", "<!-- 나중에\n쓴다 -->")), /비었다: 책임과 경계/)
})

test("주석 안의 확인 줄과 요구사항 표는 세지 않는다", () => {
  refused(check(edited(VALID_REQ, "확인: 2026-11-02\n", "<!--\n확인: 2026-11-02\n-->\n")), /사용자 확인 줄/)
  const table = /\| ID \| 요구사항[\s\S]*?부작용 없음 \|\n/.exec(VALID_REQ)![0]
  refused(check(edited(VALID_REQ, table, `<!--\n${table}-->\n`)), /REQ1 같은 ID 와 인수 조건이 필요하다/)
})

test("양식의 안내 주석을 남기고 없음과 이유를 적은 결정 절은 통과한다", () => {
  const head = VALID_REQ.slice(0, VALID_REQ.indexOf("## 결정"))
  for (const body of ["<!-- 안내 -->\n없음: 새 결정이 없다\n", "없음: 새 결정이 없다\n\n<!-- 안내 -->\n"]) {
    const done = check(`${head}## 결정\n${body}`)
    assert.equal(done.code, 0, done.stdout)
  }
})

test("인라인 코드의 주석 여는 기호는 뒤의 절을 가리지 않는다", () => {
  const spec = `${edited(VALID_REQ, "작업 취소\n", "본문의 `<!--` 표시를 지운다.\n")}\n## 설계로 넘길 것\n- 동시에 오면 먼저 저장된 쪽\n\n<!-- 메모 -->\n`
  refused(check(spec, DESIGN), /설계로 넘길 것/)
})

test("앞 파이프를 빠뜨린 표 행을 건너뛰지 않고 알린다", () => {
  refused(check(edited(VALID_REQ, "| REQ2 |", "REQ2 |"), edited(DESIGN, /\| REQ2 .*\n/, "")), /REQ2: 표 행이 `\|` 로 시작하지 않는다/)
  refused(check(edited(VALID_REQ, "| DECISION2 | 반복 응답 | 200 |", "DECISION2 | 반복 응답 | 미정 |")), /DECISION2: 표 행이 `\|` 로 시작하지 않는다/)
  refused(check(VALID_REQ, edited(DESIGN, "## 책임과 경계", "REQ7 | 없는 요구 |\n## 책임과 경계")), /REQ7: 표 행이 `\|` 로 시작하지 않는다/)
})

test("표와 떨어진 문단은 ID 와 파이프가 있어도 표 행이 아니다", () => {
  const spec = edited(VALID_REQ, "## 설계", "\nREQ1 의 상태 값은 open|closed 중 하나다.\n\n## 설계")
  const done = check(`${spec}\nD-1 은 하루 전이고 답은 예|아니오 로 받는다.\n`)
  assert.equal(done.code, 0, done.stdout)
})

test("설계 분량은 주석을 빼고 센다", () => {
  const design = `${DESIGN}\n<!-- ${"가".repeat(5000)} -->\n`
  const done = check(VALID_REQ, design)
  assert.equal(done.code, 0, done.stdout)
  assert.doesNotMatch(done.stderr, /본문이 .*자로 기준/)
})

test("PR 나눔 표는 표를 나중에 읽는 쪽과 같이 주석 안의 요구사항까지 맞춰 본다", () => {
  const spec = edited(VALID_REQ, "## 설계", "\n<!--\n| REQ3 | 알림 | 보낸다 |\n-->\n## 설계")
  const table = "## PR 나눔\n\n| 번호 | 이름 | 맡는 요구사항 | 앞 PR |\n| --- | --- | --- | --- |\n| 1 | 취소 | REQ1, REQ2 | - |\n"
  assert.equal(check(VALID_REQ, DESIGN + table).code, 0)
  refused(check(spec, DESIGN + table), /REQ3/)
  assert.equal(check(spec, DESIGN).code, 0)
})

test("결정한 사용자 날짜는 달력에 있어야 한다", () => {
  refused(check(edited(VALID_REQ, "사용자 2026-11-02", "사용자 2026-13-45")), /DECISION1: 누가 칸/)
  assert.equal(check(edited(VALID_REQ, "사용자 2026-11-02", "사용자 2026-11-02 (구두)")).code, 0)
})

test("설계의 요구사항 연결 표도 틀린 ID 꼴을 막는다", () => {
  refused(check(VALID_REQ, edited(DESIGN, "## 책임과 경계", "| REQ1A | 덤 |\n## 책임과 경계")), /ID 꼴이 틀렸다: REQ1A/)
})

test("도메인 규칙 변경 없음은 이유가 있고 바꾸는 규칙이 없을 때만 받는다", () => {
  const none = "\n## 도메인 규칙 변경\n도메인 규칙 변경 없음:"
  const row = "| 규칙 | 바꿀 내용 | 결정 상태 | 제안자 | 확정 근거 | 외부 검토 |\n| --- | --- | --- | --- | --- | --- |\n| RULE3 | 바꾼다 | 확인 대기 | 기획 | 회의 | 해당 없음 |\n"
  refused(check(`${VALID_REQ}${none}\n`), /변경 없음: 이유/)
  refused(check(`${VALID_REQ}${none} 참조만 한다\n\n${row}`), /RULE3: 도메인 규칙이 확정되지 않았다/)
  assert.equal(check(`${VALID_REQ}${none} 참조만 한다\n`).code, 0)
})

test("기준 커밋에 있어도 추적하지 않는 스펙의 위반은 경고로 낮추지 않는다", () => {
  const repo = new Repo("check-feature-", true)
  repo.file("spec.md", VALID_REQ)
  repo.git("add", ".")
  repo.git("commit", "--quiet", "-m", "spec")
  repo.git("rm", "--quiet", "spec.md")
  repo.git("commit", "--quiet", "-m", "remove")
  repo.file("spec.md", edited(VALID_REQ, "| 200 | 작성자 |", "| 200 | 아무나 |"))
  refused(repo.run(FEATURE, ["spec.md", "--base", "HEAD^"]), /DECISION2: 누가 칸/)
})

test("줄 끝에 주석이 붙은 예전 행의 위반은 계속 경고이고, 주석에서 꺼낸 행은 새 행이다", () => {
  const legacy = "| DECISION3 | 재시도 | 하지 않는다 | 코디네이터 2026-12-01 | 예전 형식 | <!-- 메모 -->\n"
  const hidden = "<!--\n| DECISION4 | 알림 | 보낸다 | 아무나 | 숨긴 행 |\n-->\n"
  const repo = new Repo("check-feature-", true)
  repo.file("spec.md", VALID_REQ + legacy + hidden)
  repo.git("add", ".")
  repo.git("commit", "--quiet", "-m", "spec")
  const kept = repo.run(FEATURE, ["spec.md", "--base", "HEAD"])
  assert.equal(kept.code, 0, kept.stdout)
  assert.match(kept.stderr, /이미 있던 줄\): DECISION3/)
  repo.file("spec.md", VALID_REQ + legacy + hidden.replace("<!--\n", "").replace("-->\n", ""))
  refused(repo.run(FEATURE, ["spec.md", "--base", "HEAD"]), /DECISION4: 누가 칸/)
})

test("git 이 이력에 서명 확인 결과를 섞어 내도 확인 뒤 바뀐 요구사항을 막는다", () => {
  const repo = new Repo("check-feature-", true)
  repo.git("commit", "-qm", "init", "--allow-empty")
  repo.git("checkout", "-q", "-b", "work")
  repo.file("docs/spec.md", VALID_REQ)
  repo.git("add", "-A")
  repo.git("commit", "-qm", "spec")
  repo.file("docs/spec.md", edited(VALID_REQ, "타 사용자는 거부", "타 사용자는 404"))
  // log.showSignature 를 켠 사용자의 git. 서명한 커밋마다 해시 앞에 확인 결과 줄을 낸다
  const git: typeof memoryCommand = (args, call) => {
    const done = memoryCommand(args, call)
    if (!args.includes("log") || args.includes("log.showSignature=false")) return done
    return { ...done, stdout: String(done.stdout).replace(/^(?=[0-9a-f]{40}$)/gm, "No signature\n") }
  }
  const check = (command: typeof memoryCommand) => repo.run(FEATURE, ["docs/spec.md", "--base", "main"], { commands: { git: command } })
  refused(check(memoryCommand), /REQ1: 사용자 확인 뒤 요구사항 행이 바뀌었다/)
  refused(check(git), /REQ1: 사용자 확인 뒤 요구사항 행이 바뀌었다/)
})
