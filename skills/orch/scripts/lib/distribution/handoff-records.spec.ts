// 인계 기록(lib/distribution/handoff-records.ts)의 읽기와 쓰기, 진행 중인 인계 찾기, 회신 없음 판정, 메시지를 버리는 조건, 요약 검사를 임시 저장소에서 본다.
// 메시지를 주고받는 흐름은 board/handoff-transfer.spec.ts 와 board/handoff-verification.spec.ts 가 본다.
import assert from "node:assert/strict"
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { describe, test } from "node:test"
import { request } from "../../../tests/fixtures/verification-events.ts"
import { ISSUE } from "../../../tests/helpers/claims-data.ts"
import { repoGit } from "../../../tests/helpers/repo-git.ts"
import { withRun } from "../proc.ts"
import {
  activeHandoff,
  activeSend,
  deliverLockFile,
  formatAddress,
  formatMessage,
  formatReturnFailed,
  handedOver,
  handoffDir,
  lockFile,
  newHandoffId,
  noReplyDue,
  parseAddress,
  parseMessage,
  parseReturnFailed,
  readNoticed,
  readRecord,
  readRecords,
  readSeen,
  reclaimVerification,
  removeRecord,
  summaryProblem,
  writeNoticed,
  writeRecord,
  writeSeen,
  type HandoffMessage,
  type HandoffRecord,
} from "./handoff-records.ts"

const ID = "ho-20261224000000-abcd"
const OTHER = "https://github.com/jon890/fos-skills/issues/8"
const MIN = 60_000
const at = "2026-12-24T00:00:00.000Z"

const record = (change: Partial<HandoffRecord> = {}): HandoffRecord => ({
  version: 1,
  id: ID,
  role: "send",
  state: "sent",
  issue: ISSUE,
  item: "feat-a",
  peer: { id: "env-b", environment: "mac-b", coordinator: "term_bbbb" },
  branch: "feat/x",
  commit: "a".repeat(40),
  summary: "요약",
  messages: [],
  recordedAt: at,
  updatedAt: at,
  ...change,
})

// 빈 임시 저장소에서 work 를 부른다. 저장소 위치를 묻는 git 말고는 어떤 명령도 띄우지 않는다
function inRepo(work: (repo: string) => void): void {
  const repo = realpathSync(mkdtempSync(join(tmpdir(), "handoff-records-")))
  mkdirSync(join(repo, ".git"))
  const before = process.env.ORCH_DIR
  delete process.env.ORCH_DIR
  try {
    withRun(
      repoGit((argv) => {
        throw new Error(`모르는 명령: ${argv.join(" ")}`)
      }),
      () => work(repo),
    )
  } finally {
    if (before !== undefined) process.env.ORCH_DIR = before
    rmSync(repo, { recursive: true, force: true })
  }
}

