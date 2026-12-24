// store/workers/resume/<옛 dispatch>/request.json 의 형식. 쓰는 곳은 worker/resume-worker.ts, 읽는 곳은 worker/resume-exec.ts 이고 둘 다 lib/launch/resume.ts 를 거친다.

export const STORED = {
  path: "store/workers/resume/<옛 dispatch>/request.json",
  summary: "`orch worker resume` 이 새 터미널의 실행기에 넘기는 요청이며 이어 열 worker 와 실행 설정을 담는다.",
  cleanup:
    "이어 띄우기가 성공하면 폴더째 지운다. 실패해 남은 폴더는 같은 dispatch 를 다시 이어 띄울 때 비우거나, 안의 파일까지 `cleanup.state_days` 동안 바뀌지 않았고 dispatch 와 잠금의 프로세스가 끝났고 결과 터미널이 닫혔으면 휴지통으로 옮긴다.",
}

export type Agent = "claude" | "codex"

export type ResumeRequest = {
  // 이어 띄울 옛 dispatch id. 세션 기록에서 이 id 가 든 세션을 찾는다
  dispatch: string
  // 옛 worker 의 워크트리 경로
  worktree: string
  agent: Agent
  model: string
  // 모델의 effort. 없으면 null 이고 실행 줄에 넣지 않는다
  effort: string | null
  // 옛 에이전트의 실행 줄에서 읽은 --plugin-dir 값. 새 터미널의 ORCA_CLAUDE_AGENT_VIEW_PLUGIN_DIR 이 먼저다. 읽지 못했거나 Codex 면 null
  pluginDir: string | null
  // 실행기가 go 를 기다리는 시한(epoch ms). 지나면 에이전트를 띄우지 않고 끝난다
  goDeadline: number
  // 실행마다 새로 만드는 값. go 파일 내용이 같은 nonce 일 때만 실행기가 출발한다.
  // 앞 실행의 고아 실행기가 같은 폴더의 새 go 를 보고 함께 출발하지 않게 하려는 것이다
  nonce: string
}

// 형식이 다르거나 nonce 가 비었으면 던진다. 실행기는 이유를 found.json 에 적고 끝난다. effort 와 pluginDir 은 확인하지 않는다
export function parseResumeRequest(value: unknown): ResumeRequest {
  const data = value as ResumeRequest
  if (
    typeof data?.dispatch !== "string" ||
    typeof data.worktree !== "string" ||
    (data.agent !== "claude" && data.agent !== "codex") ||
    typeof data.model !== "string" ||
    typeof data.goDeadline !== "number" ||
    typeof data.nonce !== "string" ||
    !data.nonce
  )
    throw new Error("request.json 형식이 잘못됐다")
  return data
}
