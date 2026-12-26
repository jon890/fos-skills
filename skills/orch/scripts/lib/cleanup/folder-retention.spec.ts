// lib/cleanup/folder-retention.ts 의 미리보기, from-workers, data 판정과 휴지통으로 옮기기(moveRetained)를 직접 부른다. 정리 명령을 거친 확인은
// cleanup-sweep-launched.spec.ts 와 handoff-cleanup.spec.ts 가 맡는다
import assert from "node:assert/strict"
import fs, { existsSync, lutimesSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs"
import { syncBuiltinESMExports } from "node:module"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { afterEach, beforeEach, test, type TestContext } from "node:test"
import type { Approval } from "../../core/approvals.ts"
import {
  dataCandidates,
  expireApprovals,
  handoffCandidates,
  heldDataFolderNames,
  itemStatuses,
  keepNames,
  liveSpecHold,
  moveRetained,
  PREVIEW_GRACE_MS,
  previewCandidates,
  type RetentionCandidate,
} from "./folder-retention.ts"

const DAY = 86_400_000
const NOW = Date.parse("2026-12-12T03:00:00Z")
const host = { now: NOW, graceMs: PREVIEW_GRACE_MS, folderDays: 3 }
let dir: string

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "folder-retention-"))
})
afterEach(() => {
  rmSync(dir, { recursive: true, force: true })
})

// days 일 전에 바뀐 파일 하나. 부모 폴더도 같은 시각으로 맞춘다
function file(rel: string, days: number): string {
  const target = join(dir, rel)
  mkdirSync(dirname(target), { recursive: true })
  writeFileSync(target, "x")
  const stamp = new Date(NOW - days * DAY)
  utimesSync(target, stamp, stamp)
  if (dirname(target) !== dir) utimesSync(dirname(target), stamp, stamp)
  return target
}

// 승인 카드 하나. pressedDays 는 누른 지 며칠인지(approved, revise), closedMin 은 닫힌 지 몇 분인지(used 등)
function card(id: string, state: Approval["state"], preview: string, opts: { pressedDays?: number; closedMin?: number } = {}): Approval {
  const pressed = opts.pressedDays === undefined ? null : new Date(NOW - opts.pressedDays * DAY).toISOString()
  const closed = opts.closedMin === undefined ? pressed : new Date(NOW - opts.closedMin * 60_000).toISOString()
  return {
    id,
    version: 1,
    kind: "post",
    title: `${id} 제목`,
    state,
    run: "run-1",
    terminal: null,
    preview: { path: preview, sha256: "x" },
    item: null,
    step: null,
    then: null,
    real: null,
    command: null,
    links: [],
    createdAt: new Date(NOW - 9 * DAY).toISOString(),
    closedAt: closed,
    press: pressed ? { action: state === "revise" ? "revise" : "approve", terminal: null, origin: "human", at: pressed, nonce: "n" } : null,
    note: null,
    reason: null,
  }
}

const rels = (r: ReturnType<typeof previewCandidates>) => r.candidates.map(({ rel, reason }) => `${rel}:${reason}`)

test("자료는 보호 이름과 정확히 일치하는 폴더를 남기고 보호 목록을 읽지 못하면 모든 폴더를 남긴다", () => {
  const target = file("item-a/body.md", 4)
  file("item-a-suffix/body.md", 4)
  file("unlisted/body.md", 4)
  file("loose.csv", 4)
  symlinkSync(target, join(dir, "linked.md"))

  const candidates = (protectedNames: ReadonlySet<string> | null) => dataCandidates(dir, { now: NOW, days: 3, protectedNames }).map(({ rel, reason }) => [rel, reason])
  const loose = ["loose.csv", "nonconforming"]
  assert.deepEqual(candidates(new Set(["item-a"])), [["item-a-suffix", "data-stale"], loose, ["unlisted", "data-stale"]])
  assert.deepEqual(candidates(new Set()), [["item-a", "data-stale"], ["item-a-suffix", "data-stale"], loose, ["unlisted", "data-stale"]])
  assert.deepEqual(candidates(null), [loose])
})

test("자료는 하위 파일의 마지막 수정 시각이 설정 기한을 넘긴 경우에만 옮길 후보가 된다", () => {
  const target = file("item/body.md", 8)
  const candidates = (days: number) => dataCandidates(dir, { now: NOW, days, protectedNames: new Set() }).map(({ rel }) => rel)

  for (const offset of [1, 0, -1]) {
    const stamp = new Date(NOW - 3 * DAY + offset)
    utimesSync(target, stamp, stamp)
    assert.deepEqual(candidates(3), offset < 0 ? ["item"] : [], `기준 시각에서 ${offset}밀리초 차이`)
  }
  assert.deepEqual(candidates(4), [])
})

