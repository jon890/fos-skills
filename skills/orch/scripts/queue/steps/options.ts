// 머지 큐 옵션과 사용법 검사.

import { groupMap, parseSharedGroup } from "../../core/overlap.ts"
import { QUEUE_VALUE_OPTIONS } from "../../core/queue-options.ts"
import { optionValue } from "../../lib/args.ts"
import { BATCH_OPTION, BATCH_RESUME_OPTION } from "../../lib/queue/batch-entry.ts"
import { BATCH_ID } from "../../core/batches.schema.ts"
import type { Options } from "./model.ts"
import { Usage } from "./model.ts"
import { isDigits, splitNames } from "./runtime.ts"

export const DECLINED_BOT_OPTION = "--declined-bot"
const ALLOW_LOCAL_VALUE = /^([1-9][0-9]*):([0-9a-f]{12}):(.*)$/s
const READ_HEAD_VALUE = /^([1-9][0-9]*):([0-9a-f]{40})$/
const DECLINED_BOT_VALUE = /^([1-9][0-9]*):([A-Za-z0-9_+=/-]+):(run_[A-Za-z0-9]+):(msg_[A-Za-z0-9]+)$/

export function parseArgs(argv: string[], command: "merge" | "gate" = "merge"): Options {
  const o: Options = {
    repo: ".",
    method: "merge",
    threadsCmd: "",
    checkTimeout: "60",
    missingTimeout: "5",
    reviewTimeout: "20",
    required: [],
    allowFail: [],
    declinedBot: [],
    allowLocal: [],
    upToDate: false,
    upToDateWhen: "always",
    sharedPaths: "",
    sharedGroups: [],
    unitPrefix: "modules/",
    unitGroups: [],
    keepBranch: false,
    sweep: true,
    sweepArgs: [],
    overlap: false,
    verifyWhen: "overlap",
    docsGlob: "",
    updateDocs: false,
    continueOnHold: true,
    pollMinSec: "60",
    pollMaxSec: "300",
    ciExpectedSec: "",
    copyDir: "",
    lastOfTask: [],
    readHeads: [],
    chains: [],
    items: [],
  }
  let i = 0
  while (i < argv.length) {
    const arg = argv[i]
    if (arg === "-h" || arg === "--help") throw new Usage("")
    if (arg === "--max-wait" && command === "gate") {
      const value = Number(argv[++i])
      if (!isDigits(argv[i] ?? "") || !Number.isSafeInteger(value) || value < 1) {
        throw new Usage("--max-wait 는 1 이상의 정수(초)다")
      }
      o.maxWait = value
      i++
      continue
    }
    if (arg === "--not-main" || arg.startsWith("--not-main=")) {
      const value = arg.startsWith("--not-main=") ? arg.slice("--not-main=".length) : argv[++i]
      if (value === undefined) throw new Usage("--not-main 에 이유가 없다")
      o.notMain = value
      i++
      continue
    }
    if (arg === DECLINED_BOT_OPTION || QUEUE_VALUE_OPTIONS.includes(arg)) {
      const value = i + 1 < argv.length ? argv[i + 1] : ""
      if (!value) throw new Usage(`${arg} 에 값이 없다`)
      i += 2
      if (arg === "--repo") o.repo = value
      else if (arg === "--method") o.method = value
      else if (arg === "--threads-cmd") o.threadsCmd = value
      else if (arg === "--check-timeout") o.checkTimeout = value
      else if (arg === "--missing-timeout") o.missingTimeout = value
      else if (arg === "--review-timeout") o.reviewTimeout = value
      else if (arg === "--required") o.required.push(...splitNames(value))
      else if (arg === "--required-check") o.required.push(value)
      else if (arg === "--allow-fail") o.allowFail.push(...splitNames(value))
      else if (arg === "--allow-fail-check") o.allowFail.push(value)
      else if (arg === DECLINED_BOT_OPTION) {
        const matched = DECLINED_BOT_VALUE.exec(value)
        if (!matched) throw new Usage(`${DECLINED_BOT_OPTION} 은 PR번호:지적ID:RunID:질문ID 형식이다`)
        const [, pr, finding, run, question] = matched
        o.declinedBot.push({ pr, finding, run, question })
      } else if (arg === "--allow-local") {
        const matched = ALLOW_LOCAL_VALUE.exec(value)
        if (!matched) throw new Usage("--allow-local 은 PR번호:상태값:이유 형식이다. 상태값은 막은 줄에 나온다")
        const reason = matched[3].replace(/\s+/g, " ").trim()
        if (!reason) throw new Usage("--allow-local 의 이유는 비울 수 없다")
        o.allowLocal.push({ pr: matched[1], state: matched[2], reason })
      } else if (arg === "--review-cap-ack") {
        const reason = value.trim()
        if (!reason) throw new Usage("--review-cap-ack 의 이유는 비울 수 없다")
        o.reviewCapAck = reason
      } else if (arg === "--up-to-date-when") o.upToDateWhen = value
      else if (arg === "--shared-paths") o.sharedPaths = value
      else if (arg === "--shared-group") o.sharedGroups.push(value)
      else if (arg === "--unit-prefix") o.unitPrefix = value
      else if (arg === "--unit-group") o.unitGroups.push(value)
      else if (arg === "--verify-merged-when") o.verifyWhen = value
      else if (arg === "--docs-glob") o.docsGlob = o.docsGlob ? `${o.docsGlob},${value}` : value
      else if (arg === "--copy-dir") o.copyDir = value
      else if (arg === "--sweep-arg") o.sweepArgs.push(value)
      else if (arg === "--last-of-task") o.lastOfTask.push(value)
      else if (arg === "--read-head") {
        const matched = READ_HEAD_VALUE.exec(value)
        if (!matched) throw new Usage("--read-head 는 PR번호:40자리 커밋 SHA 형식이다")
        o.readHeads.push({ pr: matched[1], head: matched[2] })
      } else if (arg === "--chain") o.chains.push(value.split(","))
      else if (arg === "--poll-min-sec") o.pollMinSec = value
      else if (arg === "--poll-max-sec") o.pollMaxSec = value
      else if (arg === "--ci-expected-sec") o.ciExpectedSec = value
      else if (arg === BATCH_RESUME_OPTION) o.batchResume = value
      continue
    }
    if (arg === "--wait" && command === "gate") o.wait = true
    else if (arg === "--require-up-to-date") o.upToDate = true
    else if (arg === "--keep-branch") o.keepBranch = true
    else if (arg === "--continue-on-hold") o.continueOnHold = true
    else if (arg === "--stop-on-hold") o.continueOnHold = false
    else if (arg === "--stop-on-overlap") o.overlap = true
    else if (arg === "--update-docs-on-overlap") o.updateDocs = o.overlap = true
    else if (arg === "--no-sweep") o.sweep = false
    else if (arg === BATCH_OPTION && command === "merge") o.batch = true
    else if (arg.startsWith("-")) throw new Usage(`모르는 옵션: ${arg}`)
    else o.items.push(arg)
    i += 1
  }
  return validate(o)
}

