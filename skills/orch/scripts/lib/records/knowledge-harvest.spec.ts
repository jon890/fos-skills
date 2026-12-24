// 요청 닫기와 세션 마무리의 지식 후보 읽기, from-workers/knowledge 지식 파일 거두기, 압축 기록(lib/records/knowledge-harvest.ts)을 본다. 프로세스를 띄우지 않는다.
// 보드와 후보 파일은 임시 저장소의 .orch 에 실제로 쓰고, git 최상위는 withGitTop 이 답한다.

import assert from "node:assert/strict"
import fs, { existsSync, mkdirSync, readFileSync, statSync, symlinkSync, unlinkSync, utimesSync, writeFileSync } from "node:fs"
import { syncBuiltinESMExports } from "node:module"
import { dirname, join } from "node:path"
import { afterEach, beforeEach, describe, type TestContext } from "node:test"
import { test } from "../../../tests/helpers/repo-path-test.ts"
import { tempDir } from "../../../../../modules/testkit/temp.ts"
import { withGitTop } from "../../../../../modules/work-board/path.ts"
import { render } from "../../core/knowledge.ts"
import { real } from "../fs.ts"
import {
  chosenLines,
  compactMarkFile,
  harvestKeep,
  harvestRecordFile,
  markKnowledgeMoved,
  readCompactMark,
  requestWorkerLines,
  todayKnowledge,
  unmovedKnowledgeFiles,
  writeCompactMark,
} from "./knowledge-harvest.ts"
import { nightDate } from "./night-log.ts"
import { localDate } from "./study.ts"

const KEYS = ["ORCH_DIR", "GIT_CEILING_DIRECTORIES"] as const
const saved = Object.fromEntries(KEYS.map((key) => [key, process.env[key]]))
let repo: string

function write(file: string, value: unknown): void {
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, typeof value === "string" ? value : JSON.stringify(value))
}

function candidate(id: string, topic: string, status: string, facts: { date: string; fact: string; from: string; source?: string }[]): void {
  write(
    join(repo, ".orch", "knowledge", `${id}.md`),
    render(
      { 종류: "새 사실", 층: "team", 주제: topic, 상태: status, "적은 날": facts[0].date },
      facts.map((f) => ({ ...f, source: f.source ?? "" })),
    ),
  )
}

function board(workers: Record<string, unknown>[]): void {
  write(join(repo, ".orch", "board.json"), { items: [{ id: "req-1", title: "요청", status: "doing", workers }] })
}

const inRepo = <T>(fn: () => T): T => withGitTop(() => repo, fn)

beforeEach(() => {
  repo = real(tempDir("knowledge-harvest-"))
  process.env.GIT_CEILING_DIRECTORIES = dirname(repo)
  delete process.env.ORCH_DIR
})

afterEach(() => {
  for (const key of KEYS) {
    if (saved[key] === undefined) delete process.env[key]
    else process.env[key] = saved[key]
  }
})

