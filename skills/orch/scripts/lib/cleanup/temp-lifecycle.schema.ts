import { isAbsolute, resolve } from "node:path"
import { isObject } from "../../core/json.ts"
import { firstUsage, validUsage, type Usage, label, requestKey, validOwner, type TempOwner } from "../../core/temp-lifecycle.ts"

export const STORED = {
  path: "store/workers/temp-lifecycle/registry.json",
  summary: "작업별 임시 폴더의 발급 요청과 소유자, 실물 표식, 세션별 사용과 반납, 예약과 변경 세대를 기록한다.",
  cleanup: "중단한 발급은 보류하고 종료 기록도 남겨 같은 번호를 다시 쓰지 않는다.",
}

// 큰 정수를 반올림하지 않도록 십진 문자열로 보관한다.
export type Identity = { dev: string; ino: string; birthtimeNs: string; uid: string }
export type TempIssue = {
  id: string
  owner: TempOwner
  // 실행 관리자가 정한 전용 상위 폴더. 아래에 id/use를 만든다.
  parent: string
  marker: string
} & ({ status: "pending" | "closed" } | { status: "active"; firstUse: string; usage: Usage; identity: { parent: Identity; folder: Identity; marker: Identity; use: Identity } })

export type Registry = { version: 2; issues: TempIssue[] }

function identity(value: unknown): boolean {
  return isObject(value) && ["dev", "ino", "birthtimeNs", "uid"].every((k) => typeof value[k] === "string" && /^\d+$/.test(value[k]))
}

function uuid(value: unknown): boolean {
  return typeof value === "string" && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(value)
}

function validIssue(row: unknown): row is TempIssue {
  if (!isObject(row) || !validOwner(row.owner) || !uuid(row.id) || !uuid(row.marker)) return false
  if (!label(row.parent) || !isAbsolute(row.parent) || resolve(row.parent) !== row.parent) return false
  if (row.status === "pending" || row.status === "closed") return true
  const ids = row.identity
  return row.status === "active" && row.firstUse === row.owner.session && validUsage(row.usage, row.owner.session) && isObject(ids) && [ids.parent, ids.folder, ids.marker, ids.use].every(identity)
}

export function parseRegistry(value: unknown): Registry {
  if (!isObject(value) || (value.version !== 1 && value.version !== 2) || !Array.isArray(value.issues)) throw new Error("발급 등록부 버전을 확인하지 못했다")
  // 첫 사용만 기록한 구버전은 반납 전으로 읽는다. 새 형식의 일부만 남은 기록은 거절한다.
  const rows: unknown[] = value.issues.map((row) => {
    if (value.version !== 1 || !isObject(row) || row.status !== "active") return row
    if ("usage" in row || !label(row.firstUse)) throw new Error("구버전 발급 기록이 다르다")
    return { ...row, usage: firstUsage(row.firstUse) }
  })
  if (!rows.every(validIssue)) throw new Error("발급 등록부 형식을 확인하지 못했다")
  const issues: TempIssue[] = rows
  for (const keys of [issues.map((i) => i.id), issues.map((i) => i.marker), issues.map((i) => requestKey(i.owner))]) {
    if (new Set(keys).size !== issues.length) throw new Error("발급 기록이 중복됐다")
  }
  return { version: 2, issues }
}
