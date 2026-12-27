// 밤사이 보고서(night-report.ts)의 머지한 PR 세기, 다시 그리기(orch night brief), 화면의 차례를 본다.
// 임시 저장소(`.git` 폴더 하나)를 쓰고 git 은 받아 둔 커밋 목록을 돌려주는 가짜가 답한다. 프로세스를 띄우지 않는다.

import assert from "node:assert/strict"
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, test } from "node:test"
import { withGitTop } from "../../../../modules/work-board/path.ts"
import { check as checkReport } from "../../../report/scripts/check-report.ts"
import { inProcess } from "../../tests/helpers/in-process.ts"
import { repoGit, repoTop } from "../../tests/helpers/repo-git.ts"
import { withRun, type Runner } from "../lib/proc.ts"
import { parseBrief } from "../lib/records/night-brief.schema.ts"
import { readProgress, recordPath, recordRange, renderRecord } from "../lib/records/night-log.ts"
import { stateFile } from "../lib/state-layout.ts"
import { main, morning } from "./night-log.ts"
import { withReportCheck, type ReportCheck } from "./night-report.ts"

let sandbox: string
let repo: string
let home: string
const savedOrchDir = process.env.ORCH_DIR

beforeEach(() => {
  sandbox = realpathSync(mkdtempSync(join(tmpdir(), "night-report-")))
  repo = join(sandbox, "repo")
  home = join(sandbox, "home")
  mkdirSync(join(repo, ".git"), { recursive: true })
  mkdirSync(home)
  process.env.ORCH_DIR = join(repo, ".orch")
})
afterEach(() => {
  if (savedOrchDir === undefined) delete process.env.ORCH_DIR
  else process.env.ORCH_DIR = savedOrchDir
  rmSync(sandbox, { recursive: true, force: true })
})

// 커밋 하나는 [한국 시각, 제목] 이다. null 이면 기준 브랜치를 받지 못한다
type Commits = [string, string][] | null
const seoul = (at: string) => Date.parse(`${at}:00+09:00`)

function gitWith(commits: Commits): Runner {
  const ok = (stdout: string) => ({ code: 0, stdout, stderr: "", timedOut: false })
  return repoGit((argv) => {
    if (argv.includes("symbolic-ref")) return ok("origin/main\n")
    if (argv.includes("fetch")) return commits ? ok("") : { code: 128, stdout: "", stderr: "fatal: 연결하지 못했다\n", timedOut: false }
    if (argv.includes("log")) {
      // 진짜 git 처럼 1억 초보다 작은 --since=@<초> 에는 커밋을 내지 않는다
      const since = Number(argv.find((arg) => arg.startsWith("--since=@"))?.slice("--since=@".length))
      const shown = since < 1e8 ? [] : (commits ?? []).filter(([at]) => seoul(at) / 1000 >= since)
      return ok(shown.map(([at, subject]) => `${seoul(at) / 1000}\0${subject}\n`).join(""))
    }
    return { code: 127, stdout: "", stderr: `테스트는 프로세스를 띄우지 않는다: ${argv.join(" ")}\n`, timedOut: false }
  })
}

const reportCheck: ReportCheck = (_checker, draft) => {
  const problems = checkReport(draft, readFileSync(draft, "utf8"))
  return { status: problems.length ? 1 : 0, stdout: problems.map(([line, kind, msg]) => `${draft}:${line}: ${kind}: ${msg}\n`).join("") }
}

const inRepo = <T>(commits: Commits, action: () => T): T =>
  withReportCheck(reportCheck, () =>
    withGitTop(
      (cwd) => repoTop(cwd) ?? "",
      () => withRun(gitWith(commits), action),
    ),
  )

type Lines = { decided?: string[]; handled?: string[]; ask?: string[] }

function writeRecord(date: string, body: Lines): string {
  const file = inRepo([], () => recordPath(repo, date))
  mkdirSync(join(file, ".."), { recursive: true })
  const items = (lines: string[] = []) => lines.map((line) => ({ time: line.slice(0, 5), text: line.slice(6) }))
  writeFileSync(file, renderRecord({ date, decided: items(body.decided), handled: items(body.handled), ask: items(body.ask) }))
  return file
}

// 2026-12-12 09:00 한국 시간
const MORNING = new Date("2026-12-12T00:00:00Z")

