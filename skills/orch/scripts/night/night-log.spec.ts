// 밤사이 기록(lib/records/night-log.ts, night/night-log.ts)의 06시 경계, 기록 꼴, add, check, morning 을 본다(스펙 REQ6~REQ10).
// 임시 저장소(`.git` 폴더 하나)의 .orch 와 가짜 홈을 쓴다. morning 은 함수로 불러 보고서나 결정 항목 저장 직후 끊김을 넣는다.
// 프로세스를 띄우지 않는다. 명령은 night-log.ts 의 main 을 in-process.ts 의 inProcess 로 부르고, 저장소 위치를 묻는 git 은 repo-git.ts 의 가짜가 답한다.
// 머신 시간대가 UTC 인 경우는 이 프로세스의 TZ 를 잠시 바꿔 본다. morning 의 요약 HTML 구조 검사는 withReportCheck 로 검사 함수를 직접 부른다. 진입점(bin/orch.ts)이 `orch night <동작>` 을 이 스크립트로 푸는지 함수로 본다.

import assert from "node:assert/strict"
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, mock, test } from "node:test"
import { Script } from "node:vm"
import { main as orch } from "../../bin/orch.ts"
import { throughEntry } from "../../tests/helpers/entry-start.ts"
import { inProcess } from "../../tests/helpers/in-process.ts"
import { repoGit, repoRunner, repoTop } from "../../tests/helpers/repo-git.ts"
import { withGitTop } from "../../../../modules/work-board/path.ts"
import { applyAdd, emptyFile, type ApprovalFile } from "../core/approvals.ts"
import { decisionEntries } from "../core/decisions.ts"
import { askKey, dueRecords, legacyAskCardId, nightDate, parseRecord, progressFile, readProgress, recordPath, renderRecord, summaryId } from "../lib/records/night-log.ts"
import { addEntry, main, morning } from "./night-log.ts"
import { withReportCheck, type ReportCheck } from "./night-report.ts"
import { check as checkReport } from "../../../report/scripts/check-report.ts"
import { withRun } from "../lib/proc.ts"
import type { Runner } from "../lib/proc.ts"
import { addCandidate } from "../lib/records/knowledge.ts"
import { registerRun } from "../lib/coordinator/loop.ts"
import { stateFile } from "../lib/state-layout.ts"
import { mergePrSteps } from "../lib/board/board-ops.ts"

let sandbox: string
let repo: string
let home: string
let trash: string
const savedOrchDir = process.env.ORCH_DIR

beforeEach(() => {
  sandbox = realpathSync(mkdtempSync(join(tmpdir(), "night-log-")))
  repo = join(sandbox, "repo")
  home = join(sandbox, "home")
  trash = join(sandbox, "trash")
  mkdirSync(join(repo, ".git"), { recursive: true })
  mkdirSync(home)
  delete process.env.ORCH_DIR
})
afterEach(() => {
  if (savedOrchDir === undefined) delete process.env.ORCH_DIR
  else process.env.ORCH_DIR = savedOrchDir
  rmSync(sandbox, { recursive: true, force: true })
})

async function run(args: string[], extra: Record<string, string | undefined> = {}, runner: typeof repoRunner = repoRunner) {
  const env = { HOME: home, ORCH_MACHINE_CONFIG: join(home, "machine.json"), ORCH_DIR: undefined, ...extra }
  // 보드 기본 위치도 같은 저장소로 답해 사용자의 홈 보드를 건드리지 않게 한다
  const done = await inProcess(
    () =>
      withGitTop(
        (cwd) => repoTop(cwd) ?? "",
        () => main([...args, "--repo", repo]),
      ),
    { cwd: sandbox, env, runner },
  )
  return { code: done.code, stdout: done.stdout, stderr: done.stderr }
}

// 저장소 위치를 묻는 git 은 가짜가 답하고 다른 명령은 거절한다. 함수로 직접 부르는 기록 도우미를 감싼다
const refuse: Runner = (argv) => ({ code: 127, stdout: "", stderr: `테스트는 프로세스를 띄우지 않는다: ${argv.join(" ")}\n`, timedOut: false })
const inRepo = <T>(action: () => T): T => withRun(repoGit(refuse), action)

function writeRecord(date: string, body: { decided?: string[]; handled?: string[]; ask?: string[] }) {
  const file = inRepo(() => recordPath(repo, date))
  mkdirSync(join(file, ".."), { recursive: true })
  const items = (lines: string[] = []) =>
    lines.map((line) => {
      const [time, ...rest] = line.split(" ")
      return { time, text: rest.join(" ") }
    })
  writeFileSync(file, renderRecord({ date, decided: items(body.decided), handled: items(body.handled), ask: items(body.ask) }))
  return file
}

function approvals(): ApprovalFile {
  const file = join(repo, ".orch", "state", "approvals.json")
  return existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : { seq: 0, entries: [] }
}

const boardFile = () => join(repo, ".orch", "board.json")
const boardItems = () => (existsSync(boardFile()) ? JSON.parse(readFileSync(boardFile(), "utf8")).items : [])
const reports = (lines: string[]) => lines.filter((line) => line.startsWith("NIGHT-REPORT ")).map((line) => line.slice("NIGHT-REPORT ".length))

// 요약 HTML 의 구조 검사는 report 스킬의 검사 함수를 이 프로세스에서 부른다(실제로는 check-report.ts 를 자식 프로세스로 돌린다)
const realReportCheck: ReportCheck = (_checker, draft) => {
  const problems = checkReport(draft, readFileSync(draft, "utf8"))
  return { status: problems.length ? 1 : 0, stdout: problems.map(([line, kind, msg]) => `${draft}:${line}: ${kind}: ${msg}\n`).join("") }
}

function runMorning(now: Date, afterWrite?: (kind: "report" | "decision") => void, reportCheck: ReportCheck = realReportCheck): string[] {
  const lines: string[] = []
  withReportCheck(reportCheck, () =>
    withGitTop(
      (cwd) => repoTop(cwd) ?? "",
      () => withRun(repoGit(refuse), () => morning(repo, { now, trash, out: (line) => lines.push(line), afterWrite })),
    ),
  )
  return lines
}

