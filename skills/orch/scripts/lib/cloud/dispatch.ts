// 대기 목록에 남은 표시한 작업을 클라우드 세션에서 시작하고, 시작하다 끊긴 작업을 복구한다. 상주 루프의 대기열 단계만 재시도 잠금 안에서 부른다.
// 설계: docs/features/orch/cloud-session-launch/design.md 의 「실패와 일관성」.
//
// 순서  대기 목록 잠금 안에서 기록(starting)을 먼저 쓰고 항목을 뺀다. 실행 시각은 터미널을 열기 직전에 적는다.
//       그 뒤에 끊기면 세션이 생겼을 수 있어 다시 시작하지 않는다.
// 시작 전에 막히면 항목을 그대로 두고 이유를 cloudBlocked 에 적는다. 다음 틱에 다시 본다.
// 세션이 없는 것을 확인한 실패는 항목을 되돌리고 이유를 cloudReturned 에 적는다. 그 항목은 맥에서만 기다린다.
import { readFileSync } from "node:fs"
import { lintSpecs, renderFinding, fixedRecommend } from "../../spec/spec-lint.ts"
import { handlerFile } from "../coordinator/events.ts"
import { handoffHold } from "../distribution/handoff-hold.ts"
import { claimStartRefusal } from "../launch/claim-start.ts"
import { editLaunchWaits, launchWaits, type LaunchWait } from "../launch/launch-queue.ts"
import { shortResource } from "../machine/machine-capacity.ts"
import { commonRefOf, readCommonDocument } from "../spec/common-document.ts"
import { liveSpecPaths } from "../spec/spec.ts"
import { readSpecFrontmatter, type SpecFrontmatter } from "../spec/spec-frontmatter.ts"
import { cloudBoardItem, cloudIssue, linkCloudIssue } from "./board.ts"
import { cloudEnabled, cloudSpecProblems, cloudVerdict, noteActive, roomLeft, withCloudLock, type CloudAccount, type Verdict } from "./gate.ts"
import { cloudPrompt } from "./prompt.ts"
import { cloudRecords, editCloudRecords, failCloud, newCloudRecord, updateCloudRecord } from "./records.ts"
import { refreshClone, startCloudSession, type CloudStart, type StartInput } from "./start.ts"

type Say = (line: string) => void

// ---- 복구 ----

export const needsRecovery = (repo: string): boolean => cloudRecords(repo).some((row) => row.state === "starting" || row.returning)

// 되돌린 항목은 클라우드 표시를 빼고 등록했던 자리에 넣는다. 항목을 먼저 넣고 표시를 지워, 사이에 끊겨도 항목이 사라지지 않는다
async function returnRows(repo: string): Promise<void> {
  const back = cloudRecords(repo).filter((row) => row.returning)
  if (back.length === 0) return
  await editLaunchWaits(repo, (rows) => {
    for (const record of back) {
      if (rows.some((row) => row.id === record.id)) continue
      const { cloud: _cloud, cloudPending: _pending, cloudBlocked: _blocked, ...row } = record.row
      const at = rows.findIndex((other) => other.registeredAt > row.registeredAt)
      rows.splice(at < 0 ? rows.length : at, 0, { ...row, cloudReturned: record.failure ?? "이유를 읽지 못했다" })
    }
  })
  editCloudRecords(repo, (rows) => {
    for (const row of rows) if (back.some((record) => record.id === row.id)) row.returning = false
  })
}