function runMorning(commits: Commits, afterWrite?: (kind: "report" | "decision") => void): string[] {
  const lines: string[] = []
  inRepo(commits, () => morning(repo, { now: MORNING, trash: join(sandbox, "trash"), out: (line) => lines.push(line), afterWrite, knowledge: false }))
  return lines
}

const reportsOf = (lines: string[]) => lines.filter((line) => line.startsWith("NIGHT-REPORT ")).map((line) => line.slice("NIGHT-REPORT ".length))
const read = (file: string) => readFileSync(file, "utf8")
const mergedTile = (body: string) => /<b>([^<]*)<\/b><span>머지한 PR/.exec(body)?.[1]
const mergedText = (lines: string[]) => lines.slice(lines.indexOf("  ## 머지한 PR") + 1).filter((line) => line.startsWith("  - "))

// orch night brief 를 스크립트의 main 으로 부른다
async function brief(value: unknown, args: string[] = [], check: ReportCheck = reportCheck, commits: Commits = []) {
  const file = join(sandbox, "brief.json")
  writeFileSync(file, typeof value === "string" ? value : JSON.stringify(value))
  const env = { HOME: home, ORCH_MACHINE_CONFIG: join(home, "machine.json"), ORCH_DIR: join(repo, ".orch") }
  return inProcess(() => withReportCheck(check, () => main(["brief", "--file", file, "--repo", repo, ...args])), { cwd: sandbox, env, runner: (argv, opts) => gitWith(commits)(argv, opts) })
}

const FULL = {
  lead: "검색이 빨라졌고 정할 것은 하나다.",
  tiles: [
    { value: 3, label: "느린 검사", tone: "warn" },
    { value: "2분", label: "검사 시간", tone: "ok" },
  ],
  asks: [
    { state: "decide", text: "배포 시각을 정할까요?", result: "오전 10시를 권한다" },
    { state: "done", text: "옛 색인을 지울까요?", result: "지웠다" },
    { state: "none", text: "로그를 늘릴까요?" },
  ],
  next: [{ when: "오늘 10시", what: "새 색인으로 바꾼다" }],
  changes: [{ title: "검색 색인", before: "하루 한 번 만들었다", after: "바뀔 때마다 만든다" }],
  topics: [
    { name: "검색", prs: [11, 12], what: "색인을 바꿨다" },
    { name: "문서", prs: [13], what: "안내를 고쳤다" },
  ],
  decided: [{ what: "색인을 둘로 나눴다", why: "다시 만드는 시간이 짧다" }],
}
const COMMITS: Commits = [
  ["2026-12-12T05:00", "docs: 안내 (#13)"],
  ["2026-12-12T01:00", "Merge pull request #12 from me/b"],
  ["2026-12-12T00:00", "feat: 색인 (#11)"],
  ["2026-12-11T23:50", "Merge pull request #14 from me/c"],
]