// 인자 목록의 Run(`--run X` 또는 `--run=X`). 여럿이면 받는 명령(cleanup-sweep, finish-pr 의 parseArgs)처럼 마지막 값이다. 없거나 비었으면 undefined 다.
// 머지 큐와 merge-with-finish 는 정리 인자와 마무리 인자의 Run 을 이 함수로 읽는다. 따로 읽으면 한 꼴을 놓쳐 알림과 정리가 다른 Run 으로 간다
export function runArg(args: string[]): string | undefined {
  return optionValue(args, "--run") || undefined
}

// 묶음 하나는 한 번의 CI 와 머지로 끝나 PR 마다 다르게 다루는 옵션을 받지 않는다. 기록을 읽어 PR 을 정하는 --batch-resume 은 PR 도 받지 않는다
function batchProblem(o: Options): string | null {
  if (o.batchResume !== undefined) {
    if (o.batch) return `${BATCH_RESUME_OPTION} 은 ${BATCH_OPTION} 와 함께 쓰지 않는다`
    if (!BATCH_ID.test(o.batchResume)) return `${BATCH_RESUME_OPTION} 은 묶음 id 를 받는다: ${o.batchResume}`
    return o.items.length > 0 ? `${BATCH_RESUME_OPTION} 은 묶음 기록의 PR 을 이어 가므로 PR 번호를 함께 받지 않는다` : null
  }
  if (!o.batch) return null
  if (o.items.some((item) => item.includes(":"))) return `${BATCH_OPTION} 는 머지 전 명령(PR:명령)을 받지 않는다. before-merge 핸들러를 쓴다`
  if (o.chains.length > 0) return `${BATCH_OPTION} 는 --chain 과 함께 쓰지 않는다`
  if (!o.continueOnHold) return `${BATCH_OPTION} 는 --stop-on-hold 와 함께 쓰지 않는다`
  const items = new Set(o.items)
  return items.size !== o.items.length ? `${BATCH_OPTION} 에 같은 PR 을 두 번 주었다` : null
}

