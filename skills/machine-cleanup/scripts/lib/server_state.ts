// 조사, 분류, 삭제가 함께 읽는 대상 파일과 승인 파일. 서버에서 도는 스크립트도 읽으므로 이 컴퓨터 전용 모듈을 import 하지 않는다.
//
// 대상 파일(server_target.ts 가 쓴다)은 어느 컴퓨터인지와 그 서버의 설정을 갖는다.
// 조사 파일과 승인 파일은 대상 파일의 해시(target_digest)를 갖는다. 다른 서버의 결과나 설정을 고치기 전의 결과로 지우지 못하게 한다.

import { createHash } from "node:crypto"
import { readFileSync } from "node:fs"
import type { Json } from "./server_config.ts"

export type Target = {
  // ssh 접속 이름. null 이면 이 컴퓨터다
  host: string | null
  // 보고에 쓰는 이름
  label: string
  // 같은 컴퓨터인지 삭제 직전에 다시 비교하는 값
  identity: string
  // 서버로 보내는 스크립트가 같은 연결에서 셸로 비교하는 값
  stamp: string
  // 이 서버의 호스트 이름과 주소. 자기 레지스트리에서 받은 이미지를 가려낸다
  names: string[]
  home: string
  uid: number
  // 서버의 Node 버전. 없으면 null
  node: string | null
  // none: 설정이 없는 서버, ok: 설정을 찾았다, error: 설정이 있어야 하는데 쓰지 못한다(조사만 한다)
  state: "none" | "ok" | "error"
  problems: string[]
  config_path: string | null
  // 등록된 설정 파일들의 해시. 조사한 뒤 설정을 고쳤거나 새로 등록했으면 삭제 직전에 달라진다
  sources_digest: string
  // --overlay 로 지정한 파일. 삭제 직전에 같은 자리를 다시 읽는다
  overlay: string | null
  config: Json | null
}

export const MIN_NODE_MAJOR = 24
export const hasNode = (target: Target): boolean => target.node !== null && Number(target.node.split(".")[0]) >= MIN_NODE_MAJOR

export const digest = (text: string): string => createHash("sha256").update(text).digest("hex").slice(0, 32)

const isTarget = (v: any): v is Target =>
  v !== null &&
  typeof v === "object" &&
  (v.host === null || typeof v.host === "string") &&
  typeof v.identity === "string" &&
  v.identity !== "" &&
  typeof v.stamp === "string" &&
  v.stamp !== "" &&
  ["none", "ok", "error"].includes(v.state) &&
  (v.state === "ok") === (v.config !== null)

export function loadTarget(path: string): { target: Target; digest: string } {
  const text = readFileSync(path, "utf8")
  const target = JSON.parse(text)
  if (!isTarget(target)) throw new Error("server_target.ts 가 쓴 대상 파일이 아니다")
  return { target, digest: digest(text) }
}

export type Blocked = { category: string; reason: string }

// 승인 파일. server_delete.ts 는 여기 적힌 후보만 지운다
export type Clearance = {
  survey_now: number
  target_digest: string
  identity: string
  blocked: Blocked[]
  // 조사 때 설정의 잠금 파일이 없었다. 그 경로를 잠그면 빈 파일이 생겨 다음 조사가 배포 잠금이 있는 것으로 읽는다
  lock_missing: boolean
  // `태그=이미지ID` 나 이미지 ID
  images: string[]
  // 받거나 태그를 붙인 지 이 시간이 안 된 이미지는 삭제 직전에도 남긴다. 0 이면 보지 않는다
  image_grace_sec: number
  trash: { name: string; moved: string }[]
  caches: string[]
  // 조사 때 본 항목의 이름과 하위 전체의 표식(hs_survey.ts treeMark). 그 뒤에 생기거나 바뀐 백업은 지우지 않는다
  backups: { label: string; entries: [string, string | null][] }[]
  worktrees: string[]
  // `profile:세션`
  hermes: string[]
  // --git-out, --orphans-out 으로 쓴 파일의 해시. 브랜치와 대화 기록은 이 파일이 승인 목록이다
  git_digest: string | null
  orphans_digest: string | null
}

// 승인 파일을 읽는다. 없거나, 꼴이 다르거나, 실행 차단이 있으면 그 이유를 돌려준다
export function readClearance(path: string | undefined): { clearance: Clearance } | { problem: string } {
  if (!path) return { problem: "--clearance 가 없다(hs_classify.ts --clearance-out 파일을 넘긴다)" }
  let data: any
  try {
    data = JSON.parse(readFileSync(path, "utf8"))
  } catch (error) {
    return { problem: `--clearance 를 읽지 못했다: ${(error as Error).message}` }
  }
  if (!["blocked", "images", "trash", "caches", "backups", "worktrees", "hermes"].every((k) => Array.isArray(data?.[k])) || typeof data.lock_missing !== "boolean")
    return { problem: "--clearance 형식이 아니다" }
  if (data.blocked.length) return { problem: `조사에서 막혔다(${[...new Set(data.blocked.map((b: Blocked) => b.category))].join(", ")})` }
  return { clearance: data }
}