describe("인계 기록 파일", () => {
  test("인계한 적이 없는 저장소에서도 두 잠금은 서로 다른 파일이고 잠글 폴더가 있다", () => {
    for (const lock of [lockFile, deliverLockFile])
      inRepo((repo) => {
        const file = lock(repo)
        assert.ok(existsSync(dirname(file)), "폴더가 없으면 잠그지 못한다")
        assert.notEqual(lockFile(repo), deliverLockFile(repo), "답을 전하는 동안 인계 기록을 고칠 수 있어야 한다")
      })
  })

  test("새로 매긴 번호의 기록은 목록과 번호로 다시 찾고, 같은 폴더의 다른 파일은 기록으로 읽지 않는다", () =>
    inRepo((repo) => {
      const id = newHandoffId(new Date("2026-12-24T01:02:03.456Z"))
      assert.match(id, /^ho-20261224010203-/, "시각은 초까지 14자리다")
      writeRecord(repo, record({ id }))
      writeSeen(repo, new Set(["msg_1"]))
      writeNoticed(repo, new Set(["msg_2"]))
      handoffDir(repo).write((dir) => {
        for (const name of [`${ID}.json.123.tmp`, ID, "ho-1.json", `x${ID}.json`]) writeFileSync(join(dir, name), "{")
      })
      assert.deepEqual(
        readRecords(repo).map((r) => r.id),
        [id],
      )
      assert.equal(readRecord(repo, id)?.item, "feat-a")
    }))

  test("인계 번호가 아닌 값으로는 같은 폴더의 다른 파일을 기록으로 읽거나 지우지 않는다", () =>
    inRepo((repo) => {
      writeRecord(repo, record())
      writeSeen(repo, new Set(["msg_1"]))
      for (const id of ["seen", "", `${ID}/../seen`]) {
        assert.equal(readRecord(repo, id), null, id)
        removeRecord(repo, id)
      }
      assert.deepEqual([...readSeen(repo)], ["msg_1"], "처리한 메시지 목록을 잃으면 끝낸 인계를 다시 처리한다")
      removeRecord(repo, ID)
      assert.equal(readRecord(repo, ID), null)
    }))

  test("기록을 고쳐도 처음 적은 시각은 그대로이고, 그 시각이 없는 옛 기록은 고치기 전 시각을 처음으로 적는다", () =>
    inRepo((repo) => {
      const old = "2026-12-01T00:00:00.000Z"
      const written = (change: Partial<HandoffRecord>) => {
        writeRecord(repo, record(change))
        return readRecord(repo, ID)!
      }
      assert.equal(written({ recordedAt: old }).recordedAt, old)
      assert.equal(written({ recordedAt: undefined, updatedAt: old }).recordedAt, old)
      const fresh = written({ recordedAt: undefined, updatedAt: "" })
      assert.equal(fresh.recordedAt, fresh.updatedAt, "처음 쓴 기록은 쓴 시각이다")
      assert.ok(Date.parse(fresh.updatedAt) > Date.parse(at) - 365 * 24 * 60 * MIN)
    }))

  test("처리하거나 보류한 메시지가 1000개를 넘으면 먼저 적은 것부터 잊고 최근 것은 남긴다", () =>
    inRepo((repo) => {
      const ids = Array.from({ length: 1001 }, (_, i) => `msg_${i}`)
      writeSeen(repo, new Set(ids))
      writeNoticed(repo, new Set(ids))
      for (const kept of [readSeen(repo), readNoticed(repo)]) assert.deepEqual([kept.size, kept.has("msg_0"), kept.has("msg_1"), kept.has("msg_1000")], [1000, false, true, true])
    }))
})

