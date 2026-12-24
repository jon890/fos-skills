// orch 루트의 peer-boundary.json(저장소 경계 설정)의 형식. 읽고 고치는 곳은 lib/distribution/multi-mac-policy.ts 다.
// 옛 이름 multi-mac.json 은 새 이름이 없을 때만 읽는다. 상대 하나만 적은 옛 꼴 `"peer": {...}` 는 한 개짜리 목록으로 읽고, 쓸 때는 새 꼴로만 쓴다.
// 두 맥 경계 훅과 orca 래퍼가 읽는다. 값은 머신 정책(machine-policy.schema.ts)의 허용 값에서 고른다.
import { isObject } from "../../core/json.ts"
import { isText } from "./machine-policy.schema.ts"

export const STORED = {
  path: "peer-boundary.json",
  summary: "orch 루트에 두는, 두 맥 협업과 분배에서 이 저장소가 등록한 상대 목록이다.",
  cleanup: "코디네이터가 상대를 바꿀 때 고친다. 명령이 지우지 않는다.",
}

export type RepoPeer = {
  // 상대 맥의 안정 환경 id. 목록에 같은 id 를 두 번 적지 않는다
  id: string
  // 지금 Orca 환경 이름
  environment: string
  // 상대 코디네이터 주소. 머신 정책이 `match: "environment"` 로 둔 상대면, 그 상대가 보낸 `[orch 주소 변경]` 메시지를 받은
  // `orch board handoff --sync` 가 새 값으로 바꾼다. `--sync` 는 이 칸만 바꾼다
  coordinator: string
}

export type RepoConfig = { version: 1; peers: RepoPeer[] }

// 검사를 지난 파일의 모양. peer 는 옛 꼴이다
export type StoredRepoConfig = { version: 1; peers?: RepoPeer[]; peer?: RepoPeer }

// 설정이 틀린 곳. 비어 있으면 StoredRepoConfig 로 쓴다
export function repoConfigProblems(data: unknown): string[] {
  if (!isObject(data)) return ["최상위가 객체가 아니다"]
  const out: string[] = []
  if (data.version !== 1) out.push("version 은 1 이다")
  const isPeer = (peer: unknown) => isObject(peer) && isText(peer.id) && isText(peer.environment) && isText(peer.coordinator)
  if (data.peers !== undefined) {
    if (data.peer !== undefined) out.push("peers 와 옛 꼴 peer 를 함께 두지 않는다")
    if (!Array.isArray(data.peers) || data.peers.length === 0) out.push("peers 는 비지 않은 배열이다")
    else {
      data.peers.forEach((peer, i) => {
        if (!isPeer(peer)) out.push(`peers[${i}] 는 id, environment, coordinator 를 둔다`)
      })
      const ids = data.peers.filter(isObject).map((peer) => peer.id)
      if (new Set(ids).size !== ids.length) out.push("peers 에 같은 id 가 두 번 있다")
    }
  } else if (!isPeer(data.peer)) out.push("peers 는 id, environment, coordinator 를 둔 상대의 목록이다")
  return out
}

export function normalizeRepoConfig(data: StoredRepoConfig): RepoConfig {
  return { version: 1, peers: data.peers ?? [data.peer!] }
}
