import { randomUUID } from "node:crypto"
import { branchKey, lockedJournal, type Owner, type Store } from "../pr/write-record.ts"
import { isDeepStrictEqual } from "node:util"
import { parseJournal, type Attempt, type Journal } from "../pr/write-record.schema.ts"

// 송신 측은 최종본을 동결한다. 응답을 잃으면 같은 원본으로만 다시 인계한다.
export function freezeWrites(source: Owner, recipient: string) {
  return lockedJournal(source, (journal, save) => {
    if (!journal || journal.instance !== source.instance || journal.owner !== source.owner || source.current() !== source.owner) throw new Error("마지막 담당 기록이 없다")
    if (journal.next && journal.recipient !== recipient) throw new Error("이미 다른 인스턴스에 인계 중이다")
    if (!journal.next) {
      journal.recipient = recipient
      journal.next = randomUUID()
      save(journal)
    }
    return JSON.stringify(journal)
  })
}

function transfer(from: Journal) {
  if (!from.next || !from.recipient) throw new Error("인계 확정 기록이 없다")
  return { ...from, instance: from.recipient, recipient: null, previous: [...from.previous, from.owner], owner: from.next, next: null }
}

// 미결이던 요청만 결과가 진전될 수 있다. 생성이 끝나면 그때 확인한 주소도 함께 붙는다.
function continues(before: Attempt, after: Attempt | undefined): boolean {
  if (!after) return false
  if (before.outcome === "completed" || before.outcome === "failed") return isDeepStrictEqual(before, after)
  if (before.outcome === "accepted" && after.outcome === "unknown") return false
  const created = before.action === "create" && before.url === null && after.outcome === "completed"
  return isDeepStrictEqual({ ...before, outcome: after.outcome, url: created ? after.url : before.url }, after)
}

// 신뢰하는 인계 채널이 넘긴 최종본만 받는다. 이전 인계 이력으로 새 기록을 덮지 않는다.
export function receiveWrites(destination: Store, snapshot: string, current: () => string | null) {
  const from = parseJournal(JSON.parse(snapshot), branchKey(destination.head))
  const received = transfer(from)
  return lockedJournal(destination, (existing, save) => {
    if (received.instance !== destination.instance || current() !== from.owner) throw new Error("인계 담당이나 수신 대상이 다르다")
    if (existing && JSON.stringify(existing) !== JSON.stringify(received)) {
      // 되돌아온 인계만 이전 최종본을 바꿀 수 있다. 오래된 수신 요청은 동결을 풀지 못한다.
      const chain = [...received.previous, received.owner]
      if (!existing.next || ![...existing.previous, existing.owner, existing.next].every((id, i) => chain[i] === id) || existing.history.some((row, i) => !continues(row, received.history[i])))
        throw new Error("수신 측 쓰기 기록이 다르다")
    }
    save(received)
    return JSON.stringify(received)
  })
}

// 수신 확인을 대조한 뒤에만 담당 변경을 요청한다. 담당 저장소는 이전 담당이 같은 경우에만 바꾼다.
export function confirmWrites(source: Owner, receipt: string, change: (before: string, after: string, recipient: string) => boolean) {
  return lockedJournal(source, (journal) => {
    if (!journal?.next || journal.instance !== source.instance || journal.owner !== source.owner || source.current() !== source.owner) return false
    if (receipt !== JSON.stringify(transfer(journal))) return false
    return change(journal.owner, journal.next, journal.recipient!)
  })
}