describe("진행 중인 인계 찾기", () => {
  const only = (rows: Partial<HandoffRecord>, look: (repo: string) => unknown) => {
    let got: unknown
    inRepo((repo) => {
      writeRecord(repo, record(rows))
      got = look(repo)
    })
    return got
  }

  test("worker 시작은 같은 항목이나 같은 이슈의 끝나지 않은 인계만 막는다", () => {
    const cases: Array<[string, Partial<HandoffRecord>, unknown, string | null]> = [
      ["같은 항목", { issue: OTHER }, ISSUE, ID],
      ["항목 이름은 다르지만 같은 이슈", { item: "issue-7" }, ISSUE, ID],
      ["다른 항목의 다른 이슈", { item: "feat-b", issue: OTHER }, ISSUE, null],
      ["이슈가 없는 다른 항목의 준비 표시", { item: "feat-b", issue: "", state: "preparing" }, "", null],
      ["끝난 인계", { state: "done" }, ISSUE, null],
      ["회신하지 않은 받은 인계", { role: "receive", state: "claimed" }, ISSUE, ID],
      ["회신한 받은 인계", { role: "receive", state: "replied" }, ISSUE, null],
    ]
    for (const [name, row, issue, want] of cases)
      assert.equal(
        only(row, (repo) => activeHandoff(repo, "feat-a", issue)),
        want,
        name,
      )
  })

  test("다시 보낼 때 같은 이슈의 끝나지 않은 보낸 인계나 같은 항목의 준비 표시만 이어 쓴다", () => {
    const cases: Array<[string, Partial<HandoffRecord>, string, string | undefined, boolean]> = [
      ["같은 이슈로 보낸 인계", {}, ISSUE, undefined, true],
      ["같은 이슈의 끝난 인계", { state: "done" }, ISSUE, "feat-a", false],
      ["같은 이슈를 받은 인계", { role: "receive", state: "claimed" }, ISSUE, "feat-a", false],
      ["이슈가 없을 때 단 같은 항목의 준비 표시", { state: "preparing", issue: "" }, ISSUE, "feat-a", true],
      ["다른 항목의 준비 표시", { state: "preparing", issue: "", item: "feat-b" }, ISSUE, "feat-a", false],
      ["이슈가 없는 두 항목", { state: "preparing", issue: "", item: "feat-b" }, "", "feat-a", false],
      ["같은 항목이 앞 이슈로 보낸 인계", { issue: OTHER }, ISSUE, "feat-a", false],
    ]
    for (const [name, row, issue, item, want] of cases)
      assert.equal(
        only(row, (repo) => activeSend(repo, issue, item)?.id === ID),
        want,
        name,
      )
  })

  test("검증을 넘긴 브랜치는 이 맥이 보낸 인계에 그 브랜치가 있을 때만이다", () => {
    const target = (branch: string) => ({
      verificationTargets: [
        { branch: "feat/first", prs: [] },
        { branch, prs: [1] },
      ],
    })
    const moved = (row: Partial<HandoffRecord>) => only(row, (repo) => handedOver(repo, "feat/x")?.id ?? null)
    assert.equal(moved({ state: "done", ...target("feat/x") }), ID, "회신을 받은 뒤에도 검증은 상대가 적는다")
    assert.equal(moved(target("feat/y")), null)
    assert.equal(moved({}), null, "다시 맡아 브랜치 목록을 지운 인계")
    assert.equal(moved({ role: "receive", ...target("feat/x") }), null, "받은 기능의 검증은 이 맥이 적는다")
  })
})

test("이 맥이 다시 맡으면 넘긴 브랜치 표시를 모두 지우고, 지울 것이 없으면 기록을 고치지 않았다고 답한다", () => {
  const verificationTargets = [{ branch: "feat/x", prs: [1] }]
  const verifiedBranches = ["feat/x"]
  for (const marks of [{ verificationTargets }, { verifiedBranches }, { verificationTargets, verifiedBranches }]) {
    const taken = record(marks)
    assert.deepEqual([reclaimVerification(taken), taken], [true, record()], Object.keys(marks).join())
  }
  assert.equal(reclaimVerification(record()), false)
})

test("검증 기록을 넣어 보낸 인계만 정한 시간이 지나도 회신이 없을 때 한 번 알린다", () => {
  const WAIT = 30 * MIN
  const time = (minutes: number) => new Date(Date.parse(at) + minutes * MIN).toISOString()
  const base = { messageVersion: 2 as const, verificationTargets: [{ branch: "feat/x", prs: [] }], sentAt: time(0) }
  // 알리기 시작하는 분. null 이면 알리지 않는다
  const cases: Array<[string, Partial<HandoffRecord>, number | null]> = [
    ["직접 보냈다", {}, 30],
    ["직접 보낸 인계를 나중에 다시 보냈다", { sentAt: time(20) }, 50],
    ["직접 보냈지만 전송에 실패했다", { state: "recorded", sentAt: undefined }, null],
    ["루프가 보냈고 아직 다시 보내지 않았다", { auto: true }, 60],
    ["루프가 다시 보냈다", { auto: true, retriedAt: time(40) }, 70],
    ["루프의 전송이 모두 실패했다", { auto: true, state: "recorded", sentAt: undefined, retriedAt: time(30) }, 60],
    ["회신을 받았다", { state: "done" }, null],
    ["루프가 보낸 인계의 회신을 받았다", { auto: true, state: "done" }, null],
    ["이미 알렸다", { noticedAt: time(30) }, null],
    ["받은 인계다", { role: "receive" }, null],
    ["검증 기록을 넣지 않았다", { messageVersion: undefined }, null],
    ["이 맥이 다시 맡았다", { verificationTargets: undefined }, null],
  ]
  for (const [name, change, from] of cases) {
    const due = (minutes: number) => noReplyDue(record({ ...base, ...change }), Date.parse(time(minutes)), WAIT)
    if (from === null) assert.equal(due(10_000), false, name)
    else assert.deepEqual([due(from - 1), due(from)], [false, true], name)
  }
})

