import assert from "node:assert/strict"
import type { TestContext } from "node:test"
import { test as repoTest } from "../../../tests/helpers/repo-path-test.ts"
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { tmpdir } from "node:os"
import { expireBoardHistory, transact, type Item } from "../../../../../modules/work-board/store.ts"
import { currentRunner, withRun } from "../proc.ts"
import { boardKey } from "../advance/step-ready.ts"
import { FOLDER_MARK } from "../work-folder.ts"
import { withGitTop } from "../../../../../modules/work-board/path.ts"
import { applyAdd, emptyFile } from "../../core/approvals.ts"
import { newRecord } from "../coordinator/requests.ts"
import { saveText } from "../fs.ts"
import { stateFile } from "../state-layout.ts"
import { expireLocalHistory, retentionTimer } from "./retention.ts"

const stamp = "2027-01-01T13:22:11.789+09:00"
const due = Date.parse(stamp) + 86400000
const card = (id: string, fields: Record<string, unknown> = {}): Item => ({ id, title: "완료 카드", status: "done", completedAt: stamp, ...fields })

const registered = new WeakMap<TestContext, string[]>()

function test(name: string, body: (t: TestContext) => void) {
  return repoTest(name, (t) => {
    const fallback = currentRunner()
    const roots: string[] = []
    registered.set(t, roots)
    return withRun(
      (args, opts) =>
        args[1] === "repo" && args[2] === "list"
          ? { code: 0, stdout: JSON.stringify({ ok: true, result: { repos: roots.map((path) => ({ path, kind: "git" })) } }), stderr: "", timedOut: false }
          : fallback(args, opts),
      () => body(t),
    )
  })
}

function fixture(t: TestContext, folder = ".orch") {
  const repo = realpathSync(mkdtempSync(join(tmpdir(), "board-keep-")))
  t.after(() => rmSync(repo, { recursive: true, force: true }))
  mkdirSync(join(repo, ".git"))
  registered.get(t)!.push(repo)
  mkdirSync(join(repo, folder))
  if (folder === ".foreman") {
    mkdirSync(dirname(join(repo, folder, FOLDER_MARK)), { recursive: true })
    writeFileSync(join(repo, folder, FOLDER_MARK), "{}")
  }
  const file = join(repo, folder, "board.json")
  const backup = file + ".bak"
  const put = (items: Item[], target = file) => writeFileSync(target, JSON.stringify({ items, untouched: { label: "남김" } }))
  const ids = (target = file) => JSON.parse(readFileSync(target, "utf8")).items.map((item: Item) => item.id)
  const expire = (at = due) => expireLocalHistory(repo, at, () => true)
  return { repo, file, backup, put, ids, expire }
}

test("완료 뒤 24시간 직전에는 예약하고 정확히 경계에 도달하면 보드와 복구 사본에서 완료 카드만 정리한다", (t) => {
  const { repo, file, backup, put, ids } = fixture(t)
  const active = card("진행", { status: "doing" })
  put([active, card("완료")])
  put([active, card("완료"), card("사본만")], backup)
  const messages: string[] = []
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: due - 1 })
  withGitTop(
    () => repo,
    () => {
      const timer = retentionTimer(
        repo,
        () => true,
        (m) => messages.push(m),
      )
      try {
        timer.check()
        assert.deepEqual(ids(), ["진행", "완료"])
        assert.deepEqual(ids(backup), ["진행", "완료", "사본만"])
        t.mock.timers.tick(1)
        assert.deepEqual(messages, [])
        assert.deepEqual(ids(), ["진행"])
        assert.deepEqual(ids(backup), ["진행"])
        assert.equal(JSON.parse(readFileSync(file, "utf8")).untouched.label, "남김")
        assert.equal(Date.parse(JSON.parse(readFileSync(file, "utf8")).updatedAt), due)
      } finally {
        timer.stop()
      }
    },
  )
})