export async function recoverClouds(repo: string, now: number): Promise<void> {
  const records = cloudRecords(repo)
  if (records.length === 0) return
  // 기록을 쓰고 항목을 빼기 전에 끊겼다. 끝난 기록의 항목은 되돌아온 것이라 둔다
  const held = new Set(records.filter((row) => row.state !== "ended").map((row) => row.id))
  if (launchWaits(repo).some((row) => held.has(row.id))) {
    await editLaunchWaits(repo, (rows) => {
      for (let at = rows.length - 1; at >= 0; at--) if (held.has(rows[at].id)) rows.splice(at, 1)
    })
  }
  if (records.some((row) => row.state === "starting")) {
    editCloudRecords(repo, (rows) => {
      for (const row of rows.filter((entry) => entry.state === "starting")) {
        if (row.launchedAt === null) failCloud(row, "터미널을 열기 전에 루프가 멈췄다", now)
        else {
          row.state = "running"
          row.note = "시작 결과를 적기 전에 루프가 멈춰 세션이 생겼는지 모른다"
        }
      }
    })
  }
  await returnRows(repo)
}

// ---- 시작 ----

type Ready = { meta: SpecFrontmatter; title: string; body: string; text: string; common: string; dir: string; base: string; account: CloudAccount; settings: Parameters<typeof roomLeft>[0] }

function optionValue(args: string[], name: string): string | null {
  const end = args.includes("--") ? args.indexOf("--") : args.length
  const at = args.slice(0, end).findLastIndex((word) => word === name || word.startsWith(`${name}=`))
  if (at < 0) return null
  return args[at] === name ? (args[at + 1] ?? null) : args[at].slice(name.length + 1)
}

// 시작 직전의 확인. 기다리는 동안 지시서, 맡음, 인계, 한도가 바뀔 수 있어 모두 다시 본다. 네트워크를 쓰는 확인은 뒤에 둔다
async function ready(repo: string, row: LaunchWait, now: number, log: Say): Promise<Verdict<Ready>> {
  const no = (reason: string) => ({ ok: false as const, reason })
  if (handlerFile("before-launch", repo)) return no("before-launch 핸들러가 있는 저장소는 맥에서만 띄운다. 핸들러가 볼 워크트리가 없다")
  let text: string
  try {
    text = readFileSync(row.spec!, "utf8")
  } catch (error) {
    return no(`지시서를 읽지 못했다: ${(error as Error).message}`)
  }
  const spec = readSpecFrontmatter(text)
  if (spec.format !== "frontmatter" || !spec.meta.cloud) return no("지시서에 cloud 표시가 없거나 형식이 틀렸다")
  const { meta } = spec
  const hold = handoffHold(repo, { item: row.item, branch: meta.branch })
  if (hold) return no(`${hold.item} 은 인계 준비 중이다(${hold.handoff})`)
  const verdict = cloudVerdict(repo, meta.worker.model, now)
  if (!verdict.ok) return verdict
  const [problem] = cloudSpecProblems(meta, verdict.base)
  if (problem) return no(problem.text)
  const active = [...(liveSpecPaths(row.run ?? null) ?? [])].filter((file) => file !== row.spec)
  const acked = optionValue(row.args, "--lint-ack") !== null
  const found = lintSpecs({ repo, specs: [row.spec!], active, base: verdict.base, recommend: fixedRecommend(null) }).find((one) => one.blocking && (!acked || one.kind === "클라우드"))
  if (found) return no(`지시서 검사가 막았다: ${renderFinding(found)}`)
  const claim = await claimStartRefusal(repo, row.item ?? meta.board.id, { out: log, err: log })
  if (claim) return no(claim)
  const common = readCommonDocument(repo, { file: commonRefOf(row.spec!, repo) })
  if (common.errors.length) return no(`공통 지시서: ${common.errors[0]}`)
  const clone = refreshClone(verdict.slug, verdict.base)
  if (!clone.ok) return clone
  return { ok: true, meta, title: spec.title ?? meta.branch!, body: spec.body, text, common: common.text, dir: clone.dir, base: verdict.base, account: verdict.account, settings: verdict.settings }
}