describe("받은 메시지를 버리는 조건", () => {
  const message: HandoffMessage = { kind: "request", id: ID, issue: ISSUE, branch: "feat/x", commit: "a".repeat(40), from: "env-a", to: "env-b", summary: "요약" }
  const { subject, body } = formatMessage(message)
  const encoded = (value: unknown) => Buffer.from(JSON.stringify(value), "utf8").toString("base64url")
  const added = (line: string) => body.replace("\n---\n", `\n${line}\n---\n`)

  test("브랜치 없는 인계는 브랜치와 커밋이 함께 비었을 때만 받고, 커밋이 40자리 SHA 가 아니면 버린다", () => {
    const empty = { ...message, branch: "", commit: "" }
    const sent = formatMessage(empty)
    assert.match(sent.body, /^branch: -\ncommit: -$/m)
    assert.deepEqual(parseMessage(sent.subject, sent.body), empty)
    for (const commit of ["-", "a".repeat(39), "a".repeat(41), "A".repeat(40)]) assert.equal(parseMessage(subject, body.replace(/^commit: .*$/m, `commit: ${commit}`)), null, commit)
    assert.equal(parseMessage(sent.subject, sent.body.replace("commit: -", "commit: main")), null, "브랜치만 비었다")
  })

  test("제목이나 첫 줄, 번호가 틀리거나 필요한 칸이 빠진 메시지는 받지 않는다", () => {
    assert.deepEqual(parseMessage(` ${subject}\n`, body), message, "제목 앞뒤 공백은 무시한다")
    const broken: Array<[string, string, string]> = [
      ["다른 제목", `다시: ${subject}`, body],
      ["제목 뒤에 붙은 글", `${subject} 끝`, body],
      ["모르는 첫 줄", subject, body.replace("orch-handoff v1", "orch-handoff v3")],
      ["본문의 번호가 제목과 다르다", subject, body.replace(ID, "ho-20261224000000-efgh")],
      ["인계 번호의 꼴이 아니다", subject.replace(ID, "ho-1"), body.replace(ID, "ho-1")],
      ["경로가 든 번호", subject.replace(ID, `${ID}/../seen`), body.replace(ID, `${ID}/../seen`)],
      ...["kind", "id", "issue", "branch", "commit", "from", "to"].map((key): [string, string, string] => [`${key} 칸이 없다`, subject, body.replace(new RegExp(`^${key}: .*\n`, "m"), "")]),
      ["받는 맥 칸이 비었다", subject, body.replace("to: env-b", "to: ")],
    ]
    for (const [name, title, text] of broken) assert.equal(parseMessage(title, text), null, name)
  })

  test("요약에 구분 줄이 있어도 자르지 않고, 요약의 글을 칸으로 읽지 않는다", () => {
    const summary = "첫 줄\n---\nto: env-c\nissue_source: task"
    const sent = formatMessage({ ...message, summary })
    assert.deepEqual(parseMessage(sent.subject, sent.body), { ...message, summary })
  })

  test("새 버전이 더한 모르는 칸이나 칸의 꼴이 아닌 줄이 있어도 나머지 칸을 읽는다", () => {
    assert.deepEqual(parseMessage(subject, added("later: 값\n꼴이 다른 줄\n")), message)
    const address = { from: "env-b", to: "env-a", coordinator: "term_new" }
    const m = formatAddress(address)
    assert.deepEqual(parseAddress(m.subject, `${m.body}\nlater: 값\n꼴이 다른 줄\n`), address)
  })

  test("지시서나 PR 줄 칸의 값 하나라도 형식이 틀리면 메시지를 버리고, 빈 목록이면 칸이 없는 것으로 읽는다", () => {
    assert.deepEqual(parseMessage(subject, added(`specs: ${encoded([])}\npr_rows: ${encoded([])}`)), message)
    assert.equal(formatMessage({ ...message, specs: [], rows: [], verifications: [] }).body, body, "빈 목록은 보내지 않는다")
    for (const specs of [["본문", 1], "본문", { 0: "본문" }, null]) assert.equal(parseMessage(subject, added(`specs: ${encoded(specs)}`)), null, JSON.stringify(specs))
    const row = { number: 1, pr: 1, merged: false }
    assert.deepEqual(parseMessage(subject, added(`pr_rows: ${encoded([{ ...row, repo: "/other" }])}`))?.rows, [row], "모르는 칸은 옮기지 않는다")
    const rows = [
      { ...row, number: 0 },
      { ...row, number: 1.5 },
      { ...row, number: "1" },
      { ...row, pr: 0 },
      { ...row, pr: 1.5 },
      { ...row, pr: undefined },
      { ...row, merged: "true" },
      { ...row, merged: undefined },
      null,
      1,
    ]
    for (const bad of [...rows.map((value) => [row, value]), row, null]) assert.equal(parseMessage(subject, added(`pr_rows: ${encoded(bad)}`)), null, JSON.stringify(bad))
  })

  test("독립 검증 기록이 목록이 아니거나 하나라도 틀리면 기록 없이 기능을 맡지 않게 메시지를 버린다", () => {
    const events = [request(1)]
    const verified = formatMessage({ ...message, verifications: [{ branch: "feat/x", events }] })
    const read = (value: unknown) => parseMessage(verified.subject, verified.body.replace(/^verifications: .*$/m, `verifications: ${encoded(value)}`))
    const good = { version: 1, branch: "feat/x", events }
    assert.deepEqual(read([good])?.verifications, [{ branch: "feat/x", events }])
    for (const bad of [good, null, [good, null], [good, "feat/x"], [good, { ...good, branch: 1 }], [good, { ...good, version: 2 }]]) assert.equal(read(bad), null, JSON.stringify(bad))
    assert.equal(parseMessage(verified.subject, verified.body.replace(/^verifications: .*$/m, "verifications: !!!")), null)
  })

  test("주소 변경은 첫 줄과 보낸 맥, 받는 맥, 터미널이 모두 맞아야 받는다", () => {
    const address = { from: "env-b", to: "env-a", coordinator: "term_new" }
    const m = formatAddress(address)
    assert.deepEqual(parseAddress(`${m.subject} `, m.body), address)
    const broken: Array<[string, string, string]> = [
      ["다른 제목", `다시: ${m.subject}`, m.body],
      ["모르는 첫 줄", m.subject, m.body.replace("orch-address v1", "orch-address v2")],
      ["보낸 맥이 없다", "[orch 주소 변경] undefined", m.body.replace("from: env-b\n", "")],
      ["받는 맥이 없다", m.subject, m.body.replace("to: env-a\n", "")],
      ["터미널이 없다", m.subject, m.body.replace("\ncoordinator: term_new", "")],
      ["터미널 뒤에 다른 글이 있다", m.subject, `${m.body} --on mac-c`],
    ]
    for (const [name, title, text] of broken) assert.equal(parseAddress(title, text), null, name)
  })

  test("되돌림 실패는 첫 줄과 번호, 보낸 맥, 받는 맥, 이유가 모두 맞아야 받는다", () => {
    const failed = { id: ID, from: "env-b", to: "env-a", reason: "push" as const }
    const m = formatReturnFailed(failed)
    assert.deepEqual(parseReturnFailed(`${m.subject} `, m.body), failed)
    const broken: Array<[string, string, string]> = [
      ["다른 제목", `다시: ${m.subject}`, m.body],
      ["모르는 첫 줄", m.subject, m.body.replace("orch-return v1", "orch-return v2")],
      ["인계 번호의 꼴이 아니다", m.subject.replace(ID, "ho-1"), m.body.replace(ID, "ho-1")],
      ["본문의 번호가 제목과 다르다", m.subject, m.body.replace(ID, "ho-20261224000000-efgh")],
      ["번호가 없다", m.subject, m.body.replace(`id: ${ID}\n`, "")],
      ["보낸 맥이 없다", m.subject, m.body.replace("from: env-b\n", "")],
      ["받는 맥이 없다", m.subject, m.body.replace("to: env-a\n", "")],
      ["이유가 없다", m.subject, m.body.replace("\nreason: push", "")],
      ["객체에 원래 있는 이름을 이유로 적었다", m.subject, m.body.replace("reason: push", "reason: constructor")],
    ]
    for (const [name, title, text] of broken) assert.equal(parseReturnFailed(title, text), null, name)
  })
})

