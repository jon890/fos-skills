// orch init --apply. 확인 파일의 계획(core/init.ts 의 planOf)을 설정에 반영하고, 처음 쓰는 저장소의 공통 지시서 자리를 만든다.
//
// 잠금 차례는 설정, 저장소 파일이다. updateConfig 가 설정 잠금을 잡은 콜백 안에서 저장소 파일 잠금을 잡고 두 파일의 지문을 다시 잰다.
// 지문이 확인 파일과 다르면 아무것도 쓰지 않는다(stale). 부른 쪽이 새 제안을 낸다.
//
// 설정: 검사표(config-schema)의 문제로 새 문제를 거절한다. 기존 문제가 있으면 그 경로를 고치거나 지우는 변경만 받는다.
//   지운 키(REMOVED_CONFIG_KEYS)를 건드리는 변경은 핸들러 이행이 필요해 거절한다.
// 저장소 파일(docs/features/orch/common-rules-from-skill/design.md 의 「처음 설정하는 저장소」): 없고 값이 모두 있으면 정리 표시만 든 파일을 만든다.
//   값이 빠졌으면 만들지 않고 이름을 알린다. 이미 있는 파일은 바꾸지 않는다. 옛 사본이면 정리 명령을 안내한다.
import { existsSync, readFileSync, realpathSync } from "node:fs"
import { dirname } from "node:path"
import { ConfigError, REMOVED_CONFIG_KEYS } from "../../core/config.ts"
import { getAt, parsePath, rejectedProblems, setAt, touched, unsetAt, within } from "../../core/config-edit.ts"
import { knownPath, PAIRS, problems } from "../../core/config-schema.ts"
import { fingerprint } from "../../core/init.ts"
import type { Change, Plan } from "../../core/init.ts"
import { isObject } from "../../core/json.ts"
import { writeOwnFile } from "../launch/worker-spec-copy.ts"
import { withNext } from "../help/next.ts"
import { shQuote } from "../py.ts"
import { missingText, readCommonDocument } from "../spec/common-document.ts"
import { readConfigFile, updateConfig } from "../config.ts"
import { mainCheckout } from "../git.ts"
import { ensure, pathOf } from "../paths.ts"
import { withFileLock } from "../../../../../modules/file-lock.ts"
import { makeFolder } from "../folder-place.ts"

export type ApplyResult = { stale: boolean; lines: string[]; failed: boolean }

// 설정 변경을 검사해 다음 값을 만든다. 거절하면 reason 이다
export function nextConfig(raw: unknown, changes: Change[]): { next: Record<string, unknown> } | { reason: string } {
  if (!isObject(raw)) return { reason: "설정 파일의 최상위가 객체가 아니다" }
  const paths: string[][] = []
  for (const change of changes) {
    let names: string[]
    try {
      names = parsePath(change.path)
    } catch (e) {
      return { reason: (e as Error).message }
    }
    if (REMOVED_CONFIG_KEYS.some((entry) => within(change.path, `${entry.section}.${entry.key}`))) {
      return { reason: `${change.path} 는 orch 5.2.0 에서 지운 설정이다. 지우거나 바꾸지 않고 orch doctor migrate-hooks --apply 로 핸들러에 옮긴다` }
    }
    if (change.op === "set" && knownPath(names) !== "known") return { reason: `모르는 키: ${change.path}` }
    paths.push(names)
  }
  const before = problems(raw)
  // 지운 키는 핸들러로 옮길 대상이라 위에서 따로 막는다. 그 키가 남아 있다고 관계없는 변경까지 막지 않는다
  const errors = before.filter((problem) => problem.kind !== "removed")
  if (errors.length > 0) {
    const unrelated = paths.filter((names) => !errors.some((problem) => touched(problem, [names], PAIRS)))
    if (unrelated.length > 0) {
      return { reason: `설정에 오류가 있어(${errors.map((p) => p.path).join(", ")}) 오류를 고치는 변경만 받는다. 받지 않은 변경: ${unrelated.map((n) => n.join(".")).join(", ")}` }
    }
  }
  const next = structuredClone(raw)
  for (const [i, change] of changes.entries()) {
    if (change.op === "set") setAt(next, paths[i], change.value)
    else unsetAt(next, paths[i])
  }
  const rejected = rejectedProblems(before, problems(next), paths, PAIRS)
  if (rejected.length > 0) return { reason: rejected.map((p) => `${p.path}: ${p.reason}`).join("; ") }
  return { next }
}

const read = (file: string): string | null => {
  try {
    return readFileSync(file, "utf8")
  } catch {
    return null
  }
}