test("실제 보드 저장은 밀리초 단위로 완료를 기록하고 추정 시각과 재개된 카드는 제외한다", (t) => {
  const { file, put, expire, ids } = fixture(t)
  put([card("신규", { status: "doing", completedAt: undefined }), card("옛 기록", { completedAt: undefined, stepAt: stamp }), card("재개")])
  const now = () => new Date(Date.parse(stamp))
  const result = transact(
    file,
    () => [
      { kind: "set", id: "신규", status: "done", fields: { title: "완료", progress: "1/1" } },
      { kind: "set", id: "재개", status: "doing", fields: { title: "재개", progress: "0/1" } },
    ],
    { now },
  )
  assert.ok(result.ok && result.saved, JSON.stringify(result))
  assert.equal(expire(due - 1), due)
  assert.deepEqual(ids(), ["신규", "옛 기록", "재개"])
  expire()
  assert.deepEqual(ids(), ["옛 기록", "재개"])
})

test("작업자, 승인 거절, 요청, 인계, 자동 복구와 통계의 근거 및 시각 미확인은 남긴다", (t) => {
  const { put, expire, ids } = fixture(t)
  const keep = [
    card("작업자", { workers: [{ status: "done" }] }),
    card("현역", { worktree: "작업 중" }),
    card("승인", { "approval-decline-handled": [] }),
    card("복구", { "auto-undo": {} }),
    card("인계", { handoff: "h" }),
    card("req-x-9"),
    card("test-speed-slow"),
    card("이슈", { issue: "연결" }),
    card("불명", { completedAt: "2026-02-30T01:00:00Z" }),
    card("미완료", { details: [{ text: "1. 단계", done: false }] }),
    card("알수없는칸", { later: 1 }),
    card("대기", { status: "wait" }),
    card("결정", { status: "decide" }),
  ]
  put([...keep, card("만료")])
  expire()
  assert.deepEqual(
    ids(),
    keep.map((item) => item.id),
  )
})

test("별도 승인과 이슈, 아침 정리의 사본을 보존하고 기록 자체는 수정하지 않는다", (t) => {
  const { repo, put, expire, ids } = fixture(t)
  const result = applyAdd(
    emptyFile(),
    { id: "review", kind: "post", title: "제목", run: "R", terminal: "t", preview: { path: "/preview", sha256: "hash" }, item: "승인", step: 2, then: null, real: null, command: null },
    new Date(stamp),
  )
  if ("error" in result) assert.fail("합성 승인 생성 실패")
  const refs = [
    ["approvals.json", result.file],
    ["issues.json", { items: { 이슈: { item: "이슈" } } }],
    ["board-tidy.json", { groups: [{ before: [], after: { id: "정리" } }] }],
  ] as const
  for (const [name, data] of refs) saveText(stateFile(repo, name), JSON.stringify(data))
  put([card("승인"), card("이슈"), card("정리"), card("만료")])
  expire()
  assert.deepEqual(ids(), ["승인", "이슈", "정리"])
  for (const [name, data] of refs) stateFile(repo, name).read((p) => assert.equal(readFileSync(p, "utf8"), JSON.stringify(data)))
})

test("저장 직전 보호 근거가 생기거나 잠금 아래에서 원문이 바뀌면 새 자료를 덮지 않는다", (t) => {
  const { file, put, ids } = fixture(t)
  put([card("원본")])
  let count = 0
  assert.throws(() =>
    expireBoardHistory(file, due, () => {
      assert.ok(existsSync(file + ".lock"))
      return new Set(++count === 2 ? ["원본"] : [])
    }),
  )
  assert.deepEqual(ids(), ["원본"])
  count = 0
  assert.throws(() =>
    expireBoardHistory(file, due, () => {
      if (++count === 2) put([card("교체", { status: "doing" })])
      return new Set()
    }),
  )
  assert.deepEqual(ids(), ["교체"])
})

