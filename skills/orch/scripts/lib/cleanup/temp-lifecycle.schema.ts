import { createHash } from "node:crypto"
import { isAbsolute, resolve } from "node:path"
import { isObject } from "../../core/json.ts"
import { firstUsage, validUsage, type Usage, label, requestKey, validOwner, type TempOwner } from "../../core/temp-lifecycle.ts"

export const STORED = {
  path: "store/workers/temp-lifecycle/registry.json",
  summary:
    "작업별 임시 폴더의 발급과 소유, 실물 표식, 사용과 예약 세대, 정리할 항목의 신원과 해시, 보관할 Git 객체, 삭제 순서와 다음 위치, 완료 상태와 계정 배정 번호, 보류 사유, 재확인 시점, 알림 성공 여부를 기록한다.",
  cleanup: "중단한 발급은 보류하고 종료 기록도 남겨 같은 번호를 다시 쓰지 않는다.",
}

// 큰 정수를 반올림하지 않도록 십진 문자열로 보관한다.
export type Identity = { dev: string; ino: string; birthtimeNs: string; uid: string }
export type Entry = { name: string; identity: Identity; mode: string; hash: string | null }
type Issued = { firstUse: string; usage: Usage; identity: { parent: Identity; folder: Identity; marker: Identity; use: Identity } }
export type Journal = { entries: Entry[]; gitObjects: string[]; inventoryHash: string; next: number }
export type TempIssue = {
  id: string
  owner: TempOwner
  // 실행 관리자가 정한 전용 상위 폴더. 아래에 id/use를 만든다.
  parent: string
  marker: string
} & ({ status: "pending" } | { status: "closed"; closedParent?: Identity } | (Issued & ({ status: "active" } | { status: "removing"; journal: Journal; checksum: string })))

export type Binding = { id: string; lease: string; account: string; notices: { reason: string; retry: string; sent: boolean }[] }
export type Registry = { version: 4; issues: TempIssue[]; bindings: Binding[] }

function identity(value: unknown): boolean {
  return isObject(value) && ["dev", "ino", "birthtimeNs", "uid"].every((k) => typeof value[k] === "string" && /^\d+$/.test(value[k]))
}

function uuid(value: unknown): boolean {
  return typeof value === "string" && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(value)
}

export function checksum(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex")
}

function validJournal(row: Record<string, unknown>): boolean {
  const { checksum: digest, ...data } = row
  const j = row.journal
  if (!isObject(j) || !Array.isArray(j.entries) || typeof j.next !== "number" || !Number.isSafeInteger(j.next) || j.next < 0 || j.next >= j.entries.length || digest !== checksum(data)) return false
  if (
    !Array.isArray(j.gitObjects) ||
    !j.gitObjects.every((id) => typeof id === "string" && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(id)) ||
    (isObject(row.owner) && (row.owner.purpose === "copy") !== j.gitObjects.length > 0)
  )
    return false
  const names = new Set<string>()
  for (const e of j.entries) {
    if (!isObject(e) || typeof e.name !== "string" || names.has(e.name) || !identity(e.identity) || typeof e.mode !== "string" || !(e.hash === null || typeof e.hash === "string")) return false
    if (e.name !== "" && e.name !== "marker" && e.name !== "use" && (!e.name.startsWith("use/") || e.name.split("/").some((part) => !part || part === "." || part === ".." || part.includes("\0"))))
      return false
    names.add(e.name)
  }
  return j.entries.at(-3)?.name === "use" && j.entries.at(-2)?.name === "marker" && j.entries.at(-1)?.name === "" && typeof j.inventoryHash === "string"
}

function validIssue(row: unknown): row is TempIssue {
  if (!isObject(row) || !validOwner(row.owner) || !uuid(row.id) || !uuid(row.marker)) return false
  if (!label(row.parent) || !isAbsolute(row.parent) || resolve(row.parent) !== row.parent) return false
  if (row.status !== "removing" && ("journal" in row || "checksum" in row)) return false
  if (row.status === "closed") return !("closedParent" in row) || identity(row.closedParent)
  if (row.status === "pending") return true
  const ids = row.identity
  return (
    (row.status === "active" || (row.status === "removing" && validJournal(row))) &&
    row.firstUse === row.owner.session &&
    validUsage(row.usage, row.owner.session) &&
    isObject(ids) &&
    [ids.parent, ids.folder, ids.marker, ids.use].every(identity)
  )
}

export function parseRegistry(value: unknown): Registry {
  if (!isObject(value) || (value.version !== 1 && value.version !== 2 && value.version !== 3 && value.version !== 4) || !Array.isArray(value.issues))
    throw new Error("발급 등록부 버전을 확인하지 못했다")
  // 첫 사용만 기록한 구버전은 반납 전으로 읽는다. 새 형식의 일부만 남은 기록은 거절한다.
  const rows: unknown[] = value.issues.map((row) => {
    if (Number(value.version) < 3 && isObject(row) && row.status === "removing") throw new Error("구버전에 정리 기록이 있다")
    if (value.version !== 1 || !isObject(row) || row.status !== "active") return row
    if ("usage" in row || !label(row.firstUse)) throw new Error("구버전 발급 기록이 다르다")
    return { ...row, usage: firstUsage(row.firstUse) }
  })
  if (!rows.every(validIssue)) throw new Error("발급 등록부 형식을 확인하지 못했다")
  const issues: TempIssue[] = rows
  for (const keys of [issues.map((i) => i.id), issues.map((i) => i.marker), issues.map((i) => requestKey(i.owner))]) {
    if (new Set(keys).size !== issues.length) throw new Error("발급 기록이 중복됐다")
  }
  const bindings = value.version === 4 ? value.bindings : []
  if (value.version !== 4 && "bindings" in value && (!Array.isArray(value.bindings) || value.bindings.length)) throw new Error("구버전에 배정 기록이 있다")
  const ids = new Set(issues.map((i) => i.id))
  if (!Array.isArray(bindings)) throw new Error("배정 목록 미확인")
  for (const b of bindings) {
    if (!isObject(b) || !label(b.id) || !ids.delete(b.id) || !label(b.lease) || !label(b.account)) throw new Error("배정 기록 미확인")
    if (!Array.isArray(b.notices) || !b.notices.every((n) => isObject(n) && label(n.reason) && label(n.retry) && typeof n.sent === "boolean")) throw new Error("보류 사유 미확인")
  }
  return { version: 4, issues, bindings }
}