describe("머지한 PR 세기", () => {
  test("기록의 범위는 첫 항목의 시각부터 다음 날 06시까지이고 06시 전의 항목은 다음 날이다", () => {
    const item = (time: string) => ({ time, text: "글" })
    assert.deepEqual(recordRange({ date: "2026-12-11", decided: [item("23:40")], handled: [item("01:00"), item("22:10")], ask: [] }), {
      from: seoul("2026-12-11T22:10"),
      to: seoul("2026-12-12T06:00"),
    })
    assert.deepEqual(recordRange({ date: "2026-12-11", decided: [], handled: [], ask: [item("05:59")] }), { from: seoul("2026-12-12T05:59"), to: seoul("2026-12-12T06:00") })
    assert.deepEqual(recordRange({ date: "2026-12-11", decided: [], handled: [], ask: [] }), { from: seoul("2026-12-11T06:00"), to: seoul("2026-12-12T06:00") })
  })

  test("글의 낱말이 아니라 기준 브랜치의 병합 커밋과 squash 커밋을 기록의 시간 안에서만 센다", () => {
    writeRecord("2026-12-11", { handled: ["23:00 #90 머지 완료", "23:10 #91 이 머지됐다", "23:20 막힘"] })
    const lines = runMorning([
      ["2026-12-12T06:00", "Merge pull request #5 from me/late"],
      ["2026-12-12T05:59", "Merge pull request #4 from me/d"],
      ["2026-12-12T03:00", "chore: 버전을 올린다"],
      ["2026-12-12T02:00", "fix: 색인 (#3)"],
      ["2026-12-11T23:00", "Merge pull request #2 from me/b"],
      ["2026-12-11T22:59", "Merge pull request #1 from me/a"],
    ])
    const body = read(reportsOf(lines)[0])
    assert.equal(mergedTile(body), "3")
    assert.deepEqual(mergedText(lines), ["  - 3건: #2, #3, #4", "  - 제목에 PR 번호가 없는 커밋 1건은 PR 인지 알 수 없어 세지 않았다"])
    assert.ok(body.includes("<li>3건: #2, #3, #4</li>"))
    assert.doesNotMatch(body, /머지 완료 기록|막힘 기록/)
  })

  test("날짜가 둘이면 기록마다의 시간만 세고 그 사이에 머지한 PR 은 세지 않는다", () => {
    writeRecord("2026-12-10", { decided: ["22:00 결정"] })
    writeRecord("2026-12-11", { decided: ["22:00 결정"] })
    const lines = runMorning([
      ["2026-12-11T23:00", "a (#3)"],
      ["2026-12-11T12:00", "b (#2)"],
      ["2026-12-10T23:00", "c (#1)"],
    ])
    assert.deepEqual(mergedText(lines), ["  - 2건: #1, #3"])
  })

  test("제목에 번호가 없는 rebase 머지는 머지 큐의 표시로 세고, 커밋도 있는 PR 은 커밋의 시각으로 한 번만 센다", () => {
    writeRecord("2026-12-11", { decided: ["22:00 결정"] })
    inRepo([], () =>
      stateFile(repo, "merged-at").write((dir) => {
        mkdirSync(dir, { recursive: true })
        writeFileSync(join(dir, "7"), "2026-12-11T14:00:00Z\n")
        writeFileSync(join(dir, "8"), "2026-12-11T14:00:00Z\n")
        writeFileSync(join(dir, "9"), "2026-12-11T13:05:00Z\n")
      }),
    )
    const lines = runMorning([
      ["2026-12-11T22:59", "색인을 바꾼다"],
      ["2026-12-11T22:58", "a (#8)"],
      ["2026-12-11T21:59", "b (#9)"],
    ])
    assert.equal(mergedText(lines)[0], "  - 2건: #8, #7")
  })

  test("며칠 전에 머지한 PR 을 그날 밤에 마무리해도 세지 않고, 같은 번호를 다시 적은 뒤 커밋이 있어도 머지한 밤에 센다", () => {
    writeRecord("2026-12-11", { decided: ["22:00 결정"] })
    inRepo([], () =>
      stateFile(repo, "merged-at").write((dir) => {
        mkdirSync(dir, { recursive: true })
        writeFileSync(join(dir, "7"), "2026-12-11T14:30:00Z\n")
      }),
    )
    const lines = runMorning([
      ["2026-12-12T07:00", "fix: 후속 (#8)"],
      ["2026-12-11T23:00", "feat: 색인 (#8)"],
      ["2026-12-01T10:00", "Merge pull request #7 from me/a"],
    ])
    assert.equal(mergedText(lines)[0], "  - 1건: #8")
  })

  test("다른 저장소에서 가져온 옛 커밋과 번호가 같아도 그날 밤에 머지한 PR 을 센다", () => {
    writeRecord("2026-12-11", { decided: ["22:00 결정"] })
    const lines = runMorning([
      ["2026-12-12T01:00", "Merge pull request #9 from me/b"],
      ["2026-12-11T23:00", "feat: 색인 (#8)"],
      ["2024-03-02T10:00", "Merge pull request #9 from old/b"],
      ["2024-03-01T10:00", "feat: 옛 기능 (#8)"],
    ])
    assert.equal(mergedText(lines)[0], "  - 2건: #8, #9")
  })

  test("번호 있는 머지와 번호 없는 커밋이 섞이면 세지 않은 수를 숫자 카드에 적고 좋음 색을 쓰지 않는다", () => {
    writeRecord("2026-12-11", { decided: ["22:00 결정"] })
    const [report] = reportsOf(
      runMorning([
        ["2026-12-12T01:00", "색인을 바꾼다"],
        ["2026-12-11T23:00", "feat: 색인 (#8)"],
      ]),
    )
    assert.ok(read(report).includes('<div class="tile"><b>1</b><span>머지한 PR. 번호 없는 커밋 1건은 세지 않음</span></div>'))
  })

  test("기준 브랜치를 받지 못했거나 번호 없는 커밋만 있으면 0 이 아니라 확인하지 못함으로 둔다", () => {
    writeRecord("2026-12-10", { decided: ["22:00 결정"] })
    const offline = runMorning(null)
    assert.equal(mergedTile(read(reportsOf(offline)[0])), "확인하지 못함")
    assert.match(mergedText(offline)[0], /^ {2}- 확인하지 못함 \(.*연결하지 못했다\)$/)
    writeRecord("2026-12-11", { decided: ["22:00 결정"] })
    const rebased = runMorning([["2026-12-12T01:00", "색인을 바꾼다"]])
    assert.equal(mergedTile(read(reportsOf(rebased)[0])), "확인하지 못함")
  })

  test("그 시간에 커밋이 없으면 0 건이다", () => {
    writeRecord("2026-12-11", { decided: ["22:00 결정"] })
    const lines = runMorning([])
    assert.equal(mergedTile(read(reportsOf(lines)[0])), "0")
    assert.deepEqual(mergedText(lines), ["  - 없음"])
  })
})

