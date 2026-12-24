// store/workers/resume/<옛 dispatch>/found.json 의 형식. 쓰는 곳은 worker/resume-exec.ts, 읽는 곳은 worker/resume-worker.ts 이고 둘 다 lib/launch/resume.ts 를 거친다.

export const STORED = {
  path: "store/workers/resume/<옛 dispatch>/found.json",
  summary: "이어 띄우기의 실행기가 새 터미널에서 찾은 세션이나 찾지 못한 이유를 코디네이터에게 알린다.",
  cleanup: "다음 이어 띄우기가 요청을 쓰기 전에 지운다. 폴더째 지우는 때는 `request.json` 과 같다.",
}

export type Found =
  | {
      ok: true
      // 이어 열 세션 id
      session: string
      // 세션 기록을 찾은 계정 폴더. Claude 는 CLAUDE_CONFIG_DIR, Codex 는 CODEX_HOME 이고 없으면 기본 폴더다
      home: string
      // 실행기가 도는 새 터미널(ORCA_TERMINAL_HANDLE). 없으면 null
      terminal: string | null
    }
  | {
      ok: false
      // 요청을 읽지 못했거나 세션, 실행 인자를 찾지 못한 이유. 사람이 읽는 글이다
      reason: string
    }

// ok 가 참거짓이 아니면 null 이고, 코디네이터는 아직 쓰지 않은 것으로 보고 시한까지 기다린다. 나머지 칸은 확인하지 않는다
export function parseFound(value: unknown): Found | null {
  const data = value as Found
  return typeof data?.ok === "boolean" ? data : null
}
