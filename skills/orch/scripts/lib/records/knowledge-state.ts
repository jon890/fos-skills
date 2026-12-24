// 지식 후보와 묶음 상태를 같은 잠금에서 다룬다. 승인 파일도 쓰면 지식 잠금을 먼저 얻는다.
import { mkdirSync } from "node:fs"
import { dirname, join, sep } from "node:path"
import { writeFileAtomic } from "../../../../../modules/kit/atomic-write.ts"
import { withFileLock } from "../../../../../modules/file-lock.ts"
import { sha256 } from "../../core/knowledge-public.ts"
import { saveText } from "../fs.ts"
import { ensure, pathOf } from "../paths.ts"
import { stateFile, type StateFile } from "../state-layout.ts"
import type { BundleSnapshot, KnowledgeState } from "./knowledge-state.schema.ts"

export function save(file: string, text: string): void {
  writeFileAtomic(file, text)
}

export function underLock<T>(repo: string, work: (dir: string) => T): T {
  const dir = ensure("knowledge", repo)
  return withFileLock(`${dir}${sep}`, () => work(dir))
}

export const progressFile = (repo: string): StateFile => stateFile(repo, "knowledge.json")

export function writeState(repo: string, state: KnowledgeState): void {
  saveText(progressFile(repo), `${JSON.stringify(state, null, 2)}\n`)
}

export function previewDir(repo: string, date: string): string {
  return join(pathOf("previews", repo), `knowledge-${date}`)
}

export function saveSnapshot(repo: string, key: string, markdown: string, candidates: Record<string, number>): BundleSnapshot {
  const snapshot = { hash: sha256(markdown), candidates }
  const body = JSON.stringify({ ...snapshot, markdown })
  const file = join(previewDir(repo, key), "snapshots", `${sha256(body)}.json`)
  mkdirSync(dirname(file), { recursive: true })
  save(file, body)
  return snapshot
}

export function saveCardPreview(repo: string, key: string, hash: string, html: string): string {
  const file = join(previewDir(repo, key), "cards", `${hash}.html`)
  mkdirSync(dirname(file), { recursive: true })
  save(file, html)
  return file
}