describe("요청 worker 후보 읽기", () => {
  test("보드 항목의 worker 가 일한 기간에 적은 후보만 돌려준다", () => {
    board([{ role: "impl", worktree: "wt-a", at: "2026-12-10T10:00:00", endedAt: "2026-12-12T10:00:00", status: "done", dispatch: null, branch: null, pr: null }])
    candidate("2026-12-11-aaaaaaaa", "안쪽", "후보", [{ date: "2026-12-11", fact: "기간 안", from: "worker wt-a", source: "s" }])
    candidate("2026-12-01-bbbbbbbb", "바깥", "후보", [{ date: "2026-12-01", fact: "기간 밖", from: "worker wt-a", source: "s" }])
    candidate("2026-12-11-cccccccc", "남", "후보", [{ date: "2026-12-11", fact: "다른 worker", from: "worker wt-b", source: "s" }])
    const got = inRepo(() => requestWorkerLines(repo, "req-1", new Date("2026-12-14T10:00:00")))
    assert.deepEqual(got, [{ id: "2026-12-11-aaaaaaaa", line: "안쪽: 기간 안 (2026-12-11-aaaaaaaa)" }])
  })

  test("끝나지 않은 worker 는 지금까지를 기간으로 본다", () => {
    board([{ role: "impl", worktree: "wt-a", at: "2026-12-10T10:00:00", endedAt: null, status: "working", dispatch: null, branch: null, pr: null }])
    candidate("2026-12-14-aaaaaaaa", "오늘", "보류", [{ date: "2026-12-14", fact: "오늘 적음", from: "worker wt-a" }])
    const got = inRepo(() => requestWorkerLines(repo, "req-1", new Date("2026-12-14T10:00:00")))
    assert.deepEqual(got, [{ id: "2026-12-14-aaaaaaaa", line: "오늘: 오늘 적음 (2026-12-14-aaaaaaaa) (출처 없음)" }])
  })

  test("보드 파일이 없으면 빈 목록이다", () => {
    candidate("2026-12-11-aaaaaaaa", "안쪽", "후보", [{ date: "2026-12-11", fact: "기간 안", from: "worker wt-a", source: "s" }])
    assert.deepEqual(
      inRepo(() => requestWorkerLines(repo, "req-1", new Date())),
      [],
    )
  })

  test("at 이 날짜가 아닌 worker 줄은 뺀다", () => {
    board([{ role: "impl", worktree: "wt-a", at: "날짜 아님", endedAt: null, status: "working" }])
    candidate("2026-12-11-aaaaaaaa", "안쪽", "후보", [{ date: "2026-12-11", fact: "기간 안", from: "worker wt-a", source: "s" }])
    assert.deepEqual(
      inRepo(() => requestWorkerLines(repo, "req-1", new Date("2026-12-14T10:00:00"))),
      [],
    )
  })
})

describe("코디네이터가 고른 후보 읽기", () => {
  test("있는 후보는 줄을 돌려주고, 없는 id 와 뺀 id 는 그 id 로 실패다", () => {
    candidate("2026-12-11-aaaaaaaa", "있음", "후보", [{ date: "2026-12-11", fact: "사실", from: "코디네이터", source: "s" }])
    candidate("2026-12-11-bbbbbbbb", "뺌", "뺌: 일반 지식", [{ date: "2026-12-11", fact: "사실", from: "코디네이터", source: "s" }])
    assert.deepEqual(
      inRepo(() => chosenLines(repo, ["2026-12-11-aaaaaaaa"])),
      { ok: true, lines: [{ id: "2026-12-11-aaaaaaaa", line: "있음: 사실 (2026-12-11-aaaaaaaa)" }] },
    )
    assert.deepEqual(
      inRepo(() => chosenLines(repo, ["2026-12-11-aaaaaaaa", "none-id"])),
      { ok: false, id: "none-id" },
    )
    assert.deepEqual(
      inRepo(() => chosenLines(repo, ["2026-12-11-bbbbbbbb"])),
      { ok: false, id: "2026-12-11-bbbbbbbb" },
    )
  })
})

describe("세션 마무리의 오늘 후보", () => {
  test("한국 시간 06시 경계 앞이면 전날 줄도 세고, 경계 뒤면 이 머신의 날과 06시 경계의 날만 센다", () => {
    candidate("2026-12-13-aaaaaaaa", "전날", "후보", [{ date: "2026-12-13", fact: "전날 사실", from: "코디네이터", source: "s" }])
    candidate("2026-12-14-bbbbbbbb", "오늘", "보류", [{ date: "2026-12-14", fact: "오늘 사실", from: "worker wt" }])
    candidate("2026-12-01-cccccccc", "옛날", "후보", [{ date: "2026-12-01", fact: "옛 사실", from: "코디네이터", source: "s" }])
    const expected = (now: Date) => {
      const dates = new Set([nightDate(now), localDate(now)])
      return [
        { id: "2026-12-13-aaaaaaaa", topic: "전날", status: "후보", date: "2026-12-13" },
        { id: "2026-12-14-bbbbbbbb", topic: "오늘", status: "보류", date: "2026-12-14" },
      ]
        .filter((one) => dates.has(one.date))
        .map(({ date: _date, ...rest }) => rest)
    }
    const early = new Date("2026-12-14T05:00:00+09:00")
    assert.equal(nightDate(early), "2026-12-13")
    const earlyGot = inRepo(() => todayKnowledge(repo, early))
    assert.deepEqual(earlyGot, expected(early))
    assert.ok(earlyGot.some((one) => one.id === "2026-12-13-aaaaaaaa"))
    const late = new Date("2026-12-14T12:00:00+09:00")
    assert.equal(nightDate(late), "2026-12-14")
    const lateGot = inRepo(() => todayKnowledge(repo, late))
    assert.deepEqual(lateGot, expected(late))
    assert.ok(lateGot.some((one) => one.id === "2026-12-14-bbbbbbbb"))
  })
})