describe("핵심을 넣어 다시 그리기", () => {
  function reported(): string {
    writeRecord("2026-12-11", { decided: ["22:00 색인을 나눴다"], handled: ["22:10 <b>검사</b> & 다시"], ask: ["23:00 배포 시각을 정할까요?"] })
    const [report] = reportsOf(runMorning(COMMITS))
    return report
  }

  test("기록이 휴지통으로 간 뒤에도 같은 경로에 정한 차례로 그리고 전체 기록은 접어 둔다", async () => {
    const report = reported()
    assert.deepEqual(readdirSync(join(repo, ".orch", "night-log")), [])
    const r = await brief(FULL)
    assert.equal(r.code, 0, r.stdout + r.stderr)
    assert.ok(r.stdout.startsWith(`NIGHT-BRIEF ${report}. 다음: `), r.stdout)
    const body = read(report)
    const shown = body.slice(body.indexOf("<main>"))
    const order = ['class="lead"', 'class="tiles"', "<h2>물은 것<", "<h2>앞으로 일어날 일<", "<h2>달라진 것<", "<h2>머지한 PR<", "<h2>대신 정한 것<", "<h2>전체 기록<"].map((mark) =>
      shown.indexOf(mark),
    )
    assert.ok(
      order.every((at, n) => at > (order[n - 1] ?? 0)),
      order.join(),
    )
    assert.ok(shown.includes('<div class="tile warn"><b>3</b><span>느린 검사</span></div>'))
    assert.deepEqual(
      [...shown.matchAll(/<span class="chip \w">(.*?)<\/span>/g)].map((m) => m[1]),
      ["정해 주세요", "끝남", "할 일 없음"],
    )
    assert.ok(shown.includes('<div class="old"><small>전에는</small>하루 한 번 만들었다</div><div class="new"><small>이제는</small>바뀔 때마다 만든다</div>'))
    assert.ok(shown.indexOf("22:10 &lt;b&gt;검사&lt;/b&gt; &amp; 다시") > order[7])
    assert.doesNotMatch(shown, /<details open/)
  })

  test("주제의 건수는 번호로 세고 빠진 PR 은 그 밖으로 묶는다", async () => {
    const report = reported()
    await brief(FULL)
    const rows = [...read(report).matchAll(/<div class="name">(.*?)<\/div><div class="track"><span class="fill" style="width:(\d+)px"><\/span>(\d+건)<\/div><div class="what">(.*?)<\/div>/g)].map(
      (m) => m.slice(1),
    )
    assert.deepEqual(rows, [
      ["검색", "104", "2건", "색인을 바꿨다"],
      ["문서", "52", "1건", "안내를 고쳤다"],
      ["그 밖", "52", "1건", "#14"],
    ])
  })

  test("두 번 부르면 앞의 핵심을 남기지 않고 바꾸며, 빈 칸의 절은 그리지 않는다", async () => {
    const report = reported()
    const first = read(report)
    await brief(FULL)
    const r = await brief({ lead: "둘째 결론이다.", asks: [], next: [] })
    assert.equal(r.code, 0, r.stdout)
    const body = read(report)
    assert.ok(body.includes('<p class="lead">둘째 결론이다.</p>'))
    assert.deepEqual(
      [...body.matchAll(/<h2>(.*?)<\/h2>/g)].map((m) => m[1]),
      ["전체 기록"],
    )
    await brief({})
    assert.equal(read(report), first)
  })

  test("글에 든 <, & 는 어느 칸에서도 태그가 되지 않는다", async () => {
    const report = reported()
    const bad = "<img src=x> & </div>"
    const r = await brief({
      lead: bad,
      tiles: [{ value: bad, label: bad }],
      asks: [{ state: "decide", text: bad, result: bad }],
      next: [{ when: bad, what: bad }],
      changes: [{ title: bad, before: bad, after: bad }],
      topics: [{ name: bad, prs: [11], what: bad }],
      decided: [{ what: bad, why: bad }],
    })
    assert.equal(r.code, 0, r.stdout)
    const body = read(report)
    assert.ok(!body.includes("<img"))
    assert.equal(body.split("&lt;img src=x&gt; &amp; &lt;/div&gt;").length - 1, 14)
  })

  test("머지 목록에 없는 번호, 두 번 나온 번호, 틀린 칸은 이유를 모두 내고 보고서를 그대로 둔다", async () => {
    const report = reported()
    await brief(FULL)
    const before = read(report)
    const r = await brief({
      leed: "잘못 적은 칸",
      tiles: [{ value: 1, label: "하나" }, { value: 2, label: "둘" }, { value: 3 }],
      asks: [{ state: "later", text: "질문" }],
      topics: [
        { name: "가", prs: [11, 99], what: "설명" },
        { name: "나", prs: [11], what: "설명" },
        { name: "다", prs: [], what: "설명" },
      ],
    })
    assert.equal(r.code, 1)
    const reasons = r.stdout.trimEnd().split("\n")
    assert.ok(reasons.every((line) => line.startsWith("NIGHT-BRIEF-REFUSED ")))
    for (const part of [/leed 는 모르는 칸/, /tiles\[2\]\.label/, /tiles 는 2개까지/, /asks\[0\]\.state/, /#99 는 머지한 PR 목록에 없다/, /#11 가 두 번/, /topics\[2\]\.prs/])
      assert.match(r.stdout, part)
    assert.equal(reasons.length, 7, r.stdout)
    assert.equal(read(report), before)
  })

  test("머지한 PR 을 다시 읽어도 확인하지 못하면 주제를 받지 않고, 나머지 핵심은 받는다. 읽으면 자료에 남긴다", async () => {
    writeRecord("2026-12-11", { decided: ["22:00 결정"] })
    const [report] = reportsOf(runMorning(null))
    const refused = await brief(FULL, [], reportCheck, null)
    assert.equal(refused.code, 1)
    assert.match(refused.stdout, /topics 를 뺀다/)
    const { topics: _, ...rest } = FULL
    assert.equal((await brief({ ...rest, lead: null }, [], reportCheck, null)).code, 0)
    assert.equal(mergedTile(read(report)), "확인하지 못함")
    const reread = await brief(rest, [], reportCheck, COMMITS)
    assert.equal(mergedTile(read(report)), "4")
    assert.deepEqual(mergedText(reread.stdout.split("\n")), ["  - 4건: #14, #11, #12, #13"], "topics 에 쓸 번호를 알린다")
    const drawn = await brief(FULL, [], reportCheck, null)
    assert.equal(drawn.code, 0)
    assert.equal(drawn.stdout.trimEnd().split("\n").length, 1, "이미 아는 번호는 다시 내지 않는다")
  })

  test("깨진 JSON, 보고한 적 없는 저장소, 자료가 없는 보고서는 거절하고 --file 이 없으면 사용법 오류다", async () => {
    assert.match((await brief(FULL)).stdout, /^NIGHT-BRIEF-REFUSED 보고한 보고서가 없다/)
    const report = reported()
    const before = read(report)
    const broken = await brief("{ 깨짐")
    assert.equal(broken.code, 1)
    assert.match(broken.stdout, /^NIGHT-BRIEF-REFUSED JSON 을 읽지 못했다/)
    assert.match((await brief(FULL, ["--report", join(sandbox, "other.html")])).stdout, /다시 그릴 자료를 읽지 못했다/)
    assert.equal((await brief(FULL, ["--text", "글"])).code, 2)
    assert.equal(read(report), before)
    const env = { HOME: home, ORCH_MACHINE_CONFIG: join(home, "machine.json") }
    const call = (args: string[]) => inProcess(() => main([...args, "--repo", repo]), { cwd: sandbox, env, runner: (argv, opts) => gitWith([])(argv, opts) })
    assert.equal((await call(["brief"])).code, 2)
    assert.equal((await call(["check", "--file", "x"])).code, 2)
  })

  test("구조 검사에 걸리면 실패를 알리고 있던 보고서를 남긴다", async () => {
    const report = reported()
    const before = read(report)
    const r = await brief(FULL, [], () => ({ status: 1, stdout: "3: tag: 깨졌다\n" }))
    assert.equal(r.code, 1)
    assert.match(r.stdout, /^NIGHT-BRIEF-FAIL 3: tag: 깨졌다/)
    assert.equal(read(report), before)
    assert.ok(readdirSync(join(report, "..")).every((name) => !name.startsWith(".report-")))
  })

  test("끊긴 아침 처리를 다시 돌려도 처음 만든 자료로 보고하고, 핵심을 넣은 보고서를 덮지 않는다", async () => {
    writeRecord("2026-12-11", { decided: ["22:00 결정"], ask: ["23:00 배포할까요?"] })
    const cut = (at: "report" | "decision") => (kind: "report" | "decision") => {
      if (kind === at) throw new Error("끊김")
    }
    assert.throws(() => runMorning(COMMITS, cut("report")), /끊김/)
    // 보고 뒤 질문을 올리다 다시 끊긴다. 그사이 기준 브랜치를 읽지 못해도 처음 센 수가 남는다
    const lines: string[] = []
    assert.throws(() => inRepo(null, () => morning(repo, { now: MORNING, trash: join(sandbox, "trash"), out: (line) => lines.push(line), afterWrite: cut("decision"), knowledge: false })), /끊김/)
    const [report] = reportsOf(lines)
    assert.equal(mergedTile(read(report)), "4")
    assert.deepEqual(mergedText(lines), ["  - 4건: #14, #11, #12, #13"])
    assert.equal((await brief(FULL)).code, 0)
    const drawn = read(report)
    assert.deepEqual(reportsOf(runMorning(COMMITS)), [])
    assert.equal(read(report), drawn)
    assert.equal((await brief({ lead: "다시 고른 결론이다." })).code, 0)
    assert.ok(read(report).includes("다시 고른 결론이다."))
  })

  test("보고서가 둘이면 마지막 것을 고치고 --report 로 앞의 것을 고른다", async () => {
    writeRecord("2026-12-10", { decided: ["22:00 앞 결정"] })
    const [first] = reportsOf(runMorning([]))
    writeRecord("2026-12-11", { decided: ["22:00 뒤 결정"] })
    const [second] = reportsOf(runMorning([]))
    assert.equal(inRepo([], () => readProgress(repo)).lastReport, second)
    await brief({ lead: "뒤 결론이다." })
    await brief({ lead: "앞 결론이다." }, ["--report", first])
    assert.ok(read(first).includes("앞 결론이다.") && read(first).includes("앞 결정"))
    assert.ok(read(second).includes("뒤 결론이다.") && !read(second).includes("앞 결론이다."))
  })

  test("HTML 을 만들지 못해 마크다운으로 보고한 뒤에도 핵심을 넣어 HTML 을 만든다", async () => {
    writeRecord("2026-12-11", { decided: ["22:00 결정"] })
    const lines: string[] = []
    withReportCheck(
      () => ({ status: null, stdout: "" }),
      () =>
        withGitTop(
          (cwd) => repoTop(cwd) ?? "",
          () => withRun(gitWith([]), () => morning(repo, { now: MORNING, trash: join(sandbox, "trash"), out: (line) => lines.push(line), knowledge: false })),
        ),
    )
    const [report] = reportsOf(lines)
    assert.match(report, /\.md$/)
    const r = await brief({ lead: "결론이다." })
    assert.equal(r.code, 0, r.stdout)
    assert.ok(existsSync(report.replace(/\.md$/, ".html")))
  })
})

test("핵심의 빠진 칸은 비어 있는 것으로 읽고 카드의 색을 빼면 보통이다", () => {
  const got = parseBrief({ tiles: [{ value: "1", label: "하나" }] }, { prs: [], unnumbered: 0 })
  assert.ok(got.ok)
  assert.equal(got.brief.tiles[0].tone, "plain")
  assert.deepEqual([got.brief.lead, got.brief.asks, got.brief.topics], ["", [], []])
})