test("백업의 동일 번호가 다시 진행 중이거나 손상 또는 연결 파일이면 완전한 원본도 덮지 않는다", (t) => {
  const { file, backup, put, ids, expire } = fixture(t)
  put([card("완료")])
  put([card("완료", { status: "doing" })], backup)
  expire()
  assert.deepEqual(ids(), ["완료"])
  writeFileSync(backup, "깨진 기록")
  assert.throws(() => expire())
  rmSync(backup)
  symlinkSync(file, backup)
  assert.throws(() => expire())
  rmSync(backup)
  linkSync(file, backup)
  assert.throws(() => expire())
  assert.deepEqual(ids(), ["완료"])
})

test("보존 기록을 읽지 못하거나 루프 담당이 바뀌면 보드와 사본 모두 건드리지 않는다", (t) => {
  const { repo, file, backup, put, ids, expire } = fixture(t)
  put([card("원본")])
  put([card("사본")], backup)
  saveText(stateFile(repo, "approvals.json"), "{")
  assert.throws(() => expire())
  assert.equal(
    expireLocalHistory(repo, due, () => false),
    null,
  )
  assert.deepEqual(ids(file), ["원본"])
  assert.deepEqual(ids(backup), ["사본"])
})

test("실행기가 멈추거나 담당이 바뀌면 예약한 시각에도 정리하지 않고 새 담당이 다시 검사한다", (t) => {
  const { repo, put, ids, expire } = fixture(t)
  put([card("보존")])
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: due - 1 })
  withGitTop(
    () => repo,
    () => {
      let owned = true
      const timer = retentionTimer(
        repo,
        () => owned,
        () => assert.fail("예상하지 못한 오류"),
      )
      try {
        timer.check()
        timer.stop()
        t.mock.timers.tick(1)
        assert.deepEqual(ids(), ["보존"])
        owned = false
        timer.check()
        assert.deepEqual(ids(), ["보존"])
        expire(due + 1)
        assert.deepEqual(ids(), [])
      } finally {
        timer.stop()
      }
    },
  )
})

test("설정으로 다른 저장소를 가리키는 보드와 임의 파일은 이 루프가 대신 정리하지 않는다", (t) => {
  const { repo, file, put, expire, ids } = fixture(t)
  const foreign = fixture(t)
  put([card("기본")])
  foreign.put([card("공유")])
  const custom = join(repo, "other.json")
  put([card("별도")], custom)
  for (const board of [custom, foreign.file]) {
    writeFileSync(join(repo, ".orch", "config.json"), JSON.stringify({ finish: { board } }))
    assert.equal(expire(), null)
    assert.deepEqual(ids(file), ["기본"])
    assert.deepEqual(ids(custom), ["별도"])
    assert.deepEqual(foreign.ids(), ["공유"])
  }
})

test("미래 완료 시각은 만료 예약을 만들지 않고 관련 기록 쓰기가 끝나기 전에 정리하지 않는다", (t) => {
  const { repo, put, expire, ids } = fixture(t)
  put([card("시각 미확인", { completedAt: "2099-01-01T00:00:00Z" })])
  assert.equal(expire(), null)
  put([card("만료")])
  saveText(stateFile(repo, "approvals.json").beside(".lock"), "승인 저장 중")
  assert.throws(() => expire())
  assert.deepEqual(ids(), ["만료"])
})

test("한 저장에서 재개한 뒤 다시 마치면 이전 만료 시각에 지우지 않는다", (t) => {
  const { file, put, expire, ids } = fixture(t)
  put([card("재완료")])
  const result = transact(
    file,
    () => [
      { kind: "set", id: "재완료", status: "doing", fields: { title: "재개", progress: "0/1" } },
      { kind: "set", id: "재완료", status: "done", fields: { title: "다시 완료", progress: "1/1" } },
    ],
    { now: () => new Date(due) },
  )
  assert.ok(result.ok && result.saved)
  assert.equal(expire(), due + 86400000)
  assert.deepEqual(ids(), ["재완료"])
})

test("연결된 요청을 읽을 수 없으면 완료 카드와 요청 원본을 모두 보존한다", (t) => {
  const { repo, put, expire, ids } = fixture(t)
  put([card("옛 요청")])
  const request = stateFile(repo, "requests", "R1.json")
  saveText(request, "{")
  assert.throws(() => expire())
  assert.deepEqual(ids(), ["옛 요청"])
  request.read((file) => assert.equal(readFileSync(file, "utf8"), "{"))
})