test("카드 없는 미리보기는 마지막으로 바뀐 뒤 3일(72시간)이 지나야 preview-stale 후보가 된다", () => {
  file("old-report/index.html", 3.01)
  file("young-report/index.html", 2.99)
  file("loose.html", 4)
  const r = previewCandidates(dir, [], new Map(), new Set(), host)
  assert.deepEqual(rels(r), ["loose.html:preview-stale", "old-report:preview-stale"])
})

test("누른 지 3일이 지난 승인됨과 고쳐 달라 카드는 닫힌 카드로 보아 30분 대기 없이 폴더를 옮기고 만료 카드로 돌려준다", () => {
  const approved = file("item-approved/body.md", 0)
  const revise = file("item-revise/body.md", 0)
  const young = file("item-young/body.md", 0)
  const entries = [
    card("item-approved", "approved", approved, { pressedDays: 3.01 }),
    card("item-revise", "revise", revise, { pressedDays: 4 }),
    card("item-young", "approved", young, { pressedDays: 2.9 }),
  ]
  const r = previewCandidates(dir, entries, new Map(), new Set(), host)
  assert.deepEqual(rels(r), ["item-approved:approval-closed", "item-revise:approval-closed"])
  assert.deepEqual(
    r.expired.map(({ entry, names }) => [entry.id, names]),
    [
      ["item-approved", ["item-approved"]],
      ["item-revise", ["item-revise"]],
    ],
  )
})

test("HTML 로 만든 열린 카드는 previews 바로 아래의 원문도 오래됐다고 옮기지 않는다", () => {
  const source = file("plan.md", 100)
  const html = file("approval-0123456789ab.html", 100)
  const entry = { ...card("plan", "open", html), preview: { path: html, sha256: "x", source: { path: source, sha256: "y" } } }
  assert.deepEqual(rels(previewCandidates(dir, [entry], new Map(), new Set(), host)), [])
})

test("승인 파일을 다른 저장소와 함께 쓰면 이 저장소 previews 밖의 미리보기를 가진 카드는 이 저장소의 보존 기간으로 닫지 않는다", () => {
  const mine = file("item-mine/body.md", 0)
  const otherRoot = mkdtempSync(join(tmpdir(), "folder-retention-other-"))
  try {
    const theirs = join(otherRoot, "previews/item-theirs/body.md")
    mkdirSync(dirname(theirs), { recursive: true })
    writeFileSync(theirs, "x")
    // 이 저장소는 보존 기간 3일, 다른 저장소는 더 길어 누른 지 4일 된 카드가 거기서는 아직 유효할 수 있다
    const entries = [card("item-mine", "approved", mine, { pressedDays: 4 }), card("item-theirs", "approved", theirs, { pressedDays: 4 })]
    const shared = previewCandidates(dir, entries, new Map(), new Set(), { ...host, sharedApprovals: true })
    assert.deepEqual(
      shared.expired.map(({ entry }) => entry.id),
      ["item-mine"],
    )
    // 승인 파일이 저장소 자신의 루트에 있으면 지금처럼 이 저장소가 모두 판정한다
    const own = previewCandidates(dir, entries, new Map(), new Set(), host)
    assert.deepEqual(
      own.expired.map(({ entry }) => entry.id),
      ["item-mine", "item-theirs"],
    )
  } finally {
    rmSync(otherRoot, { recursive: true, force: true })
  }
})

test("2026-12-11 꼴: 승인된 카드 하나만 가리키고 기한이 지난 폴더와 끝난 보드 항목의 폴더를 옮긴다", () => {
  const pinned = file("item-1208/body.md", 4)
  file("item-finished/deck.html", 4)
  const entries = [card("item-1208", "approved", pinned, { pressedDays: 4 })]
  const statuses = new Map<unknown, unknown>([
    ["item-1208", "doing"],
    ["item-finished", "done"],
  ])
  const r = previewCandidates(dir, entries, new Map([["item-finished", "done"]]), new Set(), host)
  assert.deepEqual(rels(r), ["item-1208:approval-closed", "item-finished:preview-stale"])
  // 끝나지 않은 항목의 폴더는 카드가 만료돼도 남기고, 카드는 만료 목록에 그대로 둔다(폴더가 다른 이유로 남아도 카드는 닫는다)
  const live = previewCandidates(dir, entries, statuses, new Set(), host)
  assert.deepEqual(rels(live), ["item-finished:preview-stale"])
  assert.deepEqual(
    live.live.map(({ rel, id }) => [rel, id]),
    [["item-1208", "item-1208"]],
  )
  assert.deepEqual(
    live.expired.map(({ entry }) => entry.id),
    ["item-1208"],
  )
})