export function validate(o: Options): Options {
  const batch = batchProblem(o)
  if (batch) throw new Usage(batch)
  if (o.items.length === 0 && o.batchResume === undefined) throw new Usage("")
  if (!["merge", "squash", "rebase"].includes(o.method)) throw new Usage("--method 는 merge, squash, rebase 중 하나다")
  if (!isDigits(o.checkTimeout)) throw new Usage("--check-timeout 은 분 단위 정수다")
  if (!isDigits(o.missingTimeout)) throw new Usage("--missing-timeout 은 분 단위 정수다")
  if (!isDigits(o.reviewTimeout)) throw new Usage("--review-timeout 은 분 단위 정수다")
  for (const [name, value] of [
    ["--poll-min-sec", o.pollMinSec],
    ["--poll-max-sec", o.pollMaxSec],
    ["--ci-expected-sec", o.ciExpectedSec || "1"],
  ]) {
    if (!isDigits(value) || Number(value) < 1) throw new Usage(`${name} 는 1 이상의 정수(초)다`)
  }
  if (Number(o.pollMinSec) > Number(o.pollMaxSec)) throw new Usage("--poll-min-sec 는 --poll-max-sec 보다 클 수 없다")
  if (!["overlap", "code", "always"].includes(o.verifyWhen)) throw new Usage("--verify-merged-when 은 overlap, code, always 중 하나다")
  if (!["always", "overlap", "risky"].includes(o.upToDateWhen)) throw new Usage("--up-to-date-when 은 always, overlap, risky 중 하나다")
  if (o.upToDateWhen === "risky" && !o.upToDate) throw new Usage("--up-to-date-when risky 는 --require-up-to-date 와 함께 쓴다")
  if (o.upToDateWhen === "overlap") {
    if (!o.upToDate) throw new Usage("--up-to-date-when overlap 은 --require-up-to-date 와 함께 쓴다")
  } else if (o.sharedPaths || o.sharedGroups.length > 0 || o.unitGroups.length > 0) {
    throw new Usage("--shared-paths, --shared-group, --unit-group 은 --up-to-date-when overlap 과 함께 쓴다")
  }
  for (const group of o.sharedGroups) {
    try {
      parseSharedGroup(group)
    } catch (e) {
      throw new Usage(`--shared-group: ${(e as Error).message}`)
    }
  }
  // 핸들러 파일이 있어야 하는 옵션은 preflight 가 본다
  if (o.updateDocs && !o.docsGlob) throw new Usage("--update-docs-on-overlap 은 --docs-glob 이 필요하다")
  if (o.required.some((name) => /["\\]/.test(name))) throw new Usage("--required 에 따옴표나 역슬래시를 넣을 수 없다")
  if (o.allowFail.some((name) => /["\\]/.test(name))) throw new Usage("--allow-fail 에 따옴표나 역슬래시를 넣을 수 없다")
  for (const name of o.allowFail) {
    if (o.required.includes(name)) {
      throw new Usage(`--allow-fail 의 ${name} 는 --required 에도 있다. 필수 체크의 실패는 허용할 수 없다`)
    }
  }
  try {
    groupMap(o.unitGroups.map((group) => group.split(",")))
  } catch (e) {
    throw new Usage(`--unit-group: ${(e as Error).message}`)
  }
  for (const item of o.items) {
    if (!isDigits(item.split(":")[0])) throw new Usage(`PR 번호가 아니다: ${item}`)
  }
  const queued = o.items.map((item) => item.split(":")[0])
  const findings = new Set<string>()
  for (const { pr, finding } of o.declinedBot) {
    if (!queued.includes(pr)) throw new Usage(`${DECLINED_BOT_OPTION} 의 ${pr} 은 큐에 없는 PR 이다`)
    const key = `${pr}:${finding}`
    if (findings.has(key)) throw new Usage(`${DECLINED_BOT_OPTION} 에 ${key} 이 겹친다`)
    findings.add(key)
  }
  for (const { pr } of o.allowLocal) if (!queued.includes(pr)) throw new Usage(`--allow-local 의 ${pr} 은 큐에 없는 PR 이다`)
  for (const n of o.lastOfTask) {
    if (!queued.includes(n)) throw new Usage(`--last-of-task ${n} 는 큐에 없는 PR 이다`)
  }
  const chained = new Set<string>()
  for (const chain of o.chains) {
    const label = chain.join(",")
    if (chain.length < 2 || !chain.every(isDigits)) throw new Usage(`--chain ${label} 은 PR 번호 둘 이상을 쉼표로 잇는다`)
    for (const n of chain) {
      if (!queued.includes(n)) throw new Usage(`--chain ${label} 의 ${n} 는 큐에 없는 PR 이다`)
      if (chained.has(n)) throw new Usage(`--chain ${label} 의 ${n} 는 다른 묶음에도 있다`)
      chained.add(n)
    }
    const order = chain.map((n) => queued.indexOf(n))
    if (order.some((at, i) => i > 0 && at <= order[i - 1])) throw new Usage(`--chain ${label} 은 큐의 순서와 같게 적는다`)
  }
  return o
}