// 숫자 카드의 값과 설명
const tiles = (body: string) => [...body.matchAll(/<div class="tile[^"]*"><b>(.*?)<\/b><span>(.*?)<\/span>/g)].map((m) => `${m[1]} ${m[2]}`)
const starting = (lines: string[], head: string) => lines.filter((line) => line.startsWith(head))
const previewDir = () => join(repo, ".orch", "previews", "night-log-2026-12-12")

const cut = (at: "report" | "decision") => (kind: "report" | "decision") => {
  if (kind === at) throw new Error("끊김")
}

// 기준 시각: 2026-12-12 09:00 한국 시간. 이때 처리할 기록은 2026-12-11 까지다
const MORNING = new Date("2026-12-12T00:00:00Z")

describe("날짜 경계", () => {
  test("한국 시간 05:59 는 전날 기록, 06:00 은 그날 기록이다", async () => {
    assert.equal(nightDate(new Date("2026-12-11T20:59:00Z")), "2026-12-11")
    assert.equal(nightDate(new Date("2026-12-11T21:00:00Z")), "2026-12-12")
  })

  test("머신 시간대가 UTC 여도 한국 시간 06시로 나눈다", async () => {
    // node 는 process.env.TZ 를 바꾸면 그 뒤의 날짜 계산부터 새 시간대를 쓴다
    const saved = process.env.TZ
    process.env.TZ = "UTC"
    try {
      assert.equal(new Date("2026-12-11T20:59:00Z").getHours(), 20)
      assert.equal(`${nightDate(new Date("2026-12-11T20:59:00Z"))} ${nightDate(new Date("2026-12-11T21:00:00Z"))}`, "2026-12-11 2026-12-12")
    } finally {
      if (saved === undefined) delete process.env.TZ
      else process.env.TZ = saved
    }
  })

  test("오늘 날짜의 기록은 처리하지 않고 다음 날 06시 뒤에 처리한다", async () => {
    process.env.ORCH_DIR = join(repo, ".orch")
    writeRecord("2026-12-12", { decided: ["01:00 오늘 것"] })
    writeRecord("2026-12-11", { decided: ["23:00 어제 것"] })
    assert.deepEqual(
      inRepo(() => dueRecords(repo, MORNING)).ok.map((r) => r.date),
      ["2026-12-11"],
    )
    assert.deepEqual(
      inRepo(() => dueRecords(repo, new Date("2026-12-12T21:00:00Z"))).ok.map((r) => r.date),
      ["2026-12-11", "2026-12-12"],
    )
  })
})

describe("기록 꼴과 add", () => {
  test("add 는 세 절 꼴의 오늘 기록 파일에 한국 시각을 붙인 한 줄 항목을 덧붙인다", async () => {
    assert.equal((await run(["add", "--section", "decided", "--text", "리뷰 반영 PR 을 대신 머지했다"])).code, 0)
    const r = await run(["add", "--section", "ask", "--text", "배포 시각을 언제로 할까", "--recommend", "내일 오전"])
    assert.equal(r.code, 0, r.stderr)
    const date = nightDate(new Date())
    assert.match(r.stdout, new RegExp(`^NIGHT-ADDED ${date} ask .+/\\.orch/night-log/${date}\\.md\\n$`))
    const parsed = parseRecord(readFileSync(join(repo, ".orch", "night-log", `${date}.md`), "utf8"), date)
    assert.ok(parsed.ok)
    assert.deepEqual(
      parsed.record.decided.map((i) => i.text),
      ["리뷰 반영 PR 을 대신 머지했다"],
    )
    assert.deepEqual(
      parsed.record.ask.map((i) => i.text),
      ["배포 시각을 언제로 할까 [권장: 내일 오전]"],
    )
    assert.match(parsed.record.ask[0].time, /^\d\d:\d\d$/)
    assert.equal((await run(["check"])).stdout, `NIGHT-OK ${date}\n`)
  })

  test("꼴이 깨진 기록에는 쓰지 않고 이유를 내며 1 로 끝나고, check 도 1 로 알린다", async () => {
    const date = nightDate(new Date())
    const file = join(repo, ".orch", "night-log", `${date}.md`)
    mkdirSync(join(file, ".."), { recursive: true })
    writeFileSync(file, `# 밤사이 기록 ${date}\n\n## 대신 정한 결정\n\n아무 글\n`)
    const r = await run(["add", "--section", "handled", "--text", "막힘을 풀었다"])
    assert.equal(r.code, 1)
    assert.match(r.stdout, /^NIGHT-BROKEN .+ 5번 줄: "- HH:MM <글>" 한 줄 항목이 아니다\. 다음: .+\n$/)
    assert.equal(readFileSync(file, "utf8"), `# 밤사이 기록 ${date}\n\n## 대신 정한 결정\n\n아무 글\n`)
    assert.equal((await run(["check"])).code, 1)
  })

  test("절 순서가 틀리거나 절이 빠지면 깨진 기록이다", async () => {
    assert.match((parseRecord("# 밤사이 기록 2026-12-11\n## 처리한 알림과 막힘\n", "2026-12-11") as { reason: string }).reason, /대신 정한 결정/)
    assert.match((parseRecord("# 밤사이 기록 2026-12-11\n## 대신 정한 결정\n## 처리한 알림과 막힘\n", "2026-12-11") as { reason: string }).reason, /아침에 물을 것" 절이 없다/)
    assert.match((parseRecord("# 밤사이 기록 2026-12-10\n", "2026-12-11") as { reason: string }).reason, /첫 줄/)
  })

  test("줄바꿈이 든 글과 모르는 절은 사용법 오류 2 로 거절한다", async () => {
    for (const mark of ["\n", "\r"]) assert.equal((await run(["add", "--section", "ask", "--text", `첫 줄${mark}둘째 줄`])).code, 2, JSON.stringify(mark))
    assert.equal((await run(["add", "--section", "later", "--text", "글"])).code, 2)
    assert.equal(existsSync(join(repo, ".orch", "night-log")), false)
  })

  test("유니코드 줄 구분 문자가 든 글도 거절해 그날 기록이 깨지지 않는다", async () => {
    for (const mark of ["\u2028", "\u2029"]) {
      const r = await run(["add", "--section", "ask", "--text", `배포 시각을${mark}언제로 할까`])
      assert.equal(r.code, 2, r.stdout)
    }
    assert.equal((await run(["add", "--section", "handled", "--text", "막힘을 풀었다"])).code, 0)
    assert.equal((await run(["check"])).code, 0)
  })

  test("빈 글은 거절하고 글 앞뒤의 빈칸과 줄바꿈은 떼어 그날 기록이 깨지지 않는다", async () => {
    for (const text of ["", "  "]) assert.equal((await run(["add", "--section", "ask", "--text", text])).code, 2, JSON.stringify(text))
    assert.equal((await run(["add", "--section", "ask"])).code, 2)
    assert.equal((await run(["add", "--section", "ask", "--text", "  배포 시각을 언제로 할까\n"])).code, 0)
    const checked = await run(["check"])
    assert.equal(checked.code, 0, checked.stdout)
  })

  test("따옴표를 빠뜨려 잘린 글이나 없는 옵션을 준 add 는 일부만 적지 않고 2 로 거절한다", async () => {
    const cutText = await run(["add", "--section", "ask", "--text", "배포", "시각을", "언제로", "할까"])
    assert.equal(cutText.code, 2, cutText.stdout)
    const unknown = await run(["add", "--section", "ask", "--text", "배포 시각을 언제로 할까", "--time=23:10"])
    assert.equal(unknown.code, 2, unknown.stdout)
    assert.equal(existsSync(join(repo, ".orch", "night-log")), false)
  })

  test("check 는 깨진 기록을 만나도 멈추지 않고 모든 기록의 결과와 깨진 이유를 낸다", async () => {
    const first = writeRecord("2026-12-09", {})
    const second = writeRecord("2026-12-10", {})
    writeRecord("2026-12-11", { ask: ["02:00 질문"] })
    for (const file of [first, second]) writeFileSync(file, "아무 글\n")
    const r = await run(["check"])
    assert.equal(r.code, 1)
    const lines = r.stdout.trimEnd().split("\n")
    assert.equal(lines.length, 3, r.stdout)
    assert.ok(lines[0].startsWith(`NIGHT-BROKEN ${first} 1번 줄: 첫 줄이 `), lines[0])
    assert.ok(lines[1].startsWith(`NIGHT-BROKEN ${second} 1번 줄: 첫 줄이 `), lines[1])
    assert.equal(lines[2], "NIGHT-OK 2026-12-11")
  })

  test("check 나 morning 에 적을 글을 함께 주면 글을 버리고 돌지 않고 2 로 거절한다", async () => {
    const record = writeRecord("2026-12-11", { decided: ["23:00 결정"] })
    for (const verb of ["check", "morning"])
      for (const extra of [
        ["--section", "ask"],
        ["--text", "배포할까"],
      ])
        assert.equal((await run([verb, "--run", "R", ...extra])).code, 2, `${verb} ${extra[0]}`)
    assert.equal(existsSync(record), true)
  })

  test("사람 없는 원격 인스턴스에서는 add 가 세 절 모두 거절하고 morning 과 check 는 아무것도 하지 않는다", async () => {
    writeFileSync(join(home, "machine.json"), JSON.stringify({ machine: { unattended: true } }))
    for (const section of ["decided", "handled", "ask"]) {
      const r = await run(["add", "--section", section, "--text", "글"])
      assert.equal(r.code, 1)
      assert.match(r.stdout, /^NIGHT-UNATTENDED /)
    }
    assert.equal(existsSync(join(repo, ".orch", "night-log")), false)
    const m = await run(["morning", "--run", "R"])
    assert.equal(m.code, 0, m.stderr)
    assert.match(m.stdout, /^NIGHT-UNATTENDED /)
    writeFileSync(writeRecord("2026-12-11", {}), "아무 글\n")
    const c = await run(["check"])
    assert.equal(c.code, 0, c.stdout)
    assert.match(c.stdout, /^NIGHT-UNATTENDED [^\n]+\n$/)
  })

  test("addEntry 는 06시 전 시각의 항목을 전날 기록에 남긴다", async () => {
    process.env.ORCH_DIR = join(repo, ".orch")
    const got = inRepo(() => addEntry(repo, "handled", "CI 실패를 다시 돌렸다", new Date("2026-12-11T20:30:00Z")))
    assert.equal(got.code, 0)
    const parsed = parseRecord(
      readFileSync(
        inRepo(() => recordPath(repo, "2026-12-11")),
        "utf8",
      ),
      "2026-12-11",
    )
    assert.ok(parsed.ok)
    assert.deepEqual(parsed.record.handled, [{ time: "05:30", text: "CI 실패를 다시 돌렸다" }])
  })
})

describe("06시를 넘겨 기다린 add", () => {
  test("05:59 에 부른 add 가 아침 처리의 잠금을 기다리다 06시를 넘기면 이미 처리한 전날이 아니라 그날 기록에 남긴다", () => {
    process.env.ORCH_DIR = join(repo, ".orch")
    mock.timers.enable({ apis: ["Date"], now: new Date("2026-12-11T20:59:50Z") })
    const lock = inRepo(() => progressFile(repo).beside(".lock"))
    inRepo(() =>
      lock.write((path) => {
        mkdirSync(join(path, ".."), { recursive: true })
        writeFileSync(path, "아침 처리")
      }),
    )
    // 잠금을 기다리는 사이 시계가 한국 시간 06:00:05 로 가고 아침 처리가 끝나 잠금이 풀린다
    const wait = mock.method(Atomics, "wait", () => {
      mock.timers.setTime(new Date("2026-12-11T21:00:05Z").getTime())
      lock.write((path) => rmSync(path, { force: true }))
      return "timed-out"
    })
    try {
      const got = inRepo(() => addEntry(repo, "ask", "배포 시각을 언제로 할까"))
      assert.equal(wait.mock.callCount(), 1)
      assert.match(got.line, /^NIGHT-ADDED 2026-12-12 ask /)
    } finally {
      wait.mock.restore()
      mock.timers.reset()
    }
    const parsed = parseRecord(
      readFileSync(
        inRepo(() => recordPath(repo, "2026-12-12")),
        "utf8",
      ),
      "2026-12-12",
    )
    assert.ok(parsed.ok)
    assert.deepEqual(parsed.record.ask, [{ time: "06:00", text: "배포 시각을 언제로 할까" }])
  })
})

describe("아침 처리", () => {
  beforeEach(() => {
    process.env.ORCH_DIR = join(repo, ".orch")
  })

  test("날짜별 HTML 요약을 출력하고 질문을 결정 필요 단계로 모으며 승인 파일을 만들지 않는다", async () => {
    const files = [
      writeRecord("2026-12-11", { decided: ["23:40 셋째 날 결정"], ask: ["02:30 셋째 날 질문"] }),
      writeRecord("2026-12-09", { handled: ["01:12 PR 머지 완료", "01:13 승인 대기 막힘", "01:14 <script>alert(1)</script> & 기록"], ask: ["03:00 첫날 질문 하나", "04:00 첫날 질문 둘"] }),
      writeRecord("2026-12-10", { decided: ["22:00 둘째 날 결정"] }),
    ]
    const lines = runMorning(MORNING)
    const [report] = reports(lines)
    const body = readFileSync(report, "utf8")
    const order = ["2026-12-09", "2026-12-10", "2026-12-11"].map((date) => body.indexOf(`<summary>${date}</summary>`))
    assert.ok(
      order.every((i, n) => i >= 0 && (n === 0 || i > order[n - 1])),
      body,
    )
    assert.match(report, /\.orch\/previews\/night-log-2026-12-12\/summary-[0-9a-f]{12}\.html$/)
    assert.deepEqual(tiles(body), ["확인하지 못함 머지한 PR", "3건 아침에 물을 것", "2건 대신 정한 것"])
    assert.ok(body.indexOf('class="tiles"') < order[0])
    assert.ok(!body.includes("<details open"), "전체 기록은 접어 둔다")
    assert.ok(body.includes("&lt;script&gt;alert(1)&lt;/script&gt; &amp; 기록"))
    assert.ok(!body.includes("<script>alert(1)</script>"))
    const script = body.match(/^<script>([\s\S]*?)<\/script>$/m)?.[1]
    assert.ok(script)
    assert.doesNotThrow(() => new Script(script))
    assert.ok(!body.includes("상품 조회 캐시"))
    assert.equal(existsSync(join(repo, ".orch", "state", "approvals.json")), false)
    const items = boardItems()
    assert.ok(items.every((item) => item.status === "decide"))
    const questions = ["첫날 질문 하나", "첫날 질문 둘", "셋째 날 질문"]
    assert.deepEqual(
      decisionEntries([], items, []).map(({ item }) => item?.text),
      questions.map((text) => `1. ${text}`),
    )
    assert.deepEqual(
      lines.filter((line) => line.startsWith("NIGHT-ASK ")),
      questions.map((text, index) => `NIGHT-ASK ${items[index].id} ${text}`),
    )
    assert.equal(reports(lines).length, 1)
    assert.deepEqual(
      lines.filter((l) => l.startsWith("NIGHT-DONE ")).map((l) => l.split(" ")[1]),
      ["2026-12-09", "2026-12-10", "2026-12-11"],
    )
    for (const file of files) assert.equal(existsSync(file), false)
    assert.deepEqual(readdirSync(trash).sort(), ["2026-12-09.md", "2026-12-10.md", "2026-12-11.md"])
    assert.deepEqual(inRepo(() => readProgress(repo)).records, {})
    assert.deepEqual(runMorning(MORNING), ["NIGHT-NONE"])
  })

  test("HTML 요약을 쓰지 못하면 이유가 적힌 마크다운 경로를 내고 질문 처리도 마친다", () => {
    const date = "2026-12-11"
    writeRecord(date, { handled: ["01:00 머지 완료"], ask: ["02:00 아침 질문"] })
    const html = join(repo, ".orch", "previews", "night-log-2026-12-12", `${summaryId([date])}.html`)
    mkdirSync(html, { recursive: true })

    const lines = runMorning(MORNING)
    const [report] = reports(lines)
    assert.match(report, /\.md$/)
    assert.match(readFileSync(report, "utf8"), /HTML 보고서를 만들지 못했다/)
    assert.equal(approvals().entries.length, 0)
    assert.ok(lines.some((line) => line.startsWith("NIGHT-ASK ")))
    assert.ok(lines.some((line) => line.startsWith(`NIGHT-DONE ${date} `)))
  })

  test("보드에 같은 질문이 있으면 번호와 공백이 달라도 그 항목을 가리킨다", () => {
    writeRecord("2026-12-10", { ask: ["02:00 배포 시각을 정할까요?"] })
    writeRecord("2026-12-11", { ask: ["03:00 배포 시각을 정할까요?"] })
    const existing = {
      items: [{ id: "existing", status: "decide", title: "배포 일정", details: [{ text: "3. [ask] 배포  시각을 정할까요?", done: false }] }],
    }
    writeFileSync(boardFile(), JSON.stringify(existing))
    const lines = runMorning(MORNING)
    assert.deepEqual(
      lines.filter((line) => line.startsWith("NIGHT-ASK")),
      ["NIGHT-ASKED existing", "NIGHT-ASKED existing"],
    )
    assert.deepEqual(boardItems(), existing.items)
  })

  test("결정 항목 저장 직후 끊겨도 그 항목을 재사용하고 같은 질문과 요약을 다시 올리지 않는다", () => {
    writeRecord("2026-12-10", { decided: ["23:00 결정"], ask: ["02:00 질문 하나"] })
    writeRecord("2026-12-11", { ask: ["03:00 질문 하나", "03:30 질문 둘"] })
    assert.throws(
      () =>
        runMorning(MORNING, (kind) => {
          if (kind === "decision") throw new Error("끊김")
        }),
      /끊김/,
    )
    const [saved] = boardItems()
    const lines = runMorning(MORNING)
    assert.equal(reports(lines).length, 0)
    assert.deepEqual(
      lines.filter((line) => line.startsWith("NIGHT-REPORTED ")),
      ["NIGHT-REPORTED 2026-12-10", "NIGHT-REPORTED 2026-12-11"],
    )
    assert.deepEqual(
      lines.filter((line) => line.startsWith("NIGHT-ASKED ")),
      [`NIGHT-ASKED ${saved.id}`, `NIGHT-ASKED ${saved.id}`],
    )
    assert.equal(lines.filter((line) => line.startsWith("NIGHT-ASK ")).length, 1)
    assert.equal(boardItems().length, 2)
    assert.equal(lines.filter((line) => line.startsWith("NIGHT-DONE ")).length, 2)
  })

  test("보드 저장에 실패하면 기록을 남겨 다음 실행에서 질문을 이어서 올린다", () => {
    const date = "2026-12-11"
    const record = writeRecord(date, { ask: ["02:00 결정할 질문"] })
    writeFileSync(boardFile(), "깨진 보드")
    assert.throws(() => runMorning(MORNING), /결정 항목을 올리지 못했다/)
    assert.equal(existsSync(record), true)
    assert.deepEqual(inRepo(() => readProgress(repo)).records[date].asks, {})
    assert.equal(readFileSync(boardFile(), "utf8"), "깨진 보드")

    writeFileSync(boardFile(), JSON.stringify({ items: [] }))
    const lines = runMorning(MORNING)
    assert.equal(reports(lines).length, 0)
    assert.ok(lines.some((line) => line.startsWith(`NIGHT-ASK ${boardItems()[0].id} `)))
    assert.equal(existsSync(record), false)
  })

  test("옛 질문 카드는 진행 표시가 있거나 카드 저장 직후 끊겼어도 다시 올리지 않는다", () => {
    const date = "2026-12-11"
    const saved = { time: "02:00", text: "진행 표시에 적힌 질문" }
    const interrupted = { time: "03:00", text: "카드만 저장된 질문" }
    writeRecord(date, { ask: [`${saved.time} ${saved.text}`, `${interrupted.time} ${interrupted.text}`] })
    const progress = inRepo(() => String(progressFile(repo)))
    mkdirSync(join(progress, ".."), { recursive: true })
    const savedId = legacyAskCardId(date, saved)
    const interruptedId = legacyAskCardId(date, interrupted)
    writeFileSync(progress, JSON.stringify({ records: { [date]: { summary: "night-summary-옛보고", asks: { [askKey(saved)]: savedId } } } }))
    const approvalFile = join(repo, ".orch", "state", "approvals.json")
    const old = applyAdd(
      emptyFile(),
      {
        id: interruptedId,
        title: interrupted.text,
        kind: "spec",
        run: "R",
        terminal: null,
        preview: { path: join(repo, "ask.md"), sha256: "0".repeat(64) },
        item: null,
        step: null,
        then: "답으로 이어 간다",
        real: null,
        command: null,
        links: [],
        keepOpen: true,
      },
      MORNING,
    )
    assert.ok("entry" in old)
    const bytes = JSON.stringify(old.file)
    writeFileSync(approvalFile, bytes)

    const lines = runMorning(MORNING)
    assert.deepEqual(
      lines.filter((line) => line.startsWith("NIGHT-ASK")),
      [`NIGHT-ASKED ${savedId}`, `NIGHT-ASKED ${interruptedId}`],
    )
    assert.ok(lines.includes(`NIGHT-REPORTED ${date}`))
    assert.equal(readFileSync(approvalFile, "utf8"), bytes)
    assert.equal(existsSync(boardFile()), false)
  })

  test("표준 출력의 요약 본문은 날짜와 절마다 모든 항목을 두 칸 들여 내고 빈 절은 없음으로 적는다", () => {
    writeRecord("2026-12-10", { decided: ["23:00 배포를 미뤘다"], handled: ["23:10 CI 를 다시 돌렸다", "23:20 막힘을 풀었다"] })
    writeRecord("2026-12-11", { ask: ["02:00 배포할까"] })
    const lines = runMorning(MORNING)
    const start = lines.findIndex((line) => line.startsWith("NIGHT-REPORT "))
    const body = lines.slice(
      start + 1,
      lines.findIndex((line, n) => n > start && line.startsWith("NIGHT-")),
    )
    // 머지한 PR 을 확인하지 못한 이유는 git 의 오류 글이라 여기서 대조하지 않는다
    assert.deepEqual(
      body.filter(Boolean).map((line) => line.replace(/(확인하지 못함) \(.+\)$/, "$1 (기준 브랜치를 받지 못한 이유)")),
      [
        "  # 밤사이 기록 요약",
        "  ## 2026-12-10",
        "  ### 대신 정한 결정",
        "  - 23:00 배포를 미뤘다",
        "  ### 처리한 알림과 막힘",
        "  - 23:10 CI 를 다시 돌렸다",
        "  - 23:20 막힘을 풀었다",
        "  ### 아침에 물을 것",
        "  - 없음",
        "  ## 2026-12-11",
        "  ### 대신 정한 결정",
        "  - 없음",
        "  ### 처리한 알림과 막힘",
        "  - 없음",
        "  ### 아침에 물을 것",
        "  - 02:00 배포할까",
        "  ## 머지한 PR",
        "  - 확인하지 못함 (기준 브랜치를 받지 못한 이유)",
      ],
    )
    assert.deepEqual(starting(lines, "NIGHT-REPORTED"), [], "방금 낸 요약을 이미 보고했다고 알리지 않는다")
  })

  test("구조 검사가 문제를 찾거나 끝까지 돌지 못하면 검사하지 못한 HTML 을 내지 않고 이유를 적은 마크다운을 낸다", () => {
    const cases: [ReportCheck, string][] = [
      [(_checker, draft) => ({ status: 1, stdout: `${draft}:3: 구조: 제목이 없다\n${draft}:9: 구조: 다음 문제\n` }), "3: 구조: 제목이 없다"],
      [() => ({ status: null, stdout: "", error: new Error("spawnSync node ETIMEDOUT") }), "spawnSync node ETIMEDOUT"],
      [() => ({ status: null, stdout: "" }), "보고서 구조 검사기를 실행하지 못했다"],
    ]
    for (const [index, [check, reason]] of cases.entries()) {
      const date = `2026-12-0${index + 1}`
      writeRecord(date, { decided: ["23:00 결정"] })
      const [report] = reports(runMorning(MORNING, undefined, check))
      assert.equal(report, join(previewDir(), `${summaryId([date])}.md`))
      const body = readFileSync(report, "utf8")
      assert.ok(body.includes(`HTML 보고서를 만들지 못했다 (${reason}).`), body)
      assert.ok(body.includes("- 23:00 결정"), body)
    }
    assert.ok(
      readdirSync(previewDir()).every((name) => /^summary-[0-9a-f]{12}\.(?:md|json)$/.test(name)),
      "검사하던 초안과 임시 폴더를 남기지 않는다",
    )
  })

  test("긴 질문은 제목만 줄이고 보드에서 물을 줄에는 끝까지 남긴다", () => {
    const question = `배포를 언제 할까. ${"배경을 길게 적는다. ".repeat(5)}권장안은 내일 오전이다`
    writeRecord("2026-12-11", { ask: [`02:00 ${question}`] })
    runMorning(MORNING)
    const [item] = boardItems()
    assert.equal(item.title, `아침에 물을 것: ${question.slice(0, 40)}…`)
    assert.deepEqual(
      decisionEntries([], [item], []).map((entry) => entry.item?.text),
      [`1. ${question}`],
    )
  })

  test("번호 없이 적힌 보드의 결정 줄이나 빈칸 수만 다른 앞 날짜의 질문과 같으면 새 항목을 만들지 않는다", () => {
    writeRecord("2026-12-10", { ask: ["02:00 배포 시각을 정할까요?", "02:10 로그를  지울까요?"] })
    writeRecord("2026-12-11", { ask: ["03:00 로그를  지울까요?"] })
    writeFileSync(boardFile(), JSON.stringify({ items: [{ id: "existing", status: "decide", title: "배포 일정", details: [{ text: "배포 시각을 정할까요?", done: false }] }] }))
    const lines = runMorning(MORNING)
    const added = boardItems()[1].id
    assert.deepEqual(starting(lines, "NIGHT-ASK"), ["NIGHT-ASKED existing", `NIGHT-ASK ${added} 로그를  지울까요?`, `NIGHT-ASKED ${added}`])
    assert.equal(boardItems().length, 2)
  })

  // 결정 필요 항목 하나가 이미 있는 보드에서 질문 하나를 아침에 처리하고, 새로 물었는지 알린다
  const askedAgain = (line: string, question: string): boolean => {
    writeRecord("2026-12-11", { ask: [`02:00 ${question}`] })
    writeFileSync(boardFile(), JSON.stringify({ items: [{ id: "existing", status: "decide", title: "있던 결정", next: [line] }] }))
    const [output] = starting(runMorning(MORNING), "NIGHT-ASK")
    const added = boardItems().length === 2
    assert.equal(output, added ? `NIGHT-ASK ${boardItems()[1].id} ${question}` : "NIGHT-ASKED existing")
    return added
  }

  for (const question of ["[ask] 배포할까?", "[auto] 배포할까?", "[wait: 답] 배포할까?", "[ask] [auto] 배포할까?", "[ask]", "[배포] 할까?"])
    test(`이틀 밤 연속 적은 \`${question}\` 는 둘째 날 새 항목을 만들지 않고, 보드에는 적은 글을 그대로 둔다`, () => {
      writeRecord("2026-12-10", { ask: [`02:00 ${question}`] })
      const first = starting(runMorning(new Date("2026-12-11T00:00:00Z")), "NIGHT-ASK")
      const [item] = boardItems()
      assert.deepEqual(first, [`NIGHT-ASK ${item.id} ${question}`])
      assert.equal(item.title, `아침에 물을 것: ${question}`)
      assert.deepEqual(
        decisionEntries([], [item], []).map((entry) => entry.item?.text),
        [`1. ${question}`],
      )
      writeRecord("2026-12-11", { ask: [`02:00 ${question}`] })
      assert.deepEqual(starting(runMorning(MORNING), "NIGHT-ASK"), [`NIGHT-ASKED ${item.id}`])
      assert.deepEqual(boardItems(), [item])
    })

  for (const [line, question] of [
    ["3. 배포할까?", "[ask] 배포할까?"],
    ["1. [auto] 배포할까?", "[ask] 배포할까?"],
    ["[ask] 배포할까?", "배포할까?"],
  ])
    test(`보드의 \`${line}\` 와 새 질문 \`${question}\` 는 번호와 표시만 달라 다시 묻지 않는다`, () => {
      assert.equal(askedAgain(line, question), false)
    })

  // 질문이 빠지는 쪽이 두 번 묻는 것보다 나쁘다. 뗀 뒤의 글만 보면 같아지는 질문도 새로 묻는다
  for (const [line, question] of [
    ["1. [ask]", "[auto]"],
    ["1. [wait: 배포할지]", "[wait: 지울지]"],
    ["1. [wait]", "[wait: 지울지]"],
    ["1. [wait: PR #1 머지] 배포할까?", "[wait: PR #2 머지] 배포할까?"],
    ["1. [배포] 할까?", "[삭제] 할까?"],
    ["1. 할까?", "[배포] 할까?"],
    ["1. [ask] [배포] 할까?", "[ask] [삭제] 할까?"],
    ["1. 배포할까?", "[ask: 운영] 배포할까?"],
    ["1. 배포할까?", "[ask]배포할까?"],
    ["1. 번을 지울까?", "2. 번을 지울까?"],
  ])
    test(`보드의 \`${line}\` 와 새 질문 \`${question}\` 는 다른 질문이라 새로 묻는다`, () => {
      assert.equal(askedAgain(line, question), true)
    })

  test("답해 끝낸 항목은 표시까지 글이 같아도 새 질문을 막지 않는다", () => {
    writeRecord("2026-12-11", { ask: ["02:00 [ask] 배포할까?"] })
    writeFileSync(boardFile(), JSON.stringify({ items: [{ id: "old", status: "done", title: "지난 배포", next: [{ text: "1. [ask] 배포할까?", done: false }] }] }))
    const lines = runMorning(MORNING)
    assert.deepEqual(starting(lines, "NIGHT-ASK"), [`NIGHT-ASK ${boardItems()[1].id} [ask] 배포할까?`])
  })

  test("예전에 답해 끝낸 항목과 글이 같아도 밤사이 새로 생긴 질문은 다시 묻는다", () => {
    writeRecord("2026-12-11", { ask: ["02:00 지금 배포할까요?"] })
    writeFileSync(boardFile(), JSON.stringify({ items: [{ id: "old", status: "done", title: "지난 배포", next: [{ text: "1. 지금 배포할까요?", done: false }] }] }))
    const lines = runMorning(MORNING)
    assert.deepEqual(starting(lines, "NIGHT-ASK"), [`NIGHT-ASK ${boardItems()[1].id} 지금 배포할까요?`])
    assert.equal(boardItems()[1].status, "decide")
  })

  test("결정 항목 저장 직후 끊긴 사이 사용자가 답해 끝낸 질문은 다시 열지 않고 그 항목 id 를 알린다", () => {
    writeRecord("2026-12-11", { ask: ["02:00 배포할까요?"] })
    assert.throws(() => runMorning(MORNING, cut("decision")), /끊김/)
    const [saved] = boardItems()
    const answered = { items: [{ ...saved, status: "done" }] }
    writeFileSync(boardFile(), JSON.stringify(answered))
    const lines = runMorning(MORNING)
    assert.deepEqual(starting(lines, "NIGHT-ASK"), [`NIGHT-ASKED ${saved.id}`])
    assert.deepEqual(boardItems(), answered.items)
  })

  test("질문을 올리다 끊긴 사이 앞 질문을 답하고 보드에서 지웠으면 다시 올리지 않는다", () => {
    writeRecord("2026-12-11", { ask: ["02:00 질문 하나", "03:00 질문 둘"] })
    let asked = 0
    const cutSecond = (kind: "report" | "decision") => {
      if (kind === "decision" && ++asked === 2) throw new Error("끊김")
    }
    assert.throws(() => runMorning(MORNING, cutSecond), /끊김/)
    const [first, second] = boardItems()
    writeFileSync(boardFile(), JSON.stringify({ items: [second] }))
    const lines = runMorning(MORNING)
    assert.deepEqual(starting(lines, "NIGHT-ASK"), [`NIGHT-ASKED ${first.id}`, `NIGHT-ASKED ${second.id}`])
    assert.deepEqual(
      boardItems().map((item) => item.id),
      [second.id],
    )
  })

  test("승인 파일을 읽지 못하면 옛 질문 카드가 없다고 보지 않고 멈춰 질문과 기록을 남긴다", () => {
    const record = writeRecord("2026-12-11", { ask: ["02:00 배포할까요?"] })
    const approvalFile = join(repo, ".orch", "state", "approvals.json")
    mkdirSync(join(approvalFile, ".."), { recursive: true })
    writeFileSync(approvalFile, "깨진 승인 파일")
    assert.throws(() => runMorning(MORNING), /approvals\.json/)
    assert.deepEqual(boardItems(), [])
    assert.equal(existsSync(record), true)
  })

  test("묶음을 보고하다 끊긴 사이 기록 하나가 깨져도 이미 만든 보고서를 덮지 않고 나머지를 끝까지 처리한다", () => {
    const failing: ReportCheck = () => ({ status: null, stdout: "" })
    for (const [check, dates] of [
      [realReportCheck, ["2026-12-08", "2026-12-09"]],
      [failing, ["2026-12-10", "2026-12-11"]],
    ] as [ReportCheck, string[]][]) {
      const [broken] = dates.map((date) => writeRecord(date, { decided: [`23:00 ${date} 결정`] }))
      assert.throws(() => runMorning(MORNING, cut("report"), check), /끊김/)
      const record = readFileSync(broken, "utf8")
      writeFileSync(broken, "아무 글\n")
      const lines = runMorning(MORNING, undefined, check)
      const [report] = reports(lines)
      assert.equal(
        report
          .split("/")
          .pop()
          ?.replace(/\.\w+$/, ""),
        summaryId(dates),
      )
      assert.ok(readFileSync(report, "utf8").includes(`${dates[0]} 결정`), report)
      assert.deepEqual(
        starting(lines, "NIGHT-DONE").map((line) => line.split(" ")[1]),
        [dates[1]],
      )
      // 고친 기록은 남아 있다가 다음 실행에서 처리한다
      writeFileSync(broken, record)
      assert.equal(starting(runMorning(MORNING, undefined, check), `NIGHT-DONE ${dates[0]} `).length, 1)
    }
  })

  test("보고하다 끊긴 묶음의 기록이 모두 없어졌으면 빈 보고서를 내지 않고 새 기록만 보고한다", () => {
    const gone = writeRecord("2026-12-10", { decided: ["23:00 결정"] })
    assert.throws(() => runMorning(MORNING, cut("report")), /끊김/)
    rmSync(gone)
    writeRecord("2026-12-11", { decided: ["23:00 새 결정"] })
    assert.deepEqual(
      reports(runMorning(MORNING)).map((file) => file.split("/").pop()),
      [`${summaryId(["2026-12-11"])}.html`],
    )
  })

  test("보고를 마친 기록이 잠시 깨졌다가 고쳐져도 다시 보고하지 않고, 없어진 기록의 진행 표시는 지운다", () => {
    const kept = writeRecord("2026-12-09", { ask: ["02:00 질문"] })
    const gone = writeRecord("2026-12-10", { decided: ["23:00 결정"] })
    assert.throws(() => runMorning(MORNING, cut("decision")), /끊김/)
    const record = readFileSync(kept, "utf8")
    writeFileSync(kept, "아무 글\n")
    rmSync(gone)
    writeRecord("2026-12-11", { decided: ["23:00 다른 결정"] })
    runMorning(MORNING)
    assert.deepEqual(Object.keys(inRepo(() => readProgress(repo)).records), ["2026-12-09"])
    writeFileSync(kept, record)
    const lines = runMorning(MORNING)
    assert.deepEqual(reports(lines), [])
    assert.deepEqual(starting(lines, "NIGHT-REPORTED"), ["NIGHT-REPORTED 2026-12-09"])
  })

  test("요약 파일 저장 직후 끊기면 다음 실행이 같은 묶음부터 보고한 뒤 새 기록을 따로 보고한다", () => {
    writeRecord("2026-12-11", { decided: ["23:00 결정"] })
    assert.throws(
      () =>
        runMorning(MORNING, () => {
          throw new Error("끊김")
        }),
      /끊김/,
    )
    const state = inRepo(() => readProgress(repo))
    assert.deepEqual(state.pendingSummary?.dates, ["2026-12-11"])
    // 이전 버전이 저장한 묶음도 같은 보고서 경로로 읽힌다.
    const progress = inRepo(() => String(progressFile(repo)))
    writeFileSync(progress, JSON.stringify({ ...state, pendingSummary: { dates: state.pendingSummary?.dates, card: `night-${state.pendingSummary?.id}` } }))
    writeRecord("2026-12-10", { handled: ["01:00 뒤늦게 고친 기록"] })
    const lines = runMorning(MORNING)
    assert.deepEqual(
      reports(lines).map((file) => file.split("/").pop()),
      [`${summaryId(["2026-12-11"])}.html`, `${summaryId(["2026-12-10"])}.html`],
    )
    assert.equal(lines.filter((line) => line.startsWith("NIGHT-DONE ")).length, 2)
    assert.equal(approvals().entries.length, 0)
  })

  test("같은 날 두 번째 요약은 다른 HTML 파일에 저장해 첫 보고서를 덮지 않는다", () => {
    writeRecord("2026-12-10", { decided: ["23:00 첫 묶음"] })
    const [first] = reports(runMorning(MORNING))
    writeRecord("2026-12-11", { decided: ["23:30 둘째 묶음"] })
    const [second] = reports(runMorning(new Date(MORNING.getTime() + 3600_000)))
    assert.notEqual(first, second)
    assert.match(readFileSync(first, "utf8"), /첫 묶음/)
    assert.match(readFileSync(second, "utf8"), /둘째 묶음/)
  })

  test("깨진 기록은 옮기지 않고 경로와 이유를 아침 처리 때마다 다시 알린다", async () => {
    const file = inRepo(() => recordPath(repo, "2026-12-10"))
    mkdirSync(join(file, ".."), { recursive: true })
    writeFileSync(file, "아무 글\n")
    writeRecord("2026-12-11", { decided: ["23:00 결정"] })
    const first = runMorning(MORNING)
    assert.ok(first.includes(`NIGHT-BROKEN ${file} 1번 줄: 첫 줄이 "# 밤사이 기록 2026-12-10" 가 아니다`), first.join("\n"))
    assert.equal(existsSync(file), true)
    assert.deepEqual(runMorning(MORNING), [`NIGHT-BROKEN ${file} 1번 줄: 첫 줄이 "# 밤사이 기록 2026-12-10" 가 아니다`])
    assert.equal(existsSync(file), true)
  })

  test("밤사이 기록 처리 뒤 지식 묶음 단계가 돌아 묶을 후보가 있으면 KNOWLEDGE-BUNDLE 을 낸다. 기록이 없어도 돈다", async () => {
    inRepo(() => addCandidate(repo, { layer: "team", topic: "배포 절차", fact: "사실", source: "실측 2026-12-12, 가짜 명령", kind: "새 사실", from: "코디네이터" }))
    const lines = runMorning(MORNING)
    assert.equal(lines[0], "NIGHT-NONE")
    assert.match(lines[1] ?? "", /^KNOWLEDGE-BUNDLE 2026-12-12 \S+bundle\.md 층별 team=1 /)
  })

  test("지식 묶음 단계가 실패해도 밤사이 기록은 처리한 채로 끝나고 실패 이유를 한 줄로 알린다", () => {
    const record = writeRecord("2026-12-11", { decided: ["23:00 결정"] })
    const knowledge = inRepo(() => String(stateFile(repo, "knowledge.json")))
    mkdirSync(join(knowledge, ".."), { recursive: true })
    writeFileSync(knowledge, "깨진\n지식 표시\n")
    const lines = runMorning(MORNING)
    assert.equal(existsSync(record), false)
    const failed = lines.slice(lines.findIndex((line) => line.startsWith("NIGHT-DONE ")) + 1)
    assert.equal(failed.length, 1, lines.join("\n"))
    assert.match(failed[0], /^KNOWLEDGE-FAIL .*knowledge\.json: 진행 표시를 읽지 못했다.*$/)
  })

  test("orch night morning 이 내는 지식 묶음 줄에도 카드를 올리는 다음 할 일이 붙는다", async () => {
    mkdirSync(join(repo, ".orch"), { recursive: true })
    writeFileSync(join(repo, ".orch", "config.json"), JSON.stringify({ knowledge: { repo: "context" } }))
    inRepo(() => addCandidate(repo, { layer: "team", topic: "배포 절차", fact: "사실", source: "담당자 확인 2026-12-12", kind: "새 사실", from: "코디네이터" }))
    const r = await run(["morning", "--run", "R"])
    assert.equal(r.code, 0, r.stderr)
    assert.match(r.stdout, /^KNOWLEDGE-BUNDLE .+ 다음: .+orch board approval add /m)
  })

  test("오늘 날짜의 기록만 있으면 처리할 것이 없다", async () => {
    writeRecord("2026-12-12", { ask: ["01:00 아직 아침이 아니다"] })
    assert.deepEqual(runMorning(MORNING), ["NIGHT-NONE"])
    assert.equal(approvals().entries.length, 0)
  })
})

// 오늘 기록의 "아침에 물을 것" 글
const todayAsks = (): string[] => {
  const date = nightDate(new Date())
  const file = join(repo, ".orch", "night-log", `${date}.md`)
  if (!existsSync(file)) return []
  const parsed = parseRecord(readFileSync(file, "utf8"), date)
  assert.ok(parsed.ok)
  return parsed.record.ask.map(({ text }) => text)
}

const writeBoardItems = (items: unknown[]) => {
  mkdirSync(join(boardFile(), ".."), { recursive: true })
  writeFileSync(boardFile(), JSON.stringify({ items }))
}

const itemById = (id: string) => boardItems().find((item: { id: string }) => item.id === id)
const linesOf = (item: { details?: unknown; next?: unknown }) => [item.details, item.next].flatMap((lines) => (Array.isArray(lines) ? (lines as { text: string; done: boolean }[]) : []))
const ask = (...args: string[]) => run(["add", "--section", "ask", ...args])
const decideItem = (id: string, title = id) => ({ id, status: "decide", title, next: [{ text: `1. ${title} 를 정한다`, done: false }] })
const workItem = (id: string, extra: Record<string, unknown> = {}) => ({ id, status: "doing", title: "로그인 고치기", details: [{ text: "1. 구현", done: true }], ...extra })

describe("질문 적기: --item, --recommend, --keep", () => {
  beforeEach(() => {
    process.env.ORCH_DIR = join(repo, ".orch")
  })

  test("보드에 없는 --item 은 1 로 거절하고 기록하지 않는다", async () => {
    writeBoardItems([decideItem("release")])
    const r = await ask("--text", "배포할까", "--item", "relaese")
    assert.equal(r.code, 1, r.stderr)
    assert.match(r.stdout, /^NIGHT-REFUSED 보드에 없는 항목이다: relaese\. 다음: orch board list /)
    assert.deepEqual(todayAsks(), [])
  })

  test("보드를 읽지 못하면 --item 질문을 적지 않고 이유를 낸다", async () => {
    mkdirSync(join(boardFile(), ".."), { recursive: true })
    writeFileSync(boardFile(), "깨진 보드")
    const r = await ask("--text", "배포할까", "--item", "release")
    assert.equal(r.code, 1, r.stderr)
    assert.match(r.stdout, /^NIGHT-REFUSED 보드를 읽지 못해 /)
    assert.deepEqual(todayAsks(), [])
  })

  test("--item 과 --recommend 는 사람이 읽을 수 있게 기록 줄 끝에 남긴다", async () => {
    writeBoardItems([decideItem("release")])
    const r = await ask("--text", "배포를 내일 할까", "--item", "release", "--recommend", "내일 오전 [auto] 로 둔다")
    assert.equal(r.code, 0, r.stderr)
    assert.deepEqual(todayAsks(), ["배포를 내일 할까 [권장: 내일 오전 [auto] 로 둔다] [항목: release]"])
    assert.doesNotMatch(r.stdout, /다음:|NIGHT-OPEN/)
    assert.equal((await run(["check"])).code, 0)
  })

  test("권장안 없는 질문은 받고 권장안을 적으라고 안내한다", async () => {
    const r = await ask("--text", "배포를 내일 할까")
    assert.equal(r.code, 0, r.stderr)
    assert.match(r.stdout, /^NIGHT-ADDED \S+ ask \S+\.md\. 다음: 같은 명령에 --recommend "<권장안>" 을 붙여 다시 부른다/)
    assert.deepEqual(todayAsks(), ["배포를 내일 할까"])
  })

  test("--keep 인 질문은 적지 않고 같은 글을 decided 로 적는 명령을 낸다", async () => {
    const r = await ask("--text", "로그 형식은 '지금' 대로 둘까", "--recommend", "지금대로", "--keep")
    assert.equal(r.code, 1, r.stderr)
    assert.equal(
      r.stdout,
      `NIGHT-REFUSED 권장안이 지금대로 두기인 것은 묻지 않는다. 다음: orch night add --section decided --text '로그 형식은 '\\''지금'\\'' 대로 둘까 (지금대로 둔다: 지금대로)' --repo '${repo}'\n`,
    )
    assert.equal(existsSync(join(repo, ".orch", "night-log")), false)
  })

  test("글에 지금대로 두자는 말이 있어도 --keep 이 없으면 받는다", async () => {
    assert.equal((await ask("--text", "지금대로 두기", "--recommend", "지금대로 두기")).code, 0)
    assert.equal(todayAsks().length, 1)
  })

  test("--item, --recommend, --keep 는 ask 가 아닌 절이나 다른 동사에 주면 2 로 거절하고, 빈 값과 줄바꿈도 거절한다", async () => {
    for (const section of ["decided", "handled"])
      for (const extra of [["--item", "release"], ["--recommend", "안"], ["--keep"]])
        assert.equal((await run(["add", "--section", section, "--text", "글", ...extra])).code, 2, `${section} ${extra[0]}`)
    for (const extra of [
      ["--item", " "],
      ["--recommend", ""],
      ["--recommend", "첫 줄\n둘째 줄"],
    ])
      assert.equal((await ask("--text", "글", ...extra)).code, 2, extra.join(" "))
    assert.equal((await run(["check", "--keep"])).code, 2)
    assert.equal((await run(["morning", "--run", "R", "--item", "release"])).code, 2)
    assert.equal(existsSync(join(repo, ".orch", "night-log")), false)
  })

  test("열린 결정 필요 항목을 최근 것부터 다섯 개까지 id 와 제목으로 보이고 --item 으로 다시 적으라고 알린다", async () => {
    writeBoardItems([...Array.from({ length: 7 }, (_, n) => decideItem(`d${n + 1}`, `결정 ${n + 1}`)), workItem("work"), { ...decideItem("closed"), status: "done" }])
    const r = await ask("--text", "배포를 내일 할까", "--recommend", "내일")
    assert.equal(r.code, 0, r.stderr)
    const [added, ...open] = r.stdout.trimEnd().split("\n")
    assert.match(
      added,
      /다음: 아래 NIGHT-OPEN 항목에 덧붙일 질문이면 같은 --text 에 --item <항목 id> 를 붙여 다시 부른다\. 앞의 줄을 그 항목으로 옮긴다\. 나머지 2개는 orch board list --status decide 로 본다$/,
    )
    assert.deepEqual(
      open,
      [7, 6, 5, 4, 3].map((n) => `NIGHT-OPEN d${n} 결정 ${n}`),
    )
  })

  test("보드가 깨졌어도 --item 없는 질문은 적고 목록만 건너뛴다", async () => {
    mkdirSync(join(boardFile(), ".."), { recursive: true })
    writeFileSync(boardFile(), "깨진 보드")
    const r = await ask("--text", "배포를 내일 할까", "--recommend", "내일")
    assert.equal(r.code, 0, r.stderr)
    assert.match(r.stderr, /열린 결정 필요 항목을 보이지 않는다/)
    assert.deepEqual(todayAsks(), ["배포를 내일 할까 [권장: 내일]"])
  })

  test("같은 글을 --item 과 함께 다시 적으면 앞의 줄을 그 항목으로 옮기고 권장안을 지킨다", async () => {
    writeBoardItems([decideItem("release")])
    await ask("--text", "배포를 내일 할까", "--recommend", "내일")
    await ask("--text", "다른 질문", "--recommend", "안")
    assert.equal((await ask("--text", "배포를  내일 할까", "--item", "release")).code, 0)
    assert.deepEqual(todayAsks(), ["배포를  내일 할까 [권장: 내일] [항목: release]", "다른 질문 [권장: 안]"])
  })

  test("권장안 없이 적은 질문을 --recommend 로 다시 적으면 줄을 더하지 않고 앞의 줄에 권장안을 더한다", async () => {
    writeBoardItems([decideItem("release")])
    await ask("--text", "배포를 내일 할까", "--item", "release")
    const r = await ask("--text", "배포를 내일 할까", "--recommend", "내일")
    assert.doesNotMatch(r.stdout, /다음:|NIGHT-OPEN/)
    assert.deepEqual(todayAsks(), ["배포를 내일 할까 [권장: 내일] [항목: release]"])
  })

  test("대괄호가 겹치거나 짝이 안 맞는 권장안도 되읽어, 다시 적어도 줄이 늘지 않는다", async () => {
    for (const recommend of ["rows[idx[0]] 를 쓴다", "a] 를 [b 로 둔다"]) {
      const r = await ask("--text", recommend, "--recommend", recommend)
      assert.equal(r.code, 0, r.stderr)
      assert.doesNotMatch(r.stdout, /--recommend/)
      await ask("--text", recommend, "--recommend", recommend)
    }
    assert.deepEqual(todayAsks(), ["rows[idx[0]] 를 쓴다 [권장: rows[idx[0]] 를 쓴다]", "a] 를 [b 로 둔다 [권장: a] 를 [b 로 둔다]"])
  })

  test("기록 줄에서 되읽지 못하는 권장안과 항목은 2 로 거절한다", async () => {
    for (const extra of [
      ["--recommend", "앞 [권장: 뒤"],
      ["--item", "a[1]"],
    ])
      assert.equal((await ask("--text", "글", ...extra)).code, 2, extra.join(" "))
    assert.equal(existsSync(join(repo, ".orch", "night-log")), false)
  })

  test("글이 같아도 다른 항목에 적은 질문은 옮기지 않는다", async () => {
    writeBoardItems([decideItem("a"), decideItem("b")])
    await ask("--text", "머지해도 될까", "--item", "a")
    await ask("--text", "머지해도 될까", "--item", "b")
    assert.deepEqual(todayAsks(), ["머지해도 될까 [항목: a]", "머지해도 될까 [항목: b]"])
  })
})

describe("아침 처리: --item 질문", () => {
  beforeEach(() => {
    process.env.ORCH_DIR = join(repo, ".orch")
  })

  const askLines = (lines: string[]) => lines.filter((line) => /^NIGHT-ASK(ED)? /.test(line))
  const added = (id: string, question: string, step: number) => `NIGHT-ASK ${id} ${question}. 다음: 오늘 결정 목록에서 함께 묻고, 답을 받아 미룬 일을 이어 갈 때 orch board step ${id} ${step} done`

  test("질문만 담은 결정 항목에는 [ask] 줄을 더하고 결정 필요로 두며 새 항목을 만들지 않는다", () => {
    writeBoardItems([decideItem("night-decide-2026-12-09-abc", "배포 시각")])
    writeRecord("2026-12-11", { ask: ["02:00 알림도 함께 보낼까 [권장: 보낸다] [항목: night-decide-2026-12-09-abc]"] })
    const lines = runMorning(MORNING)
    assert.deepEqual(askLines(lines), [added("night-decide-2026-12-09-abc", "알림도 함께 보낼까 [권장: 보낸다]", 2)])
    const [item, ...others] = boardItems()
    assert.deepEqual(others, [])
    assert.equal(item.status, "decide")
    assert.deepEqual(
      decisionEntries([], [item], []).map((entry) => entry.item?.text),
      ["1. 배포 시각 를 정한다", "2. [ask] 알림도 함께 보낼까 [권장: 보낸다]"],
    )
  })

  test("작업 항목에는 줄만 더하고, 남은 일이 묻기뿐이면 step ask 처럼 wait 로 바꾼다", () => {
    writeBoardItems([workItem("login")])
    writeRecord("2026-12-11", { ask: ["02:00 세션을 며칠 둘까 [항목: login]"] })
    assert.deepEqual(askLines(runMorning(MORNING)), [added("login", "세션을 며칠 둘까", 2)])
    assert.equal(itemById("login").status, "wait")
    assert.deepEqual(linesOf(itemById("login")), [
      { text: "1. 구현", done: true },
      { text: "2. [ask] 세션을 며칠 둘까", done: false },
    ])
  })

  test("작업 항목에 할 일이 남아 있으면 상태를 doing 으로 둔다", () => {
    writeBoardItems([workItem("login", { details: [{ text: "1. 구현", done: false }] })])
    writeRecord("2026-12-11", { ask: ["02:00 세션을 며칠 둘까 [항목: login]"] })
    runMorning(MORNING)
    assert.equal(itemById("login").status, "doing")
  })

  test("80자를 넘는 질문도 줄이지 않고 항목의 줄에 넣는다", () => {
    const question = `${"배경을 길게 적는다. ".repeat(9)}세션을 며칠 둘까`
    writeBoardItems([workItem("login")])
    writeRecord("2026-12-11", { ask: [`02:00 ${question} [항목: login]`] })
    runMorning(MORNING)
    assert.equal(linesOf(itemById("login"))[1].text, `2. [ask] ${question}`)
  })

  test("질문의 #N 은 전각 ＃N 으로 적어 PR 머지가 묻기 전에 줄을 끝내지 않고 뜻도 바꾸지 않는다", () => {
    writeBoardItems([workItem("login", { pr: "12" })])
    writeRecord("2026-12-10", { ask: ["02:00 PR #12 머지 뒤 플래그를 켤까 [항목: login]"] })
    writeRecord("2026-12-11", { ask: ["02:00 PR #12 머지 뒤 플래그를 켤까 [항목: login]"] })
    const lines = runMorning(MORNING)
    assert.deepEqual(askLines(lines), [added("login", "PR #12 머지 뒤 플래그를 켤까", 2), "NIGHT-ASKED login"])
    assert.equal(linesOf(itemById("login"))[1].text, "2. [ask] PR ＃12 머지 뒤 플래그를 켤까")
    assert.deepEqual(mergePrSteps([{ number: 2, done: false, text: linesOf(itemById("login"))[1].text }], "12"), [])
  })

  test("작업 항목에 줄을 넣은 직후 끊겨 다시 돌면 줄은 두 번 넣지 않고 그 질문을 다시 올린다", () => {
    writeBoardItems([workItem("login")])
    writeRecord("2026-12-11", { ask: ["02:00 [auto] 로 둘까 [항목: login]", "03:00 세션을 며칠 둘까 [항목: login]"] })
    assert.throws(() => runMorning(MORNING, cut("decision")), /끊김/)
    const lines = runMorning(MORNING)
    assert.deepEqual(askLines(lines), [added("login", "[auto] 로 둘까", 2), added("login", "세션을 며칠 둘까", 3)])
    assert.deepEqual(
      linesOf(itemById("login")).map(({ text }) => text),
      ["1. 구현", "2. [ask] [auto] 로 둘까", "3. [ask] 세션을 며칠 둘까"],
    )
  })

  test("답해서 끝난 줄과 같은 질문을 다시 적으면 넣지 않고 항목 상태도 바꾸지 않는다", () => {
    const item = workItem("login", {
      details: [
        { text: "1. 구현", done: false },
        { text: "2. [ask] 세션을 며칠 둘까 [권장: 7일]", done: true },
      ],
    })
    writeBoardItems([item])
    writeRecord("2026-12-11", { ask: ["02:00 세션을 며칠 둘까 [권장: 30일] [항목: login]"] })
    assert.deepEqual(askLines(runMorning(MORNING)), ["NIGHT-ASKED login"])
    assert.deepEqual(boardItems(), [item])
  })

  test("대상 항목이 아침 처리 전에 지워졌으면 새 결정 항목으로 만들어 질문을 잃지 않는다", () => {
    writeBoardItems([])
    writeRecord("2026-12-11", { ask: ["02:00 세션을 며칠 둘까 [권장: 7일] [항목: gone]"] })
    const lines = runMorning(MORNING)
    const [item] = boardItems()
    assert.match(item.id, /^night-decide-2026-12-11-[0-9a-f]{12}$/)
    assert.equal(item.title, "아침에 물을 것: 세션을 며칠 둘까")
    assert.deepEqual(askLines(lines), [`NIGHT-ASK ${item.id} 세션을 며칠 둘까 [권장: 7일]`])
    assert.deepEqual(
      decisionEntries([], [item], []).map((entry) => entry.item?.text),
      ["1. 세션을 며칠 둘까 [권장: 7일]"],
    )
  })

  test("대상 항목이 done 이면 끝난 항목에 넣지 않고 새 결정 항목으로 만든다", () => {
    const done = workItem("login", { status: "done" })
    writeBoardItems([done])
    writeRecord("2026-12-11", { ask: ["02:00 세션을 며칠 둘까 [항목: login]"] })
    runMorning(MORNING)
    assert.deepEqual(boardItems()[0], done)
    assert.match(boardItems()[1].id, /^night-decide-/)
  })

  test("보드 저장에 실패하면 기록을 남겨 다음 실행에서 그 항목에 넣는다", () => {
    mkdirSync(join(boardFile(), ".."), { recursive: true })
    writeFileSync(boardFile(), "깨진 보드")
    const record = writeRecord("2026-12-11", { ask: ["02:00 세션을 며칠 둘까 [항목: login]"] })
    assert.throws(() => runMorning(MORNING), /결정 항목을 올리지 못했다/)
    assert.equal(existsSync(record), true)
    writeBoardItems([workItem("login")])
    assert.deepEqual(askLines(runMorning(MORNING)), [added("login", "세션을 며칠 둘까", 2)])
    assert.equal(existsSync(record), false)
  })

  test("--item 도 권장안 표시도 없는 옛 기록은 글 전체를 질문으로 읽는다", () => {
    const question = "배포 시각을 언제로 할까. 배경은 어제 실패다. 권장안: 내일 (오전)"
    writeRecord("2026-12-11", { ask: [`02:00 ${question}`] })
    const lines = runMorning(MORNING)
    const [item] = boardItems()
    assert.deepEqual(askLines(lines), [`NIGHT-ASK ${item.id} ${question}`])
    assert.equal(linesOf(item)[0].text, `1. ${question}`)
  })

  for (const [name, details] of [
    ["줄이 없는", []],
    ["참고 줄만 있는", [{ text: "참고: 어제 실패했다", done: false }]],
  ] as const)
    test(`${name} 결정 항목은 제목의 질문을 먼저 줄로 넣고 새 질문을 더한다`, () => {
      writeBoardItems([workItem("flag", { status: "decide", title: "플래그를 켤까", details: [...details] })])
      writeRecord("2026-12-11", { ask: ["02:00 언제 켤까 [항목: flag]"] })
      assert.deepEqual(askLines(runMorning(MORNING)), [added("flag", "언제 켤까", 2)])
      assert.equal(itemById("flag").status, "decide")
      assert.deepEqual(
        decisionEntries([], [itemById("flag")], []).map((entry) => entry.item?.text),
        ["1. [ask] 플래그를 켤까", "2. [ask] 언제 켤까"],
      )
    })

  test("제목으로 묻던 결정 항목에 제목과 같은 질문을 적으면 줄을 넣지 않는다", () => {
    const item = workItem("flag", { status: "decide", title: "플래그를 켤까", details: [] })
    writeBoardItems([item])
    writeRecord("2026-12-11", { ask: ["02:00 플래그를 켤까 [항목: flag]"] })
    assert.deepEqual(askLines(runMorning(MORNING)), ["NIGHT-ASKED flag"])
    assert.deepEqual(boardItems(), [item])
  })

  test("권장안만 다른 같은 질문은 둘째 날 새 항목을 만들지 않는다", () => {
    writeRecord("2026-12-10", { ask: ["02:00 배포할까 [권장: 내일]"] })
    writeRecord("2026-12-11", { ask: ["02:00 배포할까 [권장: 모레]"] })
    const lines = runMorning(MORNING)
    const [item, ...others] = boardItems()
    assert.deepEqual(others, [])
    assert.deepEqual(askLines(lines), [`NIGHT-ASK ${item.id} 배포할까 [권장: 내일]`, `NIGHT-ASKED ${item.id}`])
  })
})

describe("아침 처리를 거절하는 조건", () => {
  let record: string
  beforeEach(() => {
    record = writeRecord("2026-12-11", { ask: ["02:00 배포할까요?"] })
  })
  // 거절한 명령은 질문을 올리거나 기록을 옮기지 않는다
  const untouched = () => {
    assert.equal(existsSync(record), true)
    assert.deepEqual(boardItems(), [])
    assert.equal(existsSync(join(repo, ".orch", "previews")), false)
  }

  test("Run 을 주지 않거나 빈 값으로 주면 이유를 내고 1 로 끝난다", async () => {
    for (const args of [["morning"], ["morning", "--run", " "]]) {
      const r = await run(args)
      assert.equal(r.code, 1, r.stdout)
      assert.match(r.stderr, /--run 을 준다/)
      untouched()
    }
  })

  test("메인이 아닌 Run 의 세션이 부르면 --run 에 메인을 적어도 1 로 거절하고, 우회 이유가 비면 2 로 거절한다", async () => {
    inRepo(() => {
      registerRun(repo, "main", null, false, "tm", "2026-12-11T00:00:00Z")
      registerRun(repo, "other", null, false, "to", "2026-12-11T01:00:00Z")
    })
    const answers: Record<string, unknown> = {
      "run-current": { run: { id: "other" } },
      "run-list": {
        runs: [
          { id: "main", coordinator_handle: "tm" },
          { id: "other", coordinator_handle: "to" },
        ],
      },
      list: {
        terminals: [
          { handle: "tm", agentIdentity: "claude" },
          { handle: "to", agentIdentity: "claude" },
        ],
      },
    }
    const orca: typeof repoRunner = (argv, opts, refuse) =>
      argv[0] === "orca" && answers[argv[2]] ? { code: 0, stdout: JSON.stringify({ ok: true, result: answers[argv[2]] }), stderr: "", timedOut: false } : repoRunner(argv, opts, refuse)
    const env = { ORCA: "orca", ORCA_TERMINAL_HANDLE: "to" }
    const other = await run(["morning", "--run", "main"], env, orca)
    assert.equal(other.code, 1, other.stdout)
    assert.match(other.stderr, /^NOT-MAIN main=main caller=other .*command=night morning/)
    untouched()
    const noReason = await run(["morning", "--run", "main", "--not-main", ""], env, orca)
    assert.equal(noReason.code, 2, noReason.stdout)
    assert.match(noReason.stderr, /^NOT-MAIN-REASON /)
    untouched()
  })

  test("진행 표시가 깨졌으면 처음부터 다시 보고하거나 묻지 않고 이유를 내며 1 로 끝난다", async () => {
    const progress = inRepo(() => String(progressFile(repo)))
    mkdirSync(join(progress, ".."), { recursive: true })
    writeFileSync(progress, "{ 깨짐")
    const r = await run(["morning", "--run", "R"])
    assert.equal(r.code, 1, r.stdout)
    assert.match(r.stderr, /night-log\.json: 진행 표시를 읽지 못했다/)
    assert.equal(readFileSync(progress, "utf8"), "{ 깨짐")
    untouched()
  })
})

describe("명령 표", () => {
  test("orch night add, check, morning, brief 가 night/night-log.ts 로 풀린다", async () => {
    const { COMMANDS } = await import("../lib/commands.ts")
    const rows = COMMANDS.filter((c) => c.group === "night").map((c) => [c.verb, c.script])
    assert.deepEqual(rows, [
      ["add", "night/night-log.ts"],
      ["check", "night/night-log.ts"],
      ["morning", "night/night-log.ts"],
      ["brief", "night/night-log.ts"],
    ])
  })
})

describe("진입점", () => {
  test("orch night add, check, morning, brief 를 이 스크립트에 같은 인자로 넘긴다", async () => {
    const routed = (r: Awaited<ReturnType<typeof throughEntry>>) => {
      assert.equal(r.code, 0, r.stderr)
      return r.started.map((s) => [s.script, s.args])
    }
    const script = "night/night-log.ts"
    assert.deepEqual(routed(await throughEntry((start) => orch(["night", "add", "--section", "ask", "--text", "글"], start), repo)), [[script, ["add", "--section", "ask", "--text", "글"]]])
    assert.deepEqual(routed(await throughEntry((start) => orch(["night", "check"], start), repo)), [[script, ["check"]]])
    assert.deepEqual(routed(await throughEntry((start) => orch(["night", "morning", "--run", "R"], start), repo)), [[script, ["morning", "--run", "R"]]])
    assert.deepEqual(routed(await throughEntry((start) => orch(["night", "brief", "--file", "brief.json"], start), repo)), [[script, ["brief", "--file", "brief.json"]]])
  })
})
