// 묶음 기록 파일을 읽고 쓴다(형식은 core/batches.schema.ts, 단계와 잠금 순서는 docs/features/merge/batch-merge/design.md).
//
// 읽기: 파일이 없을 때(ENOENT)만 기록이 없는 것이다. 그 밖의 실패와 깨진 파일은 오류로 낸다. 깨진 파일은 고치지 않는다.
// 쓰기: 이 파일의 함수만 쓴다. 파일마다 있는 잠금을 잡고, 다시 읽고, 파일을 통째로 바꾼다. 틀린 값은 쓰지 않고 던진다.
// 잠금 순서: 묶음 기록을 먼저 잠그고 구성 PR 의 독립 검증 기록(lib/verification/store.ts)을 잠근다. 거꾸로 잡으면 두 큐가 서로를 기다린다.
//   work 는 동기 함수여야 한다. 큐는 묶음 PR 의 머지 호출이 끝날 때까지 이 잠금을 쥐므로 다른 쪽은 30초까지 기다린다.

import { readdirSync, readFileSync, rmSync } from "node:fs"
import { BATCH_ID, checkBatch, parseBatch, renderBatch, type Batch } from "../../core/batches.schema.ts"
import { saveText } from "../fs.ts"
import { withOwnerLock } from "../owner-lock.ts"
import { stateFile, type StateFile } from "../state-layout.ts"

const LOCK_WAIT_MS = 30_000

// 틀린 id 로 다른 폴더의 파일을 열지 않게 먼저 거른다
export function batchFile(repo: string, id: string): StateFile {
  if (!BATCH_ID.test(id)) throw new Error(`묶음 id 가 아니다: ${id}`)
  return stateFile(repo, "batches", `${id}.json`)
}

// batch 가 null 이면 기록이 없다
export type BatchRead = { ok: true; batch: Batch | null } | { ok: false; error: string }

export function readBatch(repo: string, id: string): BatchRead {
  const file = batchFile(repo, id)
  const raw = file.read((path): string | BatchRead => {
    try {
      return readFileSync(path, "utf8")
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      return code === "ENOENT" ? { ok: true, batch: null } : { ok: false, error: `묶음 기록을 읽지 못했다(${code ?? "알 수 없음"}): ${path}` }
    }
  })
  if (typeof raw !== "string") return raw
  const parsed = parseBatch(raw, id)
  return parsed.ok ? parsed : { ok: false, error: `묶음 기록이 깨졌다(${parsed.error}): ${file}` }
}

// 저장된 기록 전부. 맡긴 시각 순서다. errors 는 읽지 못한 파일마다 한 줄이고, 부르는 쪽은 그 파일에 어느 PR 이 들었는지 알 수 없다
export function readBatches(repo: string): { batches: Batch[]; errors: string[] } {
  const names = stateFile(repo, "batches").read((dir): string[] | { error: string | null } => {
    try {
      return readdirSync(dir)
    } catch (error) {
      const { code } = error as NodeJS.ErrnoException
      return { error: code === "ENOENT" ? null : `묶음 기록 폴더를 읽지 못했다(${code ?? "알 수 없음"}): ${dir}` }
    }
  })
  if (!Array.isArray(names)) return { batches: [], errors: names.error === null ? [] : [names.error] }
  const batches: Batch[] = []
  const errors: string[] = []
  for (const name of names.filter((entry) => entry.endsWith(".json")).sort()) {
    const id = name.slice(0, -".json".length)
    const read: BatchRead = BATCH_ID.test(id) ? readBatch(repo, id) : { ok: false, error: `묶음 id 가 아닌 파일이다: ${name}` }
    if (!read.ok) errors.push(read.error)
    else if (read.batch) batches.push(read.batch)
  }
  return { batches: batches.sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt)), errors }
}

export type LockedBatch = {
  // 잠금을 잡은 뒤 읽은 기록. null 이면 기록이 없다
  readonly batch: Batch | null
  // 기록을 통째로 바꾼다. 형식에 맞지 않으면 파일을 그대로 두고 던진다
  save: (next: Batch) => void
  remove: () => void
}

// 기록 하나를 잠그고 work 를 부른다. 잠그지 못하거나 읽지 못하면 던진다
export function withBatchLock<T>(repo: string, id: string, work: (record: LockedBatch) => T, waitMs = LOCK_WAIT_MS): T {
  const file = batchFile(repo, id)
  return withOwnerLock(
    file.beside(".lock"),
    () => {
      const read = readBatch(repo, id)
      if (!read.ok) throw new Error(read.error)
      let batch = read.batch
      return work({
        get batch() {
          return batch
        },
        save(next) {
          const checked = checkBatch(next, id)
          if (!checked.ok) throw new Error(`묶음 기록을 쓰지 않았다(${checked.error}): ${file}`)
          saveText(file, renderBatch(next))
          batch = next
        },
        remove() {
          file.write((path) => rmSync(path, { force: true }))
          batch = null
        },
      })
    },
    { waitMs },
  )
}

// 새 묶음을 적는다. 같은 id 의 기록이 있으면 덮어쓰지 않고 던진다
export function createBatch(repo: string, next: Batch): void {
  withBatchLock(repo, next.id, (record) => {
    if (record.batch) throw new Error(`이미 있는 묶음이다: ${next.id}`)
    record.save(next)
  })
}