test("예전 번호로 접수한 미응답 요청은 보드에만 남은 완료 카드와 구별한다", (t) => {
  const { repo, put, expire, ids } = fixture(t)
  const record = newRecord({ repo, number: 1, title: "질문", body: "선택해 주세요", from: { repo, run: null }, toRun: "R", now: stamp })
  record.board.to = "옛 요청"
  saveText(stateFile(repo, "requests", "R1.json"), JSON.stringify(record))
  put([card("옛 요청"), card("만료")])
  expire()
  assert.deepEqual(ids(), ["옛 요청"])
})

for (const shared of ["설정", "기본 경로 링크"])
  test(shared + "로 보드를 공유하면 다른 참여 저장소의 옛 미응답 요청까지 보호한다", (t) => {
    const owner = fixture(t)
    const { repo } = fixture(t)
    if (shared === "설정") writeFileSync(join(repo, ".orch", "config.json"), JSON.stringify({ finish: { board: owner.file } }))
    else symlinkSync(owner.file, join(repo, ".orch", "board.json"))
    const record = newRecord({ repo, number: 1, title: "질문", body: "선택", from: { repo, run: null }, toRun: "R", now: stamp })
    record.board.to = "legacy"
    saveText(stateFile(repo, "requests", "R1.json"), JSON.stringify(record))
    owner.put([card("legacy"), card("만료")])
    owner.expire()
    assert.deepEqual(owner.ids(), ["legacy"])
  })
test("등록 저장소가 사라지면 공유 범위를 확인할 수 없어 정리를 멈춘다", (t) => {
  const { repo, put, ids, expire } = fixture(t)
  registered.get(t)!.push(join(repo, "없음"))
  put([card("보호")])
  assert.throws(() => expire())
  assert.deepEqual(ids(), ["보호"])
})
test("대상이 사라진 요청 폴더 링크는 빈 요청 목록으로 보지 않는다", (t) => {
  const { repo, put, ids, expire } = fixture(t)
  stateFile(repo, "requests").read((dir) => {
    mkdirSync(dirname(dir), { recursive: true })
    symlinkSync(join(repo, "없는 폴더"), dir)
  })
  put([card("보호")])
  assert.throws(() => expire())
  assert.deepEqual(ids(), ["보호"])
})
test("옮긴 작업 폴더의 단계 확인은 연결한 카드만 보호한다", (t) => {
  const { repo, file, put, ids, expire } = fixture(t, ".foreman")
  put([card("확인"), card("만료")])
  saveText(stateFile(repo, "board-checks.json"), JSON.stringify({ checks: { [boardKey(file) + "#확인#" + stamp]: {} } }))
  expire()
  assert.deepEqual(ids(), ["확인"])
})
test("완료 뒤 설명을 고쳐도 원래 기한에 정리하고 시각이 모순된 옛 자료는 남긴다", (t) => {
  const { file, put, ids, expire } = fixture(t)
  const edited = new Date(Date.parse(stamp) + 3600000)
  put([card("완료", { stepAt: stamp, details: [{ text: "1. 처리", done: true }] }), card("모순", { stepAt: edited.toISOString() })])
  const result = transact(file, () => [{ kind: "detail-edit", id: "완료", number: 1, text: "1. 처리 설명" }], { now: () => edited })
  assert.ok(result.ok && result.saved, JSON.stringify(result))
  assert.equal(expire(due - 1), due)
  expire()
  assert.deepEqual(ids(), ["모순"])
})

test("다른 등록 저장소의 기본 보드 링크가 끊기면 공유 여부를 확인할 때까지 남긴다", (t) => {
  const owner = fixture(t)
  const peer = fixture(t)
  symlinkSync(join(peer.repo, "사라진 보드"), peer.file)
  owner.put([card("보호")])
  assert.throws(() => owner.expire())
  assert.deepEqual(owner.ids(), ["보호"])
})