// 저장소 파일의 상태를 알리고, 처음 쓰는 저장소면 만든다. 설정을 쓴 뒤에 부른다
function settleOwnFile(repo: string, lines: string[]): void {
  const done = readCommonDocument(repo)
  if (done.state === "absent" && done.errors.length === 0) {
    if (writeOwnFile(repo, done.file)) lines.push(`INIT-APPLIED spec ${done.file}: 저장소 고유 규칙을 적을 파일을 만들었다`)
    return
  }
  if (done.state === "copy") {
    // 사본은 정리 명령이 정리한다. 할 일을 여기서 붙여, INIT-MANUAL 의 공통 안내(직접 고친다, lib/help/tools.ts)가 덧붙지 않게 한다
    lines.push(withNext(`INIT-MANUAL spec 정리하지 않은 공통 지시서 사본이다: ${done.file}`, `orch spec common-migrate --repo ${shQuote(mainCheckout(repo))} 로 미리보기를 보고 정리한다`))
    return
  }
  for (const missing of missingText(done.missing)) lines.push(`INIT-MISSING ${missing}`)
  if (done.state === "absent" && done.missing.length) lines.push(`INIT-SKIPPED spec ${done.file}: 빠진 값이 있어 만들지 않았다. 값을 채우기 전에는 worker 를 새로 띄우지 못한다`)
  else if (done.errors.length) lines.push(...done.errors.map((error) => `INIT-MANUAL spec ${error}`))
}

export function applyPlan(repo: string, plan: Plan, opts: { state: { config: string; spec: string }; specFile: string }): ApplyResult {
  const lines: string[] = []
  // 설정 변경 줄은 updateConfig 가 파일을 바꾼 뒤에 낸다
  const written: string[] = []
  let stale = false
  let failed = false
  const configFile = pathOf("config", repo)
  const specFile = opts.specFile
  const underSpecLock = (work: () => void) => {
    makeFolder(dirname(specFile))
    withFileLock(existsSync(specFile) ? realpathSync(specFile) : specFile, work)
  }
  const fresh = () => fingerprint(read(configFile)) === opts.state.config && fingerprint(read(specFile)) === opts.state.spec

  // 적용은 쓰는 명령이다. orch 루트와 Git 제외를 먼저 맞춰 잠금 파일이 제외되지 않은 폴더에 생기지 않게 한다
  ensure("specs", repo)
  const broken = readConfigFile(repo).error
  if (broken) {
    withFileLock(configFile, () => underSpecLock(() => void (stale = !fresh())))
    if (!stale && plan.changes.length > 0) {
      lines.push(`INIT-REJECTED config ${configFile}: JSON 을 읽지 못해 설정 변경을 적용하지 않았다: ${broken}`)
      failed = true
    }
  } else {
    // 설정 파일이 없고 바꿀 것도 없으면 빈 config.json 을 만들지 않으려고 updateConfig 를 거치지 않는다
    const work = (raw: unknown) => {
      let out: unknown
      underSpecLock(() => {
        if (!fresh()) {
          stale = true
          return
        }
        if (plan.changes.length === 0) return
        const next = nextConfig(raw, plan.changes)
        if ("reason" in next) {
          lines.push(`INIT-REJECTED config ${configFile}: ${next.reason}`)
          failed = true
          return
        }
        out = next.next
        for (const change of plan.changes)
          written.push(
            `INIT-APPLIED config ${change.op === "set" ? `set ${change.path} ${JSON.stringify(change.value)}` : `unset ${change.path}`} (이전: ${JSON.stringify(getAt(raw, change.path.split("."))) ?? "없음"})`,
          )
      })
      return out
    }
    if (plan.changes.length === 0 && !existsSync(configFile))
      withFileLock(configFile, () => {
        work({})
      })
    else {
      try {
        updateConfig(repo, (raw) => work(raw))
        lines.push(...written)
      } catch (e) {
        if (!(e instanceof ConfigError)) throw e
        lines.push(`INIT-REJECTED config ${configFile}: ${e.message}`)
        failed = true
      }
    }
  }
  if (!stale) {
    if (!failed) {
      // 설정은 이미 썼다. 여기서 던지면 무엇을 반영했는지 알리지 못한다
      try {
        settleOwnFile(repo, lines)
      } catch (e) {
        lines.push(`INIT-MANUAL spec 저장소 고유 규칙 파일을 읽거나 만들지 못했다: ${(e as Error).message}`)
        failed = true
      }
    }
    for (const skipped of plan.skipped) lines.push(`INIT-SKIPPED ${skipped}`)
    for (const note of plan.notes) lines.push(`INIT-NOTE ${note}`)
  }
  return { stale, lines, failed }
}
