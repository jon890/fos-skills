import { isObject } from "../../core/json.ts"
import { unknownProtection, type Protection } from "../../core/review-only.ts"
import { savedText } from "../fs.ts"
import { apiTarget } from "../github/gh.ts"
import type { Executor } from "../launch/isolated.ts"
import { batchHold } from "../queue/batch-guard.ts"
import type { StateFile } from "../state-layout.ts"
import { pauseReason } from "../worker/pause.ts"
import { notifiedFile, notifiedKey, type OpenPr } from "./conflicts.ts"
import { contractSettings, onlyContracts } from "./contract-merge.ts"
import { loadConfig } from "../config.ts"
import { localWorkHold } from "./local-work.ts"
import { mediate, reconcile } from "./mediate.ts"
import { lookupPr } from "./review-only.ts"
import type { Owner } from "./write-record.ts"
import type { Attempt } from "./write-record.schema.ts"

export type Subject = { number: number; url: string; head: string; branch: string; draft: boolean }
export type Conflict = { base: string; baseSha: string; files: string[] }
type Change = Conflict & { mergedBy?: string; action: "dispatch" | "merge-base" | "push"; id: string }
type Binding = { owner: Owner; executor: Executor; assignment: string; paused: boolean }

// 신뢰하는 실행기가 제공한다. bind는 현재 배정과 권한을 읽기만 한다.
// 후속 지시서 생성도 execute 안에서만 한다. 점검 결과는 작업자 입력으로 쓰지 않는다.
export type Inspection = {
  report: (line: string) => void
  review: (pr: Subject) => Promise<string>
  bind: (pr: Subject, change: Change | null) => Binding | null
}

export function inspectProtection(repo: string, pr: Subject): Protection {
  const base = apiTarget(pr.url)
  if (!base || pr.url.toLowerCase() !== `https://${base.host}/${base.slug}/pull/${pr.number}`.toLowerCase()) return unknownProtection("PR 주소를 확인하지 못했다")
  return lookupPr(repo, { ...base, number: pr.number }, undefined, { oid: pr.head, openOnly: true })
}

export function inspectionLine(pr: Subject, protection: Protection, detail: string) {
  return `${pr.url} ${pr.draft ? "Draft " : ""}보호 ${protection.status} · ${detail}${protection.reason ? " · 변경 보류 " + protection.reason : ""}`
}

function alreadySent(file: StateFile, key: string) {
  const rows: unknown = JSON.parse(savedText(file) ?? "{}")
  if (!isObject(rows)) throw new Error("충돌 발송 기록 오류")
  return (Object.hasOwn(rows, key) && rows[key] !== "orphan") || Object.hasOwn(rows, "unsure:" + key)
}

const outcomes = { completed: "완료", accepted: "접수 후 확인 중", unknown: "접수 확인 중", failed: "실패" }

function describe(row: Attempt) {
  return `${row.action} #${row.attempt} ${outcomes[row.outcome]}`
}

export function observePending(repo: string, pr: Subject, runtime: Inspection, protection: Protection) {
  const binding = runtime.bind({ number: pr.number, url: pr.url, head: pr.head, branch: pr.branch, draft: pr.draft }, null)
  if (!binding) return
  const result = reconcile(binding.owner, binding.executor, repo)
  if (result.attempt) runtime.report(inspectionLine(pr, protection, "기존 요청 " + describe(result.attempt)))
}

