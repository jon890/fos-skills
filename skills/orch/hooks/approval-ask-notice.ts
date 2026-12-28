// Stop hook: 응답이 승인을 구하며 끝났는데 열린 승인 카드가 없으면 한 줄로 알린다. 막지 않는다.
//
// 카드 없이 채팅으로만 물으면 그 승인은 기록으로 남지 않는다. 실행을 막는 것은 block-unapproved.ts 이고, 이 훅은 묻는 때에 미리 알린다.
// 설정 approval.commands 가 켜진 저장소나 머신에서만 알린다. 같은 응답에 두 번 알리지 않고, worker 와 열린 카드가 있는 세션에는 알리지 않는다.
// 확인하지 못한 것이 있으면 알리지 않고 0 으로 끝난다. 알림을 놓쳐도 명령을 실행할 때 막힌다.
//
// 응답마다 돌므로 글이 맞지 않으면 다른 모듈을 불러오지 않고 끝낸다.

import { readFileSync } from "node:fs"

// 밖으로 나가는 일을 해도 되는지 묻거나 승인을 부탁하는 문장. 기술 판단을 묻는 "이대로 진행할까요" 는 넣지 않는다
const ASKS =
  /(?:보낼|올릴|게시할|등록할|회신할|답장할|발송할|배포할|발급할|삭제할)까요|(?:보내|올려|게시해|등록해|회신해|답장해|발송해|배포해|실행해|적용해|생성해|만들어|발급해|허용해|삭제해)도\s*(?:될까요|되나요|되겠습니까|괜찮을까요|좋을까요)|(?:승인|허락)(?:해\s*주(?:세요|시면|시겠|십시오)|(?:이|을)?\s*(?:필요합니다|필요해요|부탁))/

// 응답이 승인을 구하며 끝나는가. 코드, 인용, 앞쪽 문단의 설명은 보지 않는다
export function asksApproval(message: string): boolean {
  const text = message
    .replace(/^(```|~~~~?)[^]*?^\1.*$/gm, "")
    .replace(/`[^`\n]*`|^\s*>.*$/gm, "")
    .trimEnd()
  return ASKS.test(
    text
      .split(/\n\s*\n/)
      .slice(-2)
      .join("\n\n")
      .slice(-600),
  )
}

async function noticeOf(input: Record<string, unknown> | null): Promise<string | null> {
  // stop_hook_active 는 다른 훅이 이 응답을 이어 가게 한 뒤다
  if (input?.stop_hook_active === true || typeof input?.last_assistant_message !== "string" || !asksApproval(input.last_assistant_message)) return null
  const { approvalSettings, sessionDirs } = await import("./lib/approval-config.ts")
  const dirs = [...new Set(sessionDirs(typeof input.cwd === "string" && input.cwd ? input.cwd : process.cwd()))]
  if (approvalSettings(dirs).shapes.length === 0) return null
  const { readApprovals } = await import("../scripts/lib/board/approvals.ts")
  if (dirs.some((dir) => readApprovals(dir).entries.some((entry) => entry.state === "open"))) return null
  const caller = process.env.ORCA_TERMINAL_HANDLE
  if (caller) {
    // worker 는 카드를 올리지 못한다
    const { workersAmong } = await import("./block-unapproved.ts")
    const workers = await workersAmong([caller], dirs)
    if (typeof workers === "string" || workers.has(caller)) return null
  }
  return "APPROVAL-ASK-NO-CARD 승인을 채팅으로만 물었고 열린 승인 카드가 없다. 외부 게시나 운영 쓰기면 orch board approval add 로 카드를 함께 올리게 한다"
}

// 훅 입력을 읽어 알릴 것이 있으면 systemMessage 를 낸다. 늘 0 이다. 테스트는 readInput 으로 입력을 넘겨 이 프로세스에서 부른다
export async function main(readInput: () => string = () => readFileSync(0, "utf8")): Promise<number> {
  try {
    const line = await noticeOf(JSON.parse(readInput()) as Record<string, unknown> | null)
    if (line) await new Promise<void>((done) => process.stdout.write(JSON.stringify({ systemMessage: line }) + "\n", () => done()))
  } catch {
    // 알림만 하는 훅이라 실패해도 응답을 막지 않는다
  }
  return 0
}

if (import.meta.main) process.exit(await main())
