// 머신 폴더의 orca-rejected-flags.json 의 형식. 읽고 쓰는 곳은 lib/orca-rejected-flags.ts 이고, 알리고 지우는 곳은 doctor/orca-flags.ts 다.
import { isObject } from "../core/json.ts"

export const STORED = {
  path: "~/.cache/orch/orca-rejected-flags.json",
  summary: "Orca 가 모른다고 거절한 orch 의 호출을 명령과 옵션마다 한 줄씩 적어 `orch doctor` 가 알리게 한다.",
  cleanup: "설치된 Orca 가 그 옵션이나 명령을 다시 받으면 `orch doctor` 가 그 줄을 지운다. 마지막 거절이 이틀을 넘은 줄은 한 번 알리면서 지운다.",
}

// 옵션의 값과 본문은 비밀값일 수 있어 어느 칸에도 적지 않는다
export type RejectedFlag = {
  // `orchestration run-list` 같은 명령 이름. 명령 자체를 모른다는 거절이면 부른 인자의 앞 두 낱말이다
  command: string
  // `--from` 같은 옵션 이름. 명령 자체를 모른다는 거절이면 null 이다
  flag: string | null
  // 명령 뒤에 남은 인자까지 명령으로 읽혀 거절됐으면 true. 값을 받던 옵션이 스위치로 바뀌면 이렇게 거절된다. 남은 인자는 적지 않는다
  extra: boolean
  // 마지막 거절 때의 ORCA_APP_VERSION. Orca 터미널 밖이면 null 이다. 터미널을 연 Orca 의 버전이라, 그 뒤 갱신됐으면 지금 버전보다 낮다
  version: string | null
  // 다른 Orca 로 보내는 호출(`--on` 같은 옵션)에서만 거절됐으면 true
  remote: boolean
  // 띄우는 명령이 `--` 뒤로 받아 worker-start 에 그대로 넘긴 옵션으로만 거절됐으면 true. 적은 사람의 오타일 수 있다
  passed: boolean
  // 처음과 마지막으로 거절된 시각(ms)
  first: number
  last: number
}

// 꼴이 다른 줄은 버린다. 배열이 아니면 빈 목록이다
export function parseRejectedFlags(value: unknown): RejectedFlag[] {
  if (!Array.isArray(value)) return []
  return value.flatMap((row): RejectedFlag[] => {
    if (!isObject(row)) return []
    const { command, flag, extra, version, remote, passed, first, last } = row
    if (typeof command !== "string" || (flag !== null && typeof flag !== "string") || typeof first !== "number" || typeof last !== "number") return []
    return [{ command, flag, extra: extra === true, version: typeof version === "string" ? version : null, remote: remote === true, passed: passed === true, first, last }]
  })
}