test("요약은 비었거나 구분 줄, 이 맥의 경로가 있으면 거절하고, 500자까지와 경로가 아닌 빗금은 받는다", () => {
  const problem = (text: string) => summaryProblem(text, [])
  for (const text of ["", " \n "]) assert.match(problem(text) ?? "", /비었다/)
  assert.equal(problem(`  ${"가".repeat(500)}\n`), null, "앞뒤 공백은 세지 않는다")
  assert.equal(problem("😀".repeat(500)), null, "이모지도 한 글자로 센다")
  assert.match(problem("한 일이다.\n---\n다음 일이다.") ?? "", /--- 줄/)
  for (const path of ["~/notes.md", "./notes.md", "../notes.md", "/home/me", "/tmp/x", "/var/log", "/private/x", "/opt/x", "/etc/hosts", "/Users/me"])
    for (const text of [`${path} 에 있다`, `자료는 ${path} 에 있다`, `자료(${path})`, `자료:\n${path}`]) assert.match(problem(text) ?? "", /파일 경로/, text)
  for (const text of ["PR 1/2 를 끝냈다", "읽기/쓰기를 나눴다", "https://github.com/tmp/x 를 본다", "/tmpfs 를 쓴다"]) assert.equal(problem(text), null, text)
})

test("요약의 경로는 낱말을 나누는 글자나 한글 바로 뒤에 있어도 거절하고, 주소와 브랜치 이름 안의 빗금은 받는다", () => {
  const problem = (text: string) => summaryProblem(text, [])
  const before = [..."\"'“‘:,;=[{<>「『《|*_-→·.!?", "는", "로"]
  for (const path of ["~/notes.md", "/tmp/x", "/Users/me/x", "/home/me/x"]) for (const mark of before) assert.match(problem(`자료${mark}${path} 에 있다`) ?? "", /파일 경로/, `${mark}${path}`)
  for (const path of ["./notes.md", "../notes.md"]) for (const mark of [":", ",", '"', "=", "는"]) assert.match(problem(`자료${mark}${path}`) ?? "", /파일 경로/, `${mark}${path}`)
  for (const text of ["file:///Users/me/x 를 본다", "https://github.com/a/b/issues/7:/Users/me/x", "https://github.com/a/b/issues/7,/tmp/x", "주소(https://github.com/a)는/tmp/x"])
    assert.match(problem(text) ?? "", /파일 경로/, text)
  for (const text of [
    "자료:https://github.com/tmp/x 를 본다",
    "https://home/x 와 http://localhost:3000/home/x 를 본다",
    "https://example.com/#/home/x 를 본다",
    "https://example.com/login?next=/home/x 를 본다",
    "함께 push 한 브랜치: feat/home/x, fix/tmp/y.",
    "기다리는 중.../끝",
    "진행:1/2, 읽기/쓰기",
  ])
    assert.equal(problem(text), null, text)
})