function request(repo: string, pr: Subject, change: Change, runtime: Inspection, file: StateFile, key: string) {
  const { action, id } = change
  const report = (detail: string, protection = inspectProtection(repo, pr)) => runtime.report(inspectionLine(pr, protection, detail))
  const binding = runtime.bind(structuredClone(pr), structuredClone(change))
  if (!binding) {
    report("변경 보류 · 격리 실행기 또는 담당을 확인하지 못했다")
    return false
  }
  const { owner, executor, assignment } = binding
  if (action === "push" && change.mergedBy !== assignment) {
    report("변경 보류 · 병합 뒤 담당이 바뀌었다")
    return false
  }
  const status = inspectProtection(repo, pr)
  if (status.status !== "꺼짐") {
    report("충돌 점검", status)
    return false
  }
  const base = apiTarget(pr.url)!
  let reason: string | null = null
  const holdReason = () => {
    const current = runtime.bind(structuredClone(pr), structuredClone(change))
    if (!current || current.assignment !== assignment || current.owner.owner !== owner.owner || current.owner.instance !== owner.instance) return "담당이 바뀌었다"
    if (current.paused !== false || binding.paused !== false || pauseReason(assignment)) return "배정 일시 중지"
    if (alreadySent(file, key) || alreadySent(notifiedFile(repo), key)) return "이미 보냈거나 접수를 확인 중이다"
    if (batchHold(repo, pr)) return "묶음 머지 기록 확인 필요"
    return action !== "dispatch" && localWorkHold(repo, pr.branch, pr.head) !== null ? "로컬 변경 확인 필요" : null
  }
  const result = mediate(
    owner,
    {
      inspect(req) {
        reason = holdReason()
        if (reason) return null
        const e = executor.inspect(req)
        if (!e || e.cwd !== repo || e.oid !== pr.head || e.ref !== "refs/heads/" + pr.branch || e.assignment !== assignment) return null
        return { ...e, hints: [...e.hints, { base, number: pr.number, linked: true }] }
      },
      execute: (row, head) => executor.execute(row, head),
      observe: (row, head) => executor.observe(row, head),
    },
    { action, id },
    () => {
      const final = lookupPr(repo, { ...base, number: pr.number }, owner.head, { oid: pr.head, openOnly: true })
      if (final.status !== "꺼짐") return final
      // 권한과 라벨을 읽는 동안 배정이 멈추거나 다른 실행기가 같은 충돌을 보냈을 수 있다.
      const hold = holdReason()
      return hold ? unknownProtection(hold, pr.url) : final
    },
  )
  if (result.status === "recorded") {
    report(describe(result.attempt))
    return result.attempt.outcome === "completed" ? assignment : false
  }
  if (result.previous?.id === id && result.previous.assignment === assignment && result.previous.outcome === "completed" && result.protection?.status === "꺼짐") {
    report("기존 요청 " + describe(result.previous))
    return assignment
  }
  const related = result.protection?.url
  report(`변경 보류 · ${reason ?? result.reason}${related && related !== pr.url ? " " + related : ""}${result.previous ? " · " + describe(result.previous) : ""}`)
  return false
}

export function inspectConflict(repo: string, row: OpenPr, conflict: Conflict, runtime: Inspection, options: { file?: StateFile; dryRun?: boolean; hold?: string; observed?: boolean } = {}) {
  const pr = { number: row.number, url: row.url, head: row.headRefOid, branch: row.headRefName, draft: row.isDraft }
  const status = inspectProtection(repo, pr)
  runtime.report(inspectionLine(pr, status, "충돌 파일 " + JSON.stringify(conflict.files)))
  if (options.dryRun) return
  try {
    if (!options.observed) observePending(repo, pr, runtime, status)
    if (options.hold) runtime.report(inspectionLine(pr, status, "변경 보류 · " + options.hold))
    if (options.hold || status.status !== "꺼짐") return
    const key = notifiedKey(pr.number, pr.head, conflict.files)
    const contracts = row.isCrossRepository ? null : contractSettings(loadConfig(repo))
    const automatic = contracts && onlyContracts(conflict.files, contracts)
    const send = (action: Change["action"], mergedBy?: string) => {
      const id = JSON.stringify([pr.url.toLowerCase(), key, action, action === "dispatch" ? null : conflict.baseSha])
      return request(repo, pr, { ...conflict, action, id, mergedBy }, runtime, options.file ?? notifiedFile(repo), key)
    }
    if (automatic) {
      const mergedBy = send("merge-base")
      if (mergedBy) send("push", mergedBy)
    } else send("dispatch")
  } catch {
    runtime.report(inspectionLine(pr, status, "변경 보류 · 현재 배정이나 발송 기록을 확인하지 못했다"))
  }
}
