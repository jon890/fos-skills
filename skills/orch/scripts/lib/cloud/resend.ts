// 시작하지 못한 것으로 의심하는 클라우드 세션에 글을 보내 다시 시작하게 한다. 새 세션은 만들지 않는다.
// 설계: docs/features/orch/cloud-session-launch/design.md 의 「시작 확인과 다시 시도」.
//
// `claude -p "<글>" --cloud <세션 id>` 는 글을 세션의 대기열에 넣고 답을 기다리지 않고 끝난다. 터미널이 필요 없어 루프가 바로 부른다.
// 계정 조회와 합쳐 SEND_MS 를 넘기면 강제로 끝낸다. 그때는 글이 갔는지 모르므로, 두 번 받아도 해가 없는 글만 보낸다.
import { existsSync } from "node:fs"
import { AUTH_ENV } from "../accounts/claude-limits.ts"
import { repoIdentity } from "../distribution/multi-mac-policy.ts"
import { run } from "../proc.ts"
import { cloudAccount } from "./gate.ts"
import type { CloudRecord } from "./records.ts"
import { cloudClone } from "./start.ts"

const SEND_MS = 30_000
const RESULT_CHARS = 200

export const resendText = (branch: string): string =>
  [
    "PR 을 이미 열었거나 일을 끝냈으면 아무것도 하지 않는다. 지워진 브랜치를 다시 push 하지도 않는다.",
    "사람이 지켜보지 않는 자동 확인이다. 답을 기다리는 사람은 없다.",
    "아직 일을 시작하지 않았으면 이 세션의 처음 지시를 지금 처음부터 시작한다.",
    `아직 PR 을 열지 않고 일하는 중이면 하던 대로 계속하고, 이 글 때문에 다시 시작하거나 브랜치와 PR 을 더 만들지 않는다. 이때만, 원격에 \`${branch}\` 브랜치가 없으면 먼저 push 한다.`,
  ].join("\n")

// 결과는 로그, 기록, 알림에 남는다. 명령의 오류에 든 세션 id 와 메일 주소를 가린다. 자르다 만 주소가 남지 않게 가린 뒤에 자른다
const hidden = (text: string): string =>
  text
    .replace(/session_[\w-]+/g, "<세션 id>")
    .replace(/[^\s<>"'(),:;=]+@[^\s<>"'(),:;=]+/g, "<메일 주소>")
    .slice(0, RESULT_CHARS)

// 세션에 글을 보내고 결과를 한 줄로 돌려준다. 보내지 못한 이유도 결과다
export function resend(repo: string, row: CloudRecord): string {
  try {
    return hidden(send(repo, row))
  } catch (error) {
    return hidden(`보내지 못했다: ${(error as Error).message.split("\n")[0]}`)
  }
}

function send(repo: string, row: CloudRecord): string {
  const until = Date.now() + SEND_MS
  const session = /\/(session_[A-Za-z0-9]+)$/.exec(row.url ?? "")?.[1]
  if (!session) return "세션 주소를 몰라 보내지 못했다"
  const account = cloudAccount()
  if (!account.ok) return `보내지 못했다: ${account.reason}`
  // 작업 폴더에서 부르면 그 저장소의 설정과 훅이 함께 돈다. 시작할 때와 같은 복사본에서 부른다
  const slug = repoIdentity(repo)
  const dir = slug ? cloudClone(slug) : null
  if (!dir || !existsSync(dir)) return "보내지 못했다: 시작용 복사본이 없다"
  // 셸에 별도 인증이 있으면 정해 둔 계정이 아니라 그 인증으로 보낸다
  const env = { ...Object.fromEntries(AUTH_ENV.map((key) => [key, undefined])), CLAUDE_CONFIG_DIR: account.account.configDir }
  const done = run(["claude", "-p", resendText(row.branch), "--cloud", session], { cwd: dir, env, timeoutMs: Math.max(until - Date.now(), 1_000), killSignal: "SIGKILL" })
  if (done.code === 0) return "글을 보냈다"
  if (done.timedOut) return `${SEND_MS / 1000}초 안에 끝나지 않아 글이 갔는지 모른다`
  const why = (done.stderr.trim() || done.stdout.trim()).split("\n")[0]
  return `보내지 못했다(종료 코드 ${done.code})${why ? `: ${why}` : ""}`
}
