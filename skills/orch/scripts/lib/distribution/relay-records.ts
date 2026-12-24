// 질문 전달 기록의 읽기와 쓰기. 설계: docs/features/orch/instance-distribution/design.md 의 "질문 기록".
// 흐름은 lib/distribution/relay.ts, 메시지 꼴과 판정은 core/relay.ts 가 소유한다.
//
// 기록: 상태 폴더 relay/ 의 <질문 번호>.json. 형식과 상태의 뜻은 relay.schema.ts 가, notice.json 은 relay-notice.schema.ts 가 정의한다.
//   잠금은 인계 기록과 같은 저장소 인계 잠금(lib/distribution/handoff-records.ts 의 lockFile)이다. 바꾸는 쪽은 잠금 안에서 다시 읽고 고친다.
//   기록은 그 기능이 끝날 때까지 지우지 않는다. 정리(cleanup/steps/state.ts)는 relayCleanupCandidates 가 고른 기록만 옮긴다.

import { existsSync, readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { isRelayId } from "../../core/relay.ts"
import { jsonOf, saveText, savedText } from "../fs.ts"
import { handOverStatePath, stateFile, type StateFile } from "../state-layout.ts"
import { parseRelay, type RelayRecord } from "./relay.schema.ts"
import { parseRelayNotice, type RelayNotice } from "./relay-notice.schema.ts"

export type { RelayRecord } from "./relay.schema.ts"

const relayFile = (repo: string, name: string): StateFile => stateFile(repo, "relay", name)

export function readRelays(repo: string): RelayRecord[] {
  const out = stateFile(repo, "relay").read((dir) => {
    const found: RelayRecord[] = []
    if (!existsSync(dir)) return found
    for (const name of readdirSync(dir)) {
      if (!name.endsWith(".json") || !isRelayId(name.slice(0, -5))) continue
      try {
        found.push(parseRelay(JSON.parse(readFileSync(join(dir, name), "utf8"))))
      } catch {
        // 반쯤 쓴 파일은 없다(rename). 깨진 파일은 건너뛰고 다음 정리에 맡긴다
      }
    }
    return found
  })
  return out.sort((a, b) => a.id.localeCompare(b.id, "en", { numeric: true }))
}

export function readRelay(repo: string, id: string): RelayRecord | null {
  if (!isRelayId(id)) return null
  const text = savedText(relayFile(repo, `${id}.json`))
  return text === null ? null : parseRelay(JSON.parse(text))
}

export function writeRelay(repo: string, record: RelayRecord): void {
  record.updatedAt = new Date().toISOString()
  saveText(relayFile(repo, `${record.id}.json`), JSON.stringify(record, null, 1) + "\n")
}

// 루프가 마지막으로 열린 질문을 알린 주 Run. 주 Run 이 바뀌면 카드의 run 을 옮기고 다시 알린다
export function readNoticeRun(repo: string): string | null {
  return parseRelayNotice(jsonOf(relayFile(repo, "notice.json")))?.run ?? null
}

export function writeNoticeRun(repo: string, run: string): void {
  saveText(relayFile(repo, "notice.json"), JSON.stringify({ run } satisfies RelayNotice) + "\n")
}

// 정기 정리가 옮길 기록. 원격 쪽은 그 보드 항목이 끝났거나(없거나 done) 가져오기로 넘어갔고, 맥 쪽은 넘김 장부의 그 인계 줄이 끝났으며,
// 기록을 마지막으로 바꾼 지 cutoff 가 지난 것이다. 열린 질문은 옮기지 않는다
export function relayCleanupCandidates(
  repo: string,
  cutoff: number,
  facts: { itemDone: (item: string) => boolean; pulled: (handoff: string) => boolean; handoffEnded: (handoff: string) => boolean },
): string[] {
  const out: string[] = []
  for (const record of readRelays(repo)) {
    if (record.state === "open" || Date.parse(record.updatedAt) > cutoff) continue
    const over = record.role === "ask" ? (record.item !== undefined && facts.itemDone(record.item)) || facts.pulled(record.handoff) : facts.handoffEnded(record.handoff)
    if (over) out.push(handOverStatePath(repo, "relay", `${record.id}.json`))
  }
  return out
}