test("끝나지 않은 항목은 그 id 와 같거나 id 로 시작하는 이름만 지키고 다른 항목 설명에 적힌 이름은 지키지 않는다", () => {
  file("item-a-x/deck.html", 4)
  file("item-a.md", 4)
  file("item-a_v2/deck.html", 4)
  file("mentioned-elsewhere/deck.html", 4)
  file("item-ab/deck.html", 4)
  const statuses = new Map<unknown, unknown>([
    ["item-a", "wait"],
    ["other", "doing"],
  ])
  const r = previewCandidates(dir, [], statuses, new Set(), host)
  assert.deepEqual(rels(r), ["item-ab:preview-stale", "mentioned-elsewhere:preview-stale"])
  assert.deepEqual(
    r.live.map(({ rel }) => rel),
    ["item-a-x", "item-a.md", "item-a_v2"],
  )
})

test("열린 카드, 닫힌 지 30분이 안 된 카드, .keep 의 이름은 기한이 지나도 남긴다", () => {
  const open = file("item-open/body.md", 9)
  const just = file("item-just/body.md", 9)
  const old = file("item-old/body.md", 9)
  file("pinned/body.md", 9)
  writeFileSync(join(dir, ".keep"), "pinned\r\n\n")
  const entries = [card("item-open", "open", open), card("item-just", "used", just, { closedMin: 10 }), card("item-old", "used", old, { closedMin: 120 })]
  const r = previewCandidates(dir, entries, new Map(), keepNames(dir), host)
  assert.deepEqual(rels(r), ["item-old:approval-closed"])
  assert.deepEqual(r.expired, [])
})

test("보드를 읽지 못하면(statuses 가 null) 후보를 내지 않지만 만료 카드는 돌려준다", () => {
  const pressed = file("item-p/body.md", 9)
  file("stale/body.md", 9)
  const r = previewCandidates(dir, [card("item-p", "approved", pressed, { pressedDays: 5 })], null, new Set(), host)
  assert.deepEqual(r.candidates, [])
  assert.deepEqual(
    r.expired.map(({ entry }) => entry.id),
    ["item-p"],
  )
})

test("previews 밖을 가리키는 만료 카드도 이름 없이 만료 목록에 든다", () => {
  const r = previewCandidates(dir, [card("item-out", "revise", "/elsewhere/body.md", { pressedDays: 5 })], new Map(), new Set(), host)
  assert.deepEqual(
    r.expired.map(({ entry, names }) => [entry.id, names]),
    [["item-out", []]],
  )
})

test("미리보기가 없는 command 카드는 누른 지 오래돼도 만료 목록에 넣지 않는다", () => {
  const command = { ...card("item-cmd", "approved", "/x", { pressedDays: 9 }), kind: "command" as const, preview: null }
  assert.deepEqual(previewCandidates(dir, [command], new Map(), new Set(), host).expired, [])
})

test("정확히 72시간째에는 카드도 카드 없는 미리보기도 아직 기한 안으로 보고 넘으면 함께 기한이 지난 것으로 본다", () => {
  const at = file("item-edge/body.md", 3)
  file("stale-edge/index.html", 3)
  const entries = [card("item-edge", "approved", at, { pressedDays: 3 })]
  const edge = previewCandidates(dir, entries, new Map(), new Set(), host)
  assert.deepEqual([rels(edge), edge.expired.length], [[], 0])
  const over = previewCandidates(dir, entries, new Map(), new Set(), { ...host, now: NOW + 1 })
  assert.deepEqual([rels(over), over.expired.length], [["item-edge:approval-closed", "stale-edge:preview-stale"], 1])
})

test(".keep 이 없으면 빈 목록이고 있는데 읽지 못하면 던져 남길 이름을 잃지 않는다", () => {
  assert.deepEqual(keepNames(dir), new Set())
  mkdirSync(join(dir, ".keep"))
  assert.throws(() => keepNames(dir))
})

