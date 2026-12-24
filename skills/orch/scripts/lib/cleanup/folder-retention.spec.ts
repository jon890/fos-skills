// lib/cleanup/folder-retention.ts 의 previewCandidates(두 정리가 함께 쓰는 미리보기 판정)와 handoffCandidates 의 남길 이름(keep). 정리 명령을 거친 확인은
// cleanup-sweep-launched.spec.ts 와 handoff-cleanup.spec.ts 가 맡는다
import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { afterEach, beforeEach, test } from "node:test"
import type { Approval } from "../../core/approvals.ts"
import { dataCandidates, handoffCandidates, keepNames, liveSpecHold, PREVIEW_GRACE_MS, previewCandidates } from "./folder-retention.ts"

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
    ["item-a-x", "item-a.md"],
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
