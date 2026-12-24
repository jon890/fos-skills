// 보드에 표시할 클라우드 작업을 읽는다. 파일만 읽고 gh 와 orca 를 부르지 않는다. 기록 형식은 lib/cloud/records.ts 가 소유한다.
//
// 출력: {"sessions": [{"id", "title", "state", "startedAt"(ISO), "url", "pr"}], "error": null | "<읽지 못한 이유>"}
//     끝나지 않은 작업만 시작한 순서대로 넣는다. 지금 설정과 상관없이 낸다. 끈 뒤에도 도는 작업은 끝까지 보인다.
import { cloudRecords, CloudRecordsError, unfinished, type CloudState } from "../cloud/records.ts"
import { mainCheckout } from "../git.ts"

export type BoardCloud = { id: string; title: string; state: CloudState; startedAt: string; url: string | null; pr: number | null }
export type CloudView = { sessions: BoardCloud[]; error: string | null }

export function readBoardClouds(repo: string): CloudView {
  try {
    const rows = cloudRecords(mainCheckout(repo))
      .filter(unfinished)
      .sort((a, b) => a.startedAt - b.startedAt)
    return { sessions: rows.map(({ id, title, state, startedAt, url, pr }) => ({ id, title, state, startedAt: new Date(startedAt).toISOString(), url, pr })), error: null }
  } catch (error) {
    if (!(error instanceof CloudRecordsError)) throw error
    return { sessions: [], error: error.message }
  }
}
