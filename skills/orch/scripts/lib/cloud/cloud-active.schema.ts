// 머신 폴더 cloud/active/<해시>.json 의 형식. 맥 전체의 클라우드 동시 수를 셀 때 어느 orch 루트의 기록을 읽을지 적는다. 파일 이름은 적은 루트의 SHA-1 앞 16자다.
// 읽고 쓰는 곳은 gate.ts 이고, cloud/launch.lock 안에서 쓴다. 셀 때는 읽지 못한 파일이 하나라도 있으면 시작을 거절한다
import { isObject } from "../../core/json.ts"

export const STORED = {
  path: "~/.cache/orch/cloud/active/<해시>.json",
  summary: "동시 수에 셀 클라우드 작업이 있는 orch 루트 하나를 적어, 이 맥의 모든 저장소가 그 수를 함께 센다.",
  cleanup: "셀 작업이 없으면 그 저장소의 클라우드 작업을 맡은 루프가 지우고, 루트가 없어졌으면 세는 쪽이 지운다. 폴더를 지우면 루프가 다시 적을 때까지 맥 전체의 수가 적게 세어진다.",
}

export type CloudActive = {
  // orch 루트의 실제 경로. 전에 적힌 줄에는 끝 슬래시나 링크를 거친 경로가 있을 수 있다. 그 아래의 cloud-sessions.json 을 읽어 센다
  root: string
}

// 루트가 글이 아니면 null 이다
export function parseCloudActive(value: unknown): CloudActive | null {
  return isObject(value) && typeof value.root === "string" ? { root: value.root } : null
}