describe("from-workers/knowledge 지식 파일 거두기", () => {
  const root = () => join(repo, ".orch")
  const filesDir = () => join(root(), "from-workers", "knowledge")
  const file = (rel: string, text: string) => write(join(filesDir(), rel), text)

  test("하위 폴더까지 옮기지 않은 파일을 보이고, 점으로 시작하는 파일과 심볼릭 링크는 뺀다", () => {
    file("b.md", "둘")
    file("a.md", "하나")
    file("sub/c.txt", "셋")
    file(".hidden.md", "숨김")
    symlinkSync(join(filesDir(), "a.md"), join(filesDir(), "link.md"))
    const got = inRepo(() => unmovedKnowledgeFiles(root()))
    assert.deepEqual(got, [join(filesDir(), "a.md"), join(filesDir(), "b.md"), join(filesDir(), "sub", "c.txt")])
  })

  // 이름을 읽은 뒤 내용을 읽기 전에 다른 세션이 지운 때다. 다른 세션이 끼어드는 자리를 fs 함수에 끼워 만든다
  const vanishAt = (t: TestContext, name: "lstatSync" | "readFileSync", target: string) => {
    const real = fs[name] as (path: string, ...rest: unknown[]) => unknown
    t.mock.method(fs, name, ((path: string, ...rest: unknown[]) => {
      if (path === target && existsSync(target)) unlinkSync(target)
      return real(path, ...rest)
    }) as never)
    syncBuiltinESMExports()
  }
  const restore = (t: TestContext) => {
    t.mock.restoreAll()
    syncBuiltinESMExports()
  }

  test("목록을 읽는 사이 사라진 파일은 건너뛰고 남은 파일과 정리가 남길 이름을 그대로 준다", (t) => {
    t.after(() => restore(t))
    for (const name of ["lstatSync", "readFileSync"] as const) {
      file("a.md", "하나")
      file("b.md", "둘")
      vanishAt(t, name, join(filesDir(), "a.md"))
      assert.deepEqual(
        inRepo(() => unmovedKnowledgeFiles(root())),
        [join(filesDir(), "b.md")],
        name,
      )
      restore(t)
      file("a.md", "하나")
      vanishAt(t, name, join(filesDir(), "a.md"))
      assert.deepEqual(
        inRepo(() => harvestKeep(root())),
        { keep: new Set(["knowledge"]), warning: null },
        name,
      )
      restore(t)
    }
  })

  test("사라진 것이 아닌 읽기 오류는 그대로 던진다", (t) => {
    t.after(() => restore(t))
    file("a.md", "하나")
    const real = fs.readFileSync as (path: string, ...rest: unknown[]) => unknown
    t.mock.method(fs, "readFileSync", ((path: string, ...rest: unknown[]) => {
      if (path === join(filesDir(), "a.md")) throw Object.assign(new Error("EACCES: 권한이 없다"), { code: "EACCES" })
      return real(path, ...rest)
    }) as never)
    syncBuiltinESMExports()
    assert.throws(() => inRepo(() => unmovedKnowledgeFiles(root())), /EACCES/)
  })

  test("옮김을 적기 직전에 파일이 사라지면 기록을 만들지 않고 파일이 없다고 거절한다", (t) => {
    t.after(() => restore(t))
    file("a.md", "하나")
    const target = join(filesDir(), "a.md")
    vanishAt(t, "readFileSync", target)
    const got = inRepo(() => markKnowledgeMoved(repo, target, { ids: [], none: "이유" }))
    assert.match(!got.ok ? got.reason : "", /^파일이 없다: /)
    assert.equal(existsSync(String(harvestRecordFile(root()))), false)
  })

  test("후보 id 로 옮김을 표시하면 그 파일이 빠지고 파일 바이트와 수정 시각은 그대로다", () => {
    candidate("2026-12-14-aaaaaaaa", "배포", "후보", [{ date: "2026-12-14", fact: "사실", from: "main", source: "s" }])
    file("a.md", "배포 절차 메모")
    const target = join(filesDir(), "a.md")
    const before = { bytes: readFileSync(target), mtime: statSync(target).mtimeMs }
    const got = inRepo(() => markKnowledgeMoved(repo, target, { ids: ["2026-12-14-aaaaaaaa"], none: null, now: new Date("2026-12-14T10:00:00Z") }))
    assert.equal(got.ok, true)
    assert.equal(got.ok && got.rel, "a.md")
    assert.deepEqual(readFileSync(target), before.bytes)
    assert.equal(statSync(target).mtimeMs, before.mtime)
    assert.deepEqual(
      inRepo(() => unmovedKnowledgeFiles(root())),
      [],
    )
    const record = JSON.parse(readFileSync(String(harvestRecordFile(root())), "utf8"))
    assert.deepEqual(record.files["a.md"].ids, ["2026-12-14-aaaaaaaa"])
    assert.equal(record.files["a.md"].none, null)
  })

  test("옮긴 뒤 내용이 바뀌면 다시 옮기지 않은 파일이 된다", () => {
    file("a.md", "처음")
    const target = join(filesDir(), "a.md")
    inRepo(() => markKnowledgeMoved(repo, target, { ids: [], none: "이미 맥락 문서에 있다" }))
    assert.deepEqual(
      inRepo(() => unmovedKnowledgeFiles(root())),
      [],
    )
    file("a.md", "바뀐 내용")
    assert.deepEqual(
      inRepo(() => unmovedKnowledgeFiles(root())),
      [target],
    )
  })

  test("옮길 것 없음 이유로 표시하면 이유가 기록에 남는다", () => {
    file("sub/a.md", "메모")
    const got = inRepo(() => markKnowledgeMoved(repo, "sub/a.md", { ids: [], none: "일반 기술이라 공부 후보로 적었다", cwd: filesDir() }))
    assert.equal(got.ok && got.rel, "sub/a.md")
    const record = JSON.parse(readFileSync(String(harvestRecordFile(root())), "utf8"))
    assert.equal(record.files["sub/a.md"].none, "일반 기술이라 공부 후보로 적었다")
  })

  test("없는 후보 id, 폴더 밖 파일, 점으로 시작하는 파일은 기록을 만들지 않고 거절한다", () => {
    file("a.md", "메모")
    file(".draft.md", "초안")
    write(join(repo, "outside.md"), "밖")
    const target = join(filesDir(), "a.md")
    const missing = inRepo(() => markKnowledgeMoved(repo, target, { ids: ["2026-12-14-zzzzzzzz"], none: null }))
    assert.equal(missing.ok, false)
    assert.match(!missing.ok ? missing.reason : "", /없는 후보 id 다: 2026-12-14-zzzzzzzz/)
    const outside = inRepo(() => markKnowledgeMoved(repo, join(repo, "outside.md"), { ids: [], none: "이유" }))
    assert.match(!outside.ok ? outside.reason : "", /밖의 파일이다/)
    const hidden = inRepo(() => markKnowledgeMoved(repo, join(filesDir(), ".draft.md"), { ids: [], none: "이유" }))
    assert.match(!hidden.ok ? hidden.reason : "", /점으로 시작하는 이름/)
    assert.equal(existsSync(String(harvestRecordFile(root()))), false)
  })

  test("깨진 옮김 기록은 목록에서 예외이고 표시는 기록을 고치지 않고 거절한다", () => {
    file("a.md", "메모")
    write(String(harvestRecordFile(root())), "{깨짐")
    assert.throws(() => inRepo(() => unmovedKnowledgeFiles(root())))
    const got = inRepo(() => markKnowledgeMoved(repo, join(filesDir(), "a.md"), { ids: [], none: "이유" }))
    assert.match(!got.ok ? got.reason : "", /옮김 기록을 읽지 못해 고치지 않았다/)
    assert.equal(readFileSync(String(harvestRecordFile(root())), "utf8"), "{깨짐")
  })

  test("정리가 남길 이름은 옮기지 않은 파일이 있으면 knowledge, 모두 옮겼으면 빈 집합, 기록이 깨졌으면 빈 집합과 경고다", () => {
    assert.deepEqual(
      inRepo(() => harvestKeep(root())),
      { keep: new Set(), warning: null },
    )
    file("a.md", "메모")
    assert.deepEqual(
      inRepo(() => harvestKeep(root())),
      { keep: new Set(["knowledge"]), warning: null },
    )
    inRepo(() => markKnowledgeMoved(repo, join(filesDir(), "a.md"), { ids: [], none: "이유" }))
    assert.deepEqual(
      inRepo(() => harvestKeep(root())),
      { keep: new Set(), warning: null },
    )
    write(String(harvestRecordFile(root())), "[]")
    const broken = inRepo(() => harvestKeep(root()))
    assert.deepEqual(broken.keep, new Set())
    assert.match(broken.warning ?? "", /옮김 기록을 읽지 못해/)
  })
})