test("진행 중인 지시서가 가리키는 from-workers 항목만 남길 이유를 내고, 번호나 이름의 앞부분만 같은 항목은 내지 않는다", () => {
  const spec = join(dir, "spec-follow.md")
  const hold = (rel: string, live: Set<string> | null) => liveSpecHold({ path: join(dir, "from-workers", rel), rel }, live)
  for (const text of [
    `\`${join(dir, "from-workers/pr-12/review.md")}\` 를 읽는다`,
    "`.orch/from-workers/pr-12/review.md` 를 읽는다",
    "$(orch paths root)/from-workers/pr-12 의 검토",
    "자료: from-workers/pr-12.",
  ]) {
    writeFileSync(spec, text)
    assert.match(hold("pr-12", new Set([spec])), /spec-follow\.md/, text)
    for (const other of ["pr-1", "pr-123", "pending/pr-12"]) assert.equal(hold(other, new Set([spec])), "", `${other}: ${text}`)
  }
  assert.equal(hold("pr-12", new Set()), "", "끝난 지시서만 있으면 옮긴다")
  assert.equal(hold("pr-12", new Set([join(dir, "missing.md")])), "")
  // Task 가 from-workers 의 글을 바로 가리킨 경우
  assert.match(hold("pr-12", new Set([join(dir, "from-workers/pr-12/review.md")])), /review\.md/)
  assert.match(hold("pr-12", null), /읽지 못했다/)
})

test("from-workers 판정은 keep 의 이름을 기한이 지나도 후보로 내지 않고, keep 이 없으면 같은 폴더를 이름 꼴 밖으로 옮긴다", () => {
  file("knowledge/deploy.md", 10)
  const handoff = { now: NOW, days: 3, prStates: () => new Map<number, string>(), worktrees: new Set<string>() }
  assert.deepEqual(handoffCandidates(dir, { ...handoff, keep: new Set(["knowledge"]) }), [])
  assert.deepEqual(
    handoffCandidates(dir, handoff).map((c) => [c.rel, c.reason]),
    [["knowledge", "nonconforming"]],
  )
})

test("이름에 PR 번호가 둘이면 모두 끝났을 때만 pr-closed 다", () => {
  file("pr-12-pr-15-compare/today.md", 0)
  const judge = (states: [number, string][]) =>
    handoffCandidates(dir, { now: NOW, days: 7, worktrees: new Set(), prStates: (numbers) => new Map(states.filter(([n]) => numbers.includes(n))) }).map(({ rel, reason, pr }) => ({ rel, reason, pr }))
  assert.deepEqual(
    judge([
      [12, "MERGED"],
      [15, "OPEN"],
    ]),
    [],
  )
  assert.deepEqual(judge([[12, "MERGED"]]), [], "상태를 모르는 PR 이 있으면 남긴다")
  assert.deepEqual(
    judge([
      [12, "MERGED"],
      [15, "CLOSED"],
    ]),
    [{ rel: "pr-12-pr-15-compare", reason: "pr-closed", pr: 12 }],
  )
})

test(".keep 은 끝의 / 와 한글 자모의 정규형이 달라도 그 이름을 남긴다", () => {
  file("keep-me/a.md", 9)
  file(`${"보고서".normalize("NFD")}/a.md`, 9)
  file("other/a.md", 9)
  writeFileSync(join(dir, ".keep"), `keep-me/\n${"보고서".normalize("NFC")}\n`)
  assert.deepEqual(
    previewCandidates(dir, [], new Map(), keepNames(dir), host).candidates.map(({ rel }) => rel),
    ["other"],
  )
})

test("보내지 않음으로 끝난 카드도 닫힌 카드라 30분이 지나면 미리보기를 지키지 않는다", () => {
  const just = file("item-just/body.md", 0)
  const old = file("item-old/body.md", 0)
  const entries = [card("item-just", "declined", just, { closedMin: 10 }), card("item-old", "declined", old, { closedMin: 120 })]
  const r = previewCandidates(dir, entries, new Map(), new Set(), host)
  assert.deepEqual(rels(r), ["item-old:approval-closed"])
  assert.deepEqual(r.expired, [])
})

test("다시 올린 카드의 앞 기록은 만료 목록에 넣지 않고 그 미리보기도 지키지 않는다", () => {
  const first = file("item-first/body.md", 0)
  const second = file("item-second/body.md", 0)
  const entries = [card("item-again", "revise", first, { pressedDays: 4 }), { ...card("item-again", "open", second), version: 2 }]
  const r = previewCandidates(dir, entries, new Map(), new Set(), host)
  assert.deepEqual(r.expired, [])
  assert.deepEqual(rels(r), ["item-first:approval-closed"])
})

// from-workers 를 판정해 `<상대 경로>:<이유>` 로 낸다. 기한은 3일이다
function handoffs(target: string, states: [number, string][] = [], worktrees: string[] = [], now = NOW): string[] {
  return handoffCandidates(target, { now, days: 3, worktrees: new Set(worktrees), prStates: () => new Map(states) }).map(({ rel, reason }) => `${rel}:${reason}`)
}