// 자리를 잡는다. 머신 잠금 안에서 수를 세고, 대기 항목이 그대로일 때만 기록을 쓴 다음 항목을 뺀다
function reserve(repo: string, row: LaunchWait, input: Ready, now: number): Promise<Verdict> {
  return withCloudLock(async () => {
    const room = roomLeft(input.settings)
    if (!room.ok) return room
    noteActive(repo)
    return editLaunchWaits(repo, (rows): Verdict => {
      const at = rows.findIndex((entry) => entry.id === row.id)
      const own = rows[at]
      if (!own?.cloud || own.outcome || own.claimedAt !== undefined) return { ok: false, reason: "그 사이 대기 항목이 바뀌었다" }
      const { meta, title } = input
      const effort = meta.worker.effort ?? null
      editCloudRecords(repo, (records) => void records.push(newCloudRecord(own, { path: own.spec!, title, branch: meta.branch!, model: meta.worker.model, effort }, now)))
      rows.splice(at, 1)
      return { ok: true }
    })
  })
}

async function startOne(repo: string, row: LaunchWait, input: Ready, deps: Required<CloudDeps>): Promise<void> {
  const { now, log } = deps
  const name = optionValue(row.args, "--name") ?? row.id
  let item = row.item ?? null
  let linked = false
  try {
    item = cloudBoardItem(repo, { meta: input.meta, text: input.text, branch: input.meta.branch!, known: item, name }, log)
    linked = await linkCloudIssue(repo, item, row.cloud!.key, log)
  } catch (error) {
    log(`CLOUD-BOARD-FAIL ${row.id} ${(error as Error).message}`)
  }
  const issue = cloudIssue(repo, item, row.cloud!)
  const prompt = cloudPrompt({ id: row.id, meta: input.meta, title: input.title, body: input.body, common: input.common, base: input.base, issue })
  updateCloudRecord(repo, row.id, (record) => {
    record.item = item
    if (linked) record.issueKey = null
    record.launchedAt = now()
  })
  const { model, effort } = input.meta.worker
  const done = await deps.start({
    id: row.id,
    repo,
    dir: input.dir,
    account: input.account,
    model,
    effort: effort ?? null,
    prompt,
    onTerminal: (handle) => void updateCloudRecord(repo, row.id, (record) => void (record.terminal = handle)),
  })
  log(`CLOUD-START ${row.id} ${done.kind}${done.kind === "started" ? "" : ` ${done.reason}`}`)
  updateCloudRecord(repo, row.id, (record) => {
    if (done.kind === "none") return failCloud(record, done.reason, now())
    record.state = "running"
    if (done.kind === "started") record.url = done.url
    else record.note = done.reason
  })
  if (done.kind === "none") await returnRows(repo)
}

export type CloudDeps = {
  now?: () => number
  log?: Say
  short?: typeof shortResource
  start?: (input: StartInput) => Promise<CloudStart>
}

// 맥의 메모리나 worker 상한이 모자랄 때, 표시한 항목을 등록 순서대로 시작한다. 맨 앞이 아니어도 본다
export async function startCloudWaits(repo: string, given: CloudDeps = {}): Promise<void> {
  const deps = { now: Date.now, log: () => {}, short: shortResource, start: startCloudSession, ...given }
  const marked = (row: LaunchWait) => row.cloud && row.spec && row.command === "launch" && !row.outcome && row.claimedAt === undefined
  const rows = launchWaits(repo).filter(marked)
  if (rows.length === 0 || !cloudEnabled(repo) || (await deps.short()) === null) return
  for (const row of rows.sort((a, b) => a.registeredAt - b.registeredAt)) {
    const input = await ready(repo, row, deps.now(), deps.log)
    const taken = input.ok ? await reserve(repo, row, input, deps.now()) : input
    if (input.ok && taken.ok) {
      await startOne(repo, row, input, deps)
      continue
    }
    const { reason } = taken as { reason: string }
    if (row.cloudBlocked === reason) continue
    await editLaunchWaits(repo, (all) => {
      const own = all.find((entry) => entry.id === row.id)
      if (own?.cloud) own.cloudBlocked = reason
    })
  }
}
