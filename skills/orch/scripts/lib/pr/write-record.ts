import { createHash, randomUUID } from "node:crypto"
import type { Branch } from "../../core/review-only.ts"
import { saveText, savedText } from "../fs.ts"
import { withOwnerLock } from "../owner-lock.ts"
import { stateFile, type StatePlace } from "../state-layout.ts"
import { parseJournal, type Journal } from "./write-record.schema.ts"

export type Store = { place: StatePlace; head: Branch; instance: string }
export type Owner = Store & { owner: string; current: () => string | null }

export function branchKey(head: Branch) {
  return JSON.stringify([head.host.toLowerCase(), head.slug.toLowerCase(), head.ref])
}

export function journalFile(store: Store) {
  const id = createHash("sha256").update(branchKey(store.head)).digest("hex")
  return stateFile(store.place, "branch-writes", id + ".json")
}

// 묶음과 검증 잠금 뒤에 잡는다. 외부 호출은 상태 구간 밖에서 하되 브랜치 잠금은 유지한다.
export function lockedJournal<T>(store: Store, work: (journal: Journal | null, save: (j: Journal) => void) => T): T {
  const file = journalFile(store)
  const branch = branchKey(store.head)
  return withOwnerLock(
    file.beside(".lock"),
    () => {
      const raw = savedText(file)
      const journal = raw === null ? null : parseJournal(JSON.parse(raw), branch)
      return work(journal, (j) => saveText(file, JSON.stringify(parseJournal(j, branch))))
    },
    { waitMs: 0 },
  )
}

// 첫 배정에서만 호출한다. 재개나 인계에서 파일이 없으면 새로 만들지 않는다.
export function firstOwner(store: Store) {
  return lockedJournal(store, (journal, save) => {
    if (journal) throw new Error("기존 쓰기 기록이 있다")
    const owner = randomUUID()
    save({ branch: branchKey(store.head), owner, instance: store.instance, recipient: null, previous: [], next: null, history: [] })
    return owner
  })
}

export function owns(store: Owner, journal: Journal | null): journal is Journal {
  return !!journal && journal.instance === store.instance && journal.owner === store.owner && !journal.next && store.current() === journal.owner
}