// days 일 전에 만든 링크
function link(rel: string, to: string, days: number): string {
  const target = join(dir, rel)
  mkdirSync(dirname(target), { recursive: true })
  symlinkSync(to, target)
  const stamp = new Date(NOW - days * DAY)
  lutimesSync(target, stamp, stamp)
  return target
}

test("오래된 링크는 이름과 자리가 어떻든 옮길 후보로 내지 않고, 링크로 이은 from-workers 와 data 폴더 안도 보지 않는다", () => {
  const outside = dirname(file("outside/old.md", 9))
  for (const rel of ["from-workers/notes", "from-workers/pr-12", "from-workers/pending/gone", "data/item", "previews/shot"]) link(rel, outside, 9)
  file("from-workers/real.md", 9)
  file("data/real.csv", 9)
  file("previews/real.html", 9)
  const data = (target: string) => dataCandidates(target, { now: NOW, days: 3, protectedNames: new Set() }).map(({ rel }) => rel)
  assert.deepEqual(handoffs(join(dir, "from-workers"), [[12, "MERGED"]]), ["real.md:nonconforming"])
  assert.deepEqual(data(join(dir, "data")), ["real.csv"])
  assert.deepEqual(rels(previewCandidates(join(dir, "previews"), [], new Map(), new Set(), host)), ["real.html:preview-stale"])
  assert.deepEqual(handoffs(link("linked-workers", outside, 9)), [])
  assert.deepEqual(data(link("linked-data", outside, 9)), [])
})

test("pr-<번호> 폴더는 PR 이 열려 있거나 상태를 모르면 오래돼도 남기고, 이름 꼴이 다른 것만 기한으로 옮긴다", () => {
  for (const rel of ["pr-78/body.md", "pr-79/body.md", "pr-78-notes/body.md", "pr-80"]) file(rel, 9)
  assert.deepEqual(handoffs(dir, [[78, "OPEN"]]), ["pr-78-notes:nonconforming", "pr-80:nonconforming"])
})

test("pending 폴더는 안의 것이 모두 오래돼도 통째로 옮기지 않고, 워크트리가 없는 것만 하나씩 옮긴다", () => {
  for (const name of ["alive", "gone"]) file(`pending/${name}/body.md`, 9)
  const stamp = new Date(NOW - 9 * DAY)
  utimesSync(join(dir, "pending"), stamp, stamp)
  assert.deepEqual(handoffs(dir, [], ["alive"]), ["pending/gone:stale"])
})

test("from-workers 와 data 의 낱개 파일은 정확히 기한이 된 때까지 남기고 넘으면 옮긴다", () => {
  file("loose.csv", 3)
  const data = (now: number) => dataCandidates(dir, { now, days: 3, protectedNames: new Set() }).map(({ rel }) => rel)
  assert.deepEqual([handoffs(dir), data(NOW)], [[], []])
  assert.deepEqual([handoffs(dir, [], [], NOW + 1), data(NOW + 1)], [["loose.csv:nonconforming"], ["loose.csv"]])
})

test("닫힌 카드는 정확히 30분이 된 때부터 미리보기를 지키지 않고, 닫힌 시각이 없거나 읽지 못하면 계속 지킨다", () => {
  const at = file("item/body.md", 0)
  const judge = (closedAt: string | null, now = NOW) => rels(previewCandidates(dir, [{ ...card("item", "used", at), closedAt }], new Map(), new Set(), { ...host, now }))
  const closedAt = new Date(NOW - PREVIEW_GRACE_MS).toISOString()
  assert.deepEqual(judge(closedAt, NOW - 1), [])
  assert.deepEqual(judge(closedAt), ["item:approval-closed"])
  for (const unknown of [null, "어제"]) assert.deepEqual(judge(unknown), [], String(unknown))
})

test("진행 중인 지시서가 from-workers 안의 글이면 orch 폴더를 링크로 이어 경로가 달라 보여도 그 항목을 남긴다", () => {
  const inFolder = file("real/from-workers/pr-12/review.md", 0)
  const linked = join(link("linked", join(dir, "real"), 0), "from-workers/pr-12")
  const real = dirname(inFolder)
  assert.match(liveSpecHold({ path: linked, rel: "pr-12" }, new Set([realpathSync(inFolder)])), /review\.md/)
  assert.match(liveSpecHold({ path: real, rel: "pr-12" }, new Set([join(linked, "review.md")])), /review\.md/)
})