describe("압축 기록", () => {
  test("세션 id 의 기록에 대화 기록 경로, 크기, trigger 를 쓰고 같은 id 로 읽는다", () => {
    const file = inRepo(() => String(writeCompactMark(repo, { sessionId: "sess-1", transcriptPath: "/t/s.jsonl", trigger: "manual", size: 42 }, new Date("2026-12-14T10:00:00Z"))))
    assert.equal(file, join(repo, ".orch", "state", "compact", "sess-1.json"))
    const got = inRepo(() => readCompactMark(repo, "sess-1"))
    assert.deepEqual(got, { version: 1, session_id: "sess-1", transcript_path: "/t/s.jsonl", trigger: "manual", size: 42, at: "2026-12-14T10:00:00.000Z" })
  })

  test("영문, 숫자, -, _ 밖의 글자가 든 세션 id 는 쓰지도 읽지도 않는다", () => {
    assert.equal(
      inRepo(() => writeCompactMark(repo, { sessionId: "../x", transcriptPath: "/t", trigger: null, size: null })),
      null,
    )
    assert.equal(compactMarkFile(repo, "a/b"), null)
    assert.equal(
      inRepo(() => readCompactMark(repo, "../x")),
      null,
    )
    assert.equal(existsSync(join(repo, ".orch", "state", "x.json")), false)
  })

  test("쓸 때 수정 시각이 7일 지난 다른 세션의 기록을 지운다", () => {
    const now = new Date("2026-12-14T10:00:00Z")
    const old = join(repo, ".orch", "state", "compact", "old.json")
    const fresh = join(repo, ".orch", "state", "compact", "fresh.json")
    write(old, "{}")
    write(fresh, "{}")
    utimesSync(old, new Date(now.getTime() - 8 * 86_400_000), new Date(now.getTime() - 8 * 86_400_000))
    utimesSync(fresh, new Date(now.getTime() - 86_400_000), new Date(now.getTime() - 86_400_000))
    inRepo(() => String(writeCompactMark(repo, { sessionId: "new", transcriptPath: "/t", trigger: "auto", size: 1 }, now)))
    assert.equal(existsSync(old), false)
    assert.equal(existsSync(fresh), true)
  })
})
