// 사용자 설정 폴더의 peer-boundary.json(머신 정책)의 형식. 사용자가 관리하고 orch 는 읽기만 한다. 읽는 곳은 lib/distribution/multi-mac-policy.ts 다.
// 옛 이름 multi-mac.json 은 새 이름이 없을 때만 읽는다. 홈은 os.userInfo() 로 정해 HOME 이나 작업 디렉터리로 바꾸지 못한다.
// 테스트는 ORCH_MULTI_MAC_POLICY 로 경로를 바꾼다. 훅은 명령 안의 이 대입을 막고, 점검 명령은 이 변수가 있으면 FAIL 을 낸다.
// 쓰는 곳은 두 맥 경계 훅(hooks/block-cross-mac.ts), orca 래퍼(scripts/lib/multi-mac/orca)와 점검 명령이다. 없거나 틀리면 교차 맥 호출을 모두 막는다.
// lib/private-words.ts 와 커밋 훅 githooks/dispatch.mjs 는 훅 폴더에서 혼자 돌아 이 형식을 거치지 않고 peers[].devices 만 직접 읽는다. 그래서 다른 칸이 틀린 정책에서도 장치 이름을 쓴다.
// 등록하는 순서는 `orch distribute --help` 에 있다.
import { isObject } from "../../core/json.ts"

export const STORED = {
  path: "~/.config/orch/peer-boundary.json",
  summary: "이 맥이 다른 맥과 협업할 때 허용하는 상대, 저장소, 코디네이터 주소를 정하는 머신 정책이다.",
  cleanup: "사용자가 관리한다. orch 는 고치거나 지우지 않는다.",
}

// 보호할 상대 맥 하나
export type Peer = {
  // 안정 환경 id
  id: string
  // 지금과 예전 Orca 환경 이름
  names: string[]
  // 원격 셸에서 막을 주소와 호스트 별칭
  addresses: string[]
  // Orca 가 그 상대에서 온 메시지의 보낸 쪽 뒤에 붙이는 장치 이름. `match: "environment"` 규칙의 상대에는 꼭 둔다.
  // 공개 저장소의 비공개 낱말 검사도 이 이름을 낱말로 본다
  devices?: string[]
}

// 허용 저장소 하나. 상대가 여럿이면 상대마다 한 줄씩 적고, 판정은 `--on` 이 가리키는 상대의 줄로 한다.
// coordinators 와 match 가운데 하나만 둔다
export type RepoRule = {
  // GitHub owner/name
  repo: string
  // peers 의 id
  peer: string
  // 그 저장소에서 보낼 수 있는 상대 코디네이터 주소
  coordinators?: string[]
  // 상대를 터미널 주소가 아니라 환경과 장치 이름으로 알아본다. 보낼 때는 `--to` 가 저장소 설정에 지금 적힌 주소인지만 보고,
  // 받을 때는 보낸 쪽 장치가 devices 에 있는지 본다. 사람 없이 다시 뜨는 원격 인스턴스에 쓴다
  match?: "environment"
}

export type SelfMac = {
  // 상대 맥이 peers[].id 로 적는 안정 환경 id
  id: string
  // 맡음 댓글과 보드에 보일 이름
  name: string
}

export type MachinePolicy = {
  // 형식 버전
  version: 1
  // 이 맥의 역할
  role: "personal" | "company"
  // GitHub 소유자 이름. 이 소유자의 저장소는 비공개여도 협업한다. 다른 소유자의 저장소는 공개일 때만 허용한다
  owner: string
  // 이 맥. 맡음과 인계(lib/distribution/claims.ts)에만 쓰고, 없으면 그 명령이 설정 안내를 낸다. 경계 판정은 읽지 않는다
  self?: SelfMac
  peers: Peer[]
  repos: RepoRule[]
}

export const isText = (v: unknown): v is string => typeof v === "string" && v.trim() !== ""
const isTextList = (v: unknown): v is string[] => Array.isArray(v) && v.every(isText)

// 정책이 틀린 곳. 비어 있으면 MachinePolicy 로 쓴다
export function machinePolicyProblems(data: unknown): string[] {
  if (!isObject(data)) return ["최상위가 객체가 아니다"]
  const out: string[] = []
  if (data.version !== 1) out.push("version 은 1 이다")
  if (data.role !== "personal" && data.role !== "company") out.push("role 은 personal 이나 company 다")
  if (!isText(data.owner)) out.push("owner 는 GitHub 소유자 이름이다")
  if (data.self !== undefined && (!isObject(data.self) || !isText(data.self.id) || !isText(data.self.name))) out.push("self 는 id, name 을 둔다")
  const peers = Array.isArray(data.peers) ? data.peers : null
  if (!peers || peers.length === 0) out.push("peers 는 비지 않은 배열이다")
  peers?.forEach((p, i) => {
    if (!isObject(p) || !isText(p.id) || !isTextList(p.names) || !isTextList(p.addresses)) out.push(`peers[${i}] 는 id, names, addresses 를 둔다`)
    else if (p.devices !== undefined && !isTextList(p.devices)) out.push(`peers[${i}].devices 는 장치 이름 문자열의 배열이다`)
  })
  const ids = new Set((peers ?? []).filter(isObject).map((p) => p.id))
  const withDevices = new Set(
    (peers ?? [])
      .filter(isObject)
      .filter((p) => isTextList(p.devices) && p.devices.length > 0)
      .map((p) => p.id),
  )
  if (!Array.isArray(data.repos)) out.push("repos 는 배열이다")
  else
    data.repos.forEach((r, i) => {
      const byEnvironment = isObject(r) && r.match !== undefined
      if (!isObject(r) || !isText(r.repo) || !/^[\w.-]+\/[\w.-]+$/.test(r.repo) || !isText(r.peer)) out.push(`repos[${i}] 는 repo(owner/name), peer 와 coordinators 나 match 를 둔다`)
      else if (byEnvironment && (r.match !== "environment" || r.coordinators !== undefined)) out.push(`repos[${i}].match 는 "environment" 이고 coordinators 와 함께 두지 않는다`)
      else if (!byEnvironment && (!isTextList(r.coordinators) || r.coordinators.length === 0)) out.push(`repos[${i}] 는 repo(owner/name), peer, coordinators 를 둔다`)
      else if (!ids.has(r.peer)) out.push(`repos[${i}].peer 가 peers 의 id 가 아니다`)
      else if (byEnvironment && !withDevices.has(r.peer)) out.push(`repos[${i}] 는 match: "environment" 라 peers 의 그 상대에 devices(장치 이름)가 있어야 한다`)
    })
  return out
}