test("열린 카드의 미리보기는 previews 폴더, 중간 폴더, 파일이 링크여도 옮기지 않는다", () => {
  const body = file("previews/item/body.md", 9)
  const previews = join(dir, "previews")
  const linked = link("linked", previews, 9)
  file("elsewhere.md", 9)
  link("previews/item-link/body.md", join(dir, "elsewhere.md"), 9)
  const stamp = new Date(NOW - 9 * DAY)
  utimesSync(join(previews, "item-link"), stamp, stamp)
  const judge = (root: string, path: string) => rels(previewCandidates(root, [card("c", "open", path)], new Map(), new Set(), host))
  assert.deepEqual(judge(linked, realpathSync(body)), ["item-link:preview-stale"], "previews 폴더가 링크다")
  assert.deepEqual(judge(previews, join(linked, "item-link/body.md")), ["item:preview-stale"], "카드의 경로가 링크를 지나고 파일도 링크다")
})

test("열린 HTML 카드의 원문이 data 폴더에 있으면 그 폴더를 지키고, 미리보기가 없는 카드는 건너뛴다", () => {
  const source = file("data/item-a/plan.md", 9)
  const html = file("previews/plan.html", 9)
  const entries = [
    { ...card("cmd", "open", html), kind: "command" as const, preview: null },
    { ...card("plan", "open", html), preview: { path: html, sha256: "x", source: { path: source, sha256: "y" } } },
  ]
  assert.deepEqual(heldDataFolderNames(join(dir, "data"), entries, host), new Set(["item-a"]))
})

test(".keep 에 풀어 쓴 한글(NFD)로 적어도 모아 쓴 이름(NFC)의 폴더를 남긴다", () => {
  file(`${"보고서".normalize("NFC")}/a.md`, 9)
  writeFileSync(join(dir, ".keep"), "보고서".normalize("NFD"))
  assert.deepEqual(rels(previewCandidates(dir, [], new Map(), keepNames(dir), host)), [])
})

test("만료 카드가 가리키는 이름 가운데 하나라도 옮기지 못했으면 그 카드를 닫지 않는다", () => {
  const entry = card("item", "approved", join(dir, "a.html"), { pressedDays: 5 })
  const lines: string[] = []
  const expire = (failed: string[]) => expireApprovals(dir, [{ entry, names: ["a.html", "a.md", NFC] }], new Set(failed), 3, false, (line) => lines.push(line))
  expire(["a.md"])
  expire([NFD])
  assert.deepEqual(lines, [])
  expire([])
  assert.deepEqual(lines, ["APPROVAL-EXPIRED item run-1 item 제목"])
})

const retained = (path: string): RetentionCandidate => ({ path, rel: "item", reason: "stale", pr: null })

// 이름 바꾸기를 그 오류로 실패시킨다
function failRename(t: TestContext, code: string): void {
  const mocked = t.mock.method(fs, "renameSync", () => {
    throw Object.assign(new Error(code), { code })
  })
  syncBuiltinESMExports()
  t.after(() => {
    mocked.mock.restore()
    syncBuiltinESMExports()
  })
}

test("휴지통에 같은 이름이 이미 있으면 덮어쓰지 않고 다음 번호로 옮긴다", () => {
  const trash = join(dir, "trash")
  file("trash/data/item", 0)
  file("trash/data/item.2", 0)
  const source = file("item/body.md", 0)
  writeFileSync(source, "새 자료")
  assert.equal(moveRetained(retained(dirname(source)), trash, "data"), join(trash, "data/item.3"))
  assert.deepEqual(readdirSync(join(trash, "data")), ["item", "item.2", "item.3"])
  assert.equal(readFileSync(join(trash, "data/item"), "utf8"), "x")
  assert.equal(readFileSync(join(trash, "data/item.3/body.md"), "utf8"), "새 자료")
})

test("휴지통이 다른 볼륨이면 링크와 수정 시각까지 그대로 복사한 뒤에만 원본을 지운다", (t) => {
  const source = dirname(file("item/body.md", 9))
  symlinkSync("body.md", join(source, "link"))
  failRename(t, "EXDEV")
  const target = moveRetained(retained(source), join(dir, "trash"), "data")
  assert.equal(readFileSync(join(target, "body.md"), "utf8"), "x")
  assert.ok(Math.abs(statSync(join(target, "body.md")).mtimeMs - (NOW - 9 * DAY)) < 1000)
  assert.equal(readlinkSync(join(target, "link")), "body.md")
  assert.equal(existsSync(source), false)
})

