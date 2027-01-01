// 실행 관리자가 다른 쓰기를 막은 동안 전용 Node 프로세스에서만 동기 실행한다.
// 계정 배정 잠금은 프로세스 종료 뒤에도 관리자가 유지한다. 일반 CLI와 루프에는 연결하지 않는다.
import { createHash } from "node:crypto"
import { lstatSync, readFileSync, readdirSync, rmdirSync, unlinkSync } from "node:fs"
import { basename, join } from "node:path"
import { archivedObjects, copyObjects } from "./temp-git.ts"
import { isObject, jsonEqual } from "../../core/json.ts"
import { usageHold, type TempHold, type TempOwner } from "../../core/temp-lifecycle.ts"
import { inspect, saved, type Observations, type Inventory } from "./temp-content.ts"
import { parentIdentity, privateEntry } from "./temp-identity.ts"
import { withTempRecord, type TempManager } from "./temp-lifecycle.ts"
import { checksum, type Entry, type TempIssue } from "./temp-lifecycle.schema.ts"

type Issue = Extract<TempIssue, { status: "active" | "removing" }>
type Proof = { pid: number; exclusive: boolean; childrenEnded: boolean; preservationPinned: boolean }
export type RecoveryManager = Pick<TempManager, "repo" | "parent" | "instance"> &
  Observations & {
    // 매 실행마다 배정 잠금, 신규 진입 차단, 기존 실행 종료와 보관 원본의 지속 보호를 새로 확인한다.
    prove: (id: string, owner: TempOwner, generation: number, inventoryHash: string) => Proof | null
  }

function requireMatch(actual: unknown, expected: unknown): void {
  if (!jsonEqual(actual, expected)) throw new Error("정리 대상이 바뀌었다")
}

function entry(file: string, name: string, dev: string): Entry {
  const s = lstatSync(file, { bigint: true })
  if (String(s.dev) !== dev || s.uid !== BigInt(process.getuid!()) || s.ino <= 0n || s.birthtimeNs <= 0n || (!s.isDirectory() && (!s.isFile() || s.nlink !== 1n))) throw new Error("항목 신원 미확인")
  const identity = { dev, ino: String(s.ino), birthtimeNs: String(s.birthtimeNs), uid: String(s.uid) }
  return { name, identity, mode: String(s.mode), hash: s.isDirectory() ? null : createHash("sha256").update(readFileSync(file)).digest("hex") }
}

// 실물에서만 이름을 얻는다. 부모부터 확인하고 역순으로 뒤집어 use, 표식, 발급 폴더를 마지막에 둔다.
function remaining(issue: Issue): Entry[] {
  const { parent, id, identity } = issue
  requireMatch(parentIdentity(parent), identity.parent)
  const root = join(parent, id)
  if (!lstatSync(root, { throwIfNoEntry: false })) return []
  requireMatch(privateEntry(root), identity.folder)
  const entries: Entry[] = []
  const queue = [""]
  while (queue.length) {
    const name = queue.pop()!
    const file = join(root, name)
    if (name === "marker") {
      requireMatch(privateEntry(file, "marker"), identity.marker)
      requireMatch(readFileSync(file, "utf8"), issue.marker)
    }
    if (name === "use") requireMatch(privateEntry(file), identity.use)
    const item = entry(file, name, identity.parent.dev)
    entries.push(item)
    if (item.hash !== null) continue
    for (const raw of readdirSync(file, { encoding: "buffer" }).sort(Buffer.compare).reverse()) {
      const part = raw.toString()
      if (!Buffer.from(part).equals(raw) || (!name && part !== "use" && part !== "marker")) throw new Error("미등록 항목")
      queue.push(join(name, part))
    }
  }
  return entries.reverse()
}

function removeOne(issue: Issue, entries: Map<string, Entry>, item: Entry): void {
  const cwd = process.cwd()
  try {
    requireMatch(parentIdentity(issue.parent), issue.identity.parent)
    process.chdir("/")
    for (const part of issue.parent.split("/").slice(1)) {
      if (!lstatSync(part).isDirectory()) throw new Error("상위 경로 변경")
      process.chdir(part)
    }
    requireMatch(privateEntry("."), issue.identity.parent)
    let parent = ""
    if (item.name) {
      const parts = item.name.split("/")
      parts.pop()
      for (const [index, part] of [issue.id, ...parts].entries()) {
        parent = index === 0 ? "" : join(parent, part)
        const expected = entries.get(parent)
        if (expected?.hash !== null) throw new Error("부모 폴더 미확인")
        requireMatch(entry(part, parent, issue.identity.parent.dev), expected)
        process.chdir(part)
        requireMatch(entry(".", parent, issue.identity.parent.dev), expected)
      }
    }
    const leaf = item.name ? basename(item.name) : issue.id
    requireMatch(entry(leaf, item.name, issue.identity.parent.dev), item)
    if (item.hash === null) rmdirSync(leaf)
    else unlinkSync(leaf)
  } finally {
    process.chdir(cwd)
  }
}

