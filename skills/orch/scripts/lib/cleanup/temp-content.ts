import { createHash } from "node:crypto"
import { lstatSync, readFileSync, readdirSync, realpathSync } from "node:fs"
import { dirname, join } from "node:path"
import { jsonEqual } from "../../core/json.ts"
import { hold, type TempDecision, type TempOwner } from "../../core/temp-lifecycle.ts"
import { inside } from "../fs.ts"
import { preservedCopy } from "./temp-git.ts"
import { checkedUse, checkCopy } from "./temp-identity.ts"
import type { TempIssue } from "./temp-lifecycle.schema.ts"

// 생성자가 별도로 남긴 원본 목록이다. Git 관리 파일도 재생성 가능한 파일로 등록해야 한다.
export type Material = { name: string; hash: string } & ({ kind: "input" } | { kind: "result" | "evidence" | "pr-body"; archive: string; delivered: { recipient: string; hash: string } | null })
export type Inventory = { files: Material[]; repository?: string }
export type ActiveIssue = Extract<TempIssue, { status: "active" }>
export type Observations = {
  inventory: (id: string, owner: TempOwner, generation: number) => Inventory | null
  openedBody: (id: string, owner: TempOwner) => string | null
}

function digest(data: Buffer | string): string {
  return createHash("sha256").update(data).digest("hex")
}

export function saved(file: string, parent: string, hash: string): boolean {
  if (realpathSync(file) !== file || inside(file, parent)) return false
  const stat = lstatSync(file)
  return stat.isFile() && stat.nlink === 1 && digest(readFileSync(file)) === hash
}

function matches(use: string, files: Material[]): boolean {
  const directories = new Set<string>()
  for (const file of files) {
    for (let parent = dirname(file.name); parent !== "."; parent = dirname(parent)) {
      if (parent === dirname(parent)) return false
      directories.add(parent)
    }
  }
  const expected = new Map(files.map((f) => [f.name, f.hash]))
  if (expected.size !== files.length) return false
  const dev = lstatSync(use).dev
  const queue = [""]
  while (queue.length) {
    const dir = queue.pop()!
    for (const entry of readdirSync(join(use, dir), { encoding: "buffer" })) {
      const leaf = entry.toString()
      if (!Buffer.from(leaf).equals(entry)) return false
      const name = join(dir, leaf)
      const path = join(use, name)
      const stat = lstatSync(path)
      if (stat.dev !== dev || stat.uid !== process.getuid!()) return false
      if (stat.isDirectory()) {
        if (!/^\.git\/(objects\/(pack|info)|refs(\/(heads|tags))?|branches)$/.test(name) && !directories.has(name)) return false
        queue.push(name)
      } else if (!stat.isFile() || stat.nlink !== 1 || digest(readFileSync(path)) !== expected.get(name)) return false
      else expected.delete(name)
    }
  }
  return expected.size === 0
}

export function inspect(issue: ActiveIssue, source: Observations, list: Inventory, phase: "initial" | "locked"): TempDecision {
  const {
    id,
    owner,
    usage: { generation },
    parent,
  } = issue
  const use = checkedUse(issue)
  if (!matches(use, list.files)) return hold("내용 목록과 실물이 다르다", "목록 확인")
  checkCopy(issue)
  if (owner.purpose === "pr-body" && list.files.filter((f) => f.kind === "pr-body").length !== 1) return hold("PR 본문 미확인", "PR 확인")
  for (const file of list.files) {
    if (file.kind === "input") continue
    if (!["result", "evidence", "pr-body"].includes(file.kind) || file.delivered?.recipient !== owner.recipient || file.delivered.hash !== file.hash)
      return hold("보관본 또는 전달 버전 미확인", "보관과 전달 확인")
  }
  const bodyMatches = () => {
    const file = list.files.find((f) => f.kind === "pr-body")
    if (!file) return true
    const body = source.openedBody(id, { ...owner })
    return owner.purpose === "pr-body" && body !== null && digest(body) === file.hash
  }
  if (!bodyMatches()) return hold("열린 PR의 본문이 다르다", "PR 확인")
  const copySaved = () => owner.purpose !== "copy" || (list.repository && preservedCopy(use, parent, list.repository))
  if (!copySaved()) return hold("복사본의 변경이나 Git 객체 보존 미확인", "원본 대조")
  if (!jsonEqual(list, source.inventory(id, { ...owner }, generation))) return hold("검사 도중 목록 변경")
  // 마지막 목록을 읽는 동안 열린 PR이나 보관 브랜치가 달라질 수 있다.
  if (phase === "locked" && !bodyMatches()) return hold("열린 PR의 본문 변경", "PR 확인")
  if (phase === "locked" && !copySaved()) return hold("보관 저장소의 참조 변경", "원본 대조")
  for (const file of list.files) {
    if (file.kind !== "input" && !saved(file.archive, parent, file.hash)) return hold("보관본 미확인", "보관 확인")
  }
  if (readdirSync(dirname(use)).length !== 2 || !matches(checkedUse(issue), list.files)) return hold("검사 도중 내용 변경")
  return { ready: true, id, generation }
}