test("폴더 안의 어느 파일이든 최근에 바뀌었거나 읽지 못하면 이름 순서와 상관없이 폴더를 남긴다", (t) => {
  for (const name of ["fresh", "locked", "stale"]) for (const child of ["a.md", "z.md"]) file(`${name}/${child}`, 9)
  const now = new Date(NOW)
  utimesSync(join(dir, "fresh/a.md"), now, now)
  const real = fs.lstatSync
  const mocked = t.mock.method(fs, "lstatSync", ((path: string) => {
    if (path === join(dir, "locked/a.md")) throw Object.assign(new Error("EACCES"), { code: "EACCES" })
    return real(path)
  }) as typeof fs.lstatSync)
  syncBuiltinESMExports()
  try {
    assert.deepEqual(rels(previewCandidates(dir, [], new Map(), new Set(), host)), ["stale:preview-stale"])
  } finally {
    mocked.mock.restore()
    syncBuiltinESMExports()
  }
})

test("다른 낱말의 끝이 pr- 인 이름은 PR 번호로 읽지 않아, 그 번호의 PR 이 머지돼도 기한까지 남긴다", () => {
  file("expr-12/body.md", 0)
  file("review_pr-12/body.md", 0)
  assert.deepEqual(handoffs(dir, [[12, "MERGED"]]), ["review_pr-12:pr-closed"])
})

test("진행 중인 지시서가 가리키는 이름에 괄호나 더하기 같은 글자가 있어도 남긴다", () => {
  const spec = file("spec-follow.md", 0)
  for (const rel of ["compare (1).md", "a+b", "[draft]"]) {
    writeFileSync(spec, `자료: \`.orch/from-workers/${rel}\``)
    assert.match(liveSpecHold({ path: join(dir, "from-workers", rel), rel }, new Set([spec])), /spec-follow\.md/, rel)
  }
})

test("다른 이유로 옮기지 못하면 원본을 남기고 휴지통에 사본도 만들지 않는다", (t) => {
  const source = file("item/body.md", 0)
  failRename(t, "EACCES")
  assert.throws(() => moveRetained(retained(dirname(source)), join(dir, "trash"), "data"), /EACCES/)
  assert.deepEqual([existsSync(source), existsSync(join(dir, "trash/data/item"))], [true, false])
})

const NFC = "보고서".normalize("NFC")
const NFD = "보고서".normalize("NFD")

// 그 경로를 읽을 때만 그 오류로 실패시킨다
function failRead(t: TestContext, method: "readdirSync" | "readFileSync", target: string, code: string): void {
  const real = fs[method] as (...args: unknown[]) => unknown
  const mocked = t.mock.method(fs, method, ((path: unknown, ...rest: unknown[]) => {
    if (path === target) throw Object.assign(new Error(code), { code })
    return real(path, ...rest)
  }) as never)
  syncBuiltinESMExports()
  t.after(() => {
    mocked.mock.restore()
    syncBuiltinESMExports()
  })
}

test("합친 항목이 끝나지 않았으면 합치면서 없어진 id 도 그 상태로 넣고, 끝났거나 자기 항목이 있으면 넣지 않는다", () => {
  const statuses = itemStatuses([
    { id: "host", status: "wait", absorbed: ["old", "own", 1, "", `${NFD}-old`] },
    { id: "own", status: "done" },
    { id: "ended", status: "done", absorbed: ["gone"] },
    { id: "blank" },
    { id: 326, status: "doing" },
    { id: NFD, status: "doing" },
    { id: NFC, status: "done" },
    null,
  ])
  assert.deepEqual(
    [...statuses],
    [
      ["host", "wait"],
      ["own", "done"],
      ["ended", "done"],
      ["blank", null],
      ["326", "doing"],
      [NFC, "doing"],
      ["old", "wait"],
      [`${NFC}-old`, "wait"],
    ],
  )
})