function ordered(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(ordered)
  if (!isObject(value)) return value
  return Object.fromEntries(
    Object.keys(value)
      .sort()
      .map((key) => [key, ordered(value[key])]),
  )
}

function verifyPreservation(issue: Issue, manager: RecoveryManager, list: Inventory): void {
  requireMatch(manager.inventory(issue.id, { ...issue.owner }, issue.usage.generation), list)
  for (const file of list.files) {
    if (file.kind === "input") continue
    if (file.kind === "pr-body") {
      const body = manager.openedBody(issue.id, { ...issue.owner })
      if (body === null || createHash("sha256").update(body).digest("hex") !== file.hash) throw new Error("PR 본문 변경")
    }
    if (!saved(file.archive, issue.parent, file.hash)) throw new Error("보관본 미확인")
  }
}

export function closedAndAbsent(issue: TempIssue): boolean {
  if (issue.status !== "closed" || !issue.closedParent) return false
  requireMatch(parentIdentity(issue.parent), issue.closedParent)
  return !lstatSync(join(issue.parent, issue.id), { throwIfNoEntry: false })
}

export function recoverTemp(manager: RecoveryManager, id: string, onHold?: (reason?: TempHold) => void): "closed" | "held" {
  try {
    return withTempRecord(manager, id, (issue, persist) => {
      if (issue.status === "pending") return "held"
      if (issue.status === "closed") return closedAndAbsent(issue) ? "closed" : "held"
      if (usageHold(issue.usage)) return "held"
      const generation = issue.usage.generation
      const list = structuredClone(manager.inventory(id, { ...issue.owner }, generation))
      if (!list) return "held"
      const inventoryHash = checksum(ordered(list))
      const prove = () => {
        const proof = manager.prove(id, { ...issue.owner }, generation, inventoryHash)
        if (proof?.pid !== process.pid || proof.exclusive !== true || proof.childrenEnded !== true || proof.preservationPinned !== true) throw new Error("배타 실행 미확인")
      }
      prove()
      const actual = remaining(issue)
      let entries: Entry[], next: number, gitObjects: string[]
      if (issue.status === "active") {
        const decision = inspect(issue, manager, list, "locked")
        if (!decision.ready) {
          onHold?.(decision)
          return "held"
        }
        gitObjects = issue.owner.purpose === "copy" ? copyObjects(join(issue.parent, id, "use")) : []
        entries = actual
        next = 0
      } else {
        const journal = issue.journal
        requireMatch(inventoryHash, journal.inventoryHash)
        gitObjects = journal.gitObjects
        entries = journal.entries
        next = journal.next
        // 오직 삭제 직전으로 기록한 항목만 결과 기록 없이 사라질 수 있다.
        if (actual.length === entries.length - next - 1) next++
        requireMatch(actual, entries.slice(next))
      }
      const byName = new Map(entries.map((e) => [e.name, e]))
      const { owner, marker, parent, identity, usage, firstUse } = issue
      const base = { id, owner, marker, parent }
      const start = next
      for (; next < entries.length; next++) {
        const row = { ...base, identity, usage, firstUse, status: "removing" as const, journal: { entries, next, inventoryHash, gitObjects } }
        prove()
        if (next === start) {
          verifyPreservation(issue, manager, list)
          if (owner.purpose === "copy" && (!list.repository || !archivedObjects(parent, list.repository, gitObjects))) return "held"
          requireMatch(remaining(issue), entries.slice(next))
        }
        persist({ ...row, checksum: checksum(row) })
        if (next === start) requireMatch(remaining(issue), entries.slice(next))
        removeOne(issue, byName, entries[next])
      }
      prove()
      requireMatch(remaining(issue), [])
      persist({ ...base, status: "closed", closedParent: identity.parent })
      return "closed"
    })
  } catch {
    onHold?.()
    return "held"
  }
}