test("한글 이름의 정규형이 보드 항목 id, 승인 카드, 워크트리, 보호 이름, 지시서의 글과 달라도 남기고, 가리키는 것이 없으면 옮긴다", () => {
  for (const [disk, written] of [
    [NFC, NFD],
    [NFD, NFC],
  ]) {
    // 위 폴더의 이름도 다른 꼴로 적은 경로로 가리킨다
    const [at, other] = [disk, written].map((form) => `${disk === NFC ? "nfc" : "nfd"}-${form}`)
    const root = join(dir, at)
    file(`${at}/previews/${disk}-v2/a.md`, 9)
    file(`${at}/pending/${disk}/a.md`, 9)
    file(`${at}/data/${disk}/a.md`, 9)
    const previews = join(root, "previews")
    const data = (names: string[]) => dataCandidates(join(root, "data"), { now: NOW, days: 3, protectedNames: new Set(names) }).map(({ rel }) => rel)
    const judge = (entries: Approval[], id: string) => rels(previewCandidates(previews, entries, new Map([[id, "doing"]]), new Set(), host))
    const open = card("c", "open", join(dir, other, "previews", `${written}-v2`, "a.md"))
    const stale = `${disk}-v2:preview-stale`
    assert.deepEqual([judge([], written), judge([], "다른 항목")], [[], [stale]], `${at} 보드 항목`)
    assert.deepEqual(judge([open], "다른 항목"), [], `${at} 승인 카드`)
    assert.deepEqual(
      [handoffs(root, [], [written]).filter((rel) => rel.startsWith("pending")), handoffs(root).filter((rel) => rel.startsWith("pending"))],
      [[], [`pending/${disk}:stale`]],
      `${at} 워크트리`,
    )
    assert.deepEqual([data([written]), data([])], [[], [disk]], `${at} 보호 이름`)
    assert.deepEqual(heldDataFolderNames(join(root, "data"), [card("d", "open", join(dir, other, "data", written, "a.md"))], host), new Set([NFC]))
    const spec = file(`${at}/spec-follow.md`, 0)
    writeFileSync(spec, `자료: from-workers/${written}/a.md`)
    const hold = (rel: string) => liveSpecHold({ path: join(root, "from-workers", rel), rel }, new Set([spec]))
    assert.match(hold(disk), /spec-follow\.md/, `${at} 지시서`)
    assert.equal(hold(`${disk}-x`), "")
    const within = (name: string) => liveSpecHold({ path: join(root, "from-workers", disk), rel: disk }, new Set([join(root, "from-workers", name, "review.md")]))
    assert.match(within(written), /review\.md/, `${at} 지시서의 자리`)
    assert.equal(within("다른 것"), "")
  }
})

test("닫힌 카드가 가리키는 이름은 정규형까지 같아야 기한 없이 옮긴다", () => {
  file(`${NFD}/a.md`, 0)
  const judge = (name: string) => rels(previewCandidates(dir, [card("c", "used", join(dir, name, "a.md"), { closedMin: 120 })], new Map(), new Set(), host))
  const closed = [`${NFD}:approval-closed`]
  // macOS 는 두 꼴의 경로를 같은 파일로 열어, 다른 꼴로 적은 카드도 디스크의 이름으로 풀린다
  const sameFile = existsSync(join(dir, NFC, "a.md"))
  assert.deepEqual([judge(NFC), judge(NFD)], [sameFile ? closed : [], closed])
})

test("하위 폴더의 목록을 읽지 못하면 최근 파일이 있는지 몰라 그 폴더를 남긴다", (t) => {
  file("item/sub/fresh.md", 0)
  file("other/sub/old.md", 9)
  const stamp = new Date(NOW - 9 * DAY)
  for (const rel of ["item/sub", "item", "other"]) utimesSync(join(dir, rel), stamp, stamp)
  failRead(t, "readdirSync", join(dir, "item/sub"), "EACCES")
  assert.deepEqual(rels(previewCandidates(dir, [], new Map(), new Set(), host)), ["other:preview-stale"])
  assert.deepEqual(handoffs(dir), ["other:nonconforming"])
  assert.deepEqual(
    dataCandidates(dir, { now: NOW, days: 3, protectedNames: new Set() }).map(({ rel }) => rel),
    ["other"],
  )
})

test("훑는 사이 지워진 하위 폴더 때문에 기한이 지난 폴더를 남기지 않는다", (t) => {
  file("item/sub/old.md", 9)
  const stamp = new Date(NOW - 9 * DAY)
  utimesSync(join(dir, "item"), stamp, stamp)
  failRead(t, "readdirSync", join(dir, "item/sub"), "ENOENT")
  assert.deepEqual(rels(previewCandidates(dir, [], new Map(), new Set(), host)), ["item:preview-stale"])
})

test("진행 중인 지시서가 있는데 읽지 못하면 무엇을 가리키는지 몰라 남기고, 지워진 지시서는 넘긴다", (t) => {
  const spec = file("spec-follow.md", 0)
  writeFileSync(spec, "자료: from-workers/pr-12")
  const hold = (path: string) => liveSpecHold({ path: join(dir, "from-workers/pr-12"), rel: "pr-12" }, new Set([path]))
  failRead(t, "readFileSync", spec, "EACCES")
  assert.equal(hold(spec), "진행 중인 지시서 spec-follow.md 를 읽지 못했다")
  assert.equal(hold(join(dir, "gone.md")), "")
})
