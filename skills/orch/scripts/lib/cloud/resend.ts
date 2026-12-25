// 도는 클라우드 세션에 글을 보낸다. 시작하지 못했거나 도중에 멈춘 것으로 의심하는 세션을 깨우는 글과, 메인과 루프의 추가 지시가 함께 쓴다. 새 세션은 만들지 않는다.
// 설계: docs/features/orch/cloud-session-launch/design.md 의 「시작 확인과 다시 시도」, 「시작한 뒤 멈춘 세션」, 「도는 세션에 보내는 지시」.
//
// `claude -p "<글>" --cloud <세션 id>` 는 글을 세션의 대기열에 넣고 답을 기다리지 않고 끝난다. 터미널이 필요 없어 루프가 바로 부른다.
// 계정 조회와 합쳐 SEND_MS 를 넘기면 강제로 끝낸다. 그때는 글이 갔는지 모르므로, 두 번 받아도 해가 없는 글만 보낸다.
// 세션을 시작한 계정으로 보낸다. 계정을 적지 않은 옛 기록은 지금 설정한 계정으로 보낸다.
import { existsSync } from "node:fs"
import { AUTH_ENV } from "../accounts/claude-limits.ts"
import { managedClaudeAccount, readAccountList } from "../accounts/worker-account.ts"
import { repoIdentity } from "../distribution/multi-mac-policy.ts"
import { run } from "../proc.ts"
import type { OrderKind, OrderOutcome } from "./cloud-sessions.schema.ts"
import { cloudAccount } from "./gate.ts"
import { updateCloudRecord, type CloudRecord } from "./records.ts"
import { cloudClone } from "./start.ts"

const SEND_MS = 30_000
const RESULT_CHARS = 200
// 보내기 전에 적어 두는 결과. 보내다 루프나 명령이 멈추면 이 글이 남는다
export const INTERRUPTED = "보내는 중에 멈춰 결과를 모른다"

export type SendResult = { outcome: OrderOutcome; result: string }

export const resendText = (branch: string): string =>
  [
    "PR 을 이미 열었거나 일을 끝냈으면 아무것도 하지 않는다. 지워진 브랜치를 다시 push 하지도 않는다.",
    "사람이 지켜보지 않는 자동 확인이다. 답을 기다리는 사람은 없다.",
    "아직 일을 시작하지 않았으면 이 세션의 처음 지시를 지금 처음부터 시작한다.",
    `아직 PR 을 열지 않고 일하는 중이면 하던 대로 계속하고, 이 글 때문에 다시 시작하거나 브랜치와 PR 을 더 만들지 않는다. 이때만, 원격에 \`${branch}\` 브랜치가 없으면 먼저 push 한다.`,
  ].join("\n")

export const nudgeText = (branch: string): string =>
  [
    "PR 을 이미 열었거나 일을 끝냈으면 아무것도 하지 않는다. 지워진 브랜치를 다시 push 하지도 않는다.",
    `사람이 지켜보지 않는 자동 확인이다. 원격의 \`${branch}\` 에 한동안 새 커밋이 없어 보낸다. 답을 기다리는 사람은 없다.`,
    "승인이나 답을 기다리며 멈췄으면 기다리지 말고, 확인 창이 뜨지 않는 다른 방법으로 처음 지시를 이어서 한다.",
    "일하는 중이면 하던 대로 계속하고, 이 글 때문에 다시 시작하거나 브랜치와 PR 을 더 만들지 않는다.",
  ].join("\n")

const ORDER_HEAD = "메인이 보내는 추가 지시다. 하던 일을 멈추지 말고 이어 가면서 함께 처리한다. 브랜치와 PR 을 새로 만들지 않는다."

// 결과는 로그, 기록, 알림에 남는다. 명령의 오류에 든 세션 id 와 메일 주소를 가린다. 자르다 만 주소가 남지 않게 가린 뒤에 자른다
const hidden = (text: string): string =>
  text
    .replace(/session_[\w-]+/g, "<세션 id>")
    .replace(/[^\s<>"'(),:;=]+@[^\s<>"'(),:;=]+/g, "<메일 주소>")
    .slice(0, RESULT_CHARS)

// 시작하지 못한 것으로 의심하는 세션을 깨우고 결과를 한 줄로 돌려준다. 보내지 못한 이유도 결과다
export const resend = (repo: string, row: CloudRecord): string => sendText(repo, row, resendText(row.branch)).result

// 시작한 뒤 멈춘 것으로 의심하는 세션에 이어서 하라고 보낸다. 결과는 resend 와 같다
export const nudge = (repo: string, row: CloudRecord): string => sendText(repo, row, nudgeText(row.branch)).result

// 추가 지시를 보낸다. 보내기 전에 기록하고 결과를 뒤에 채운다. 기록에는 본문을 남기지 않는다.
// 기록을 덮기 전에 앞서 보낸 시각을 priorSentAt 으로 옮긴다. 이 지시가 실패해도 멈춘 PR 확인(loop/steps/stuck-prs.ts)이 그 시각을 센다
export function sendOrder(repo: string, row: CloudRecord, kind: OrderKind, text: string): SendResult {
  const at = Date.now()
  let prior: number | undefined
  updateCloudRecord(repo, row.id, (entry) => {
    prior = entry.order?.outcome === "failed" ? entry.order.priorSentAt : entry.order?.at
    entry.order = { kind, at, outcome: "unknown", result: INTERRUPTED, ...(prior === undefined ? {} : { priorSentAt: prior }) }
  })
  const sent = sendText(repo, row, `${ORDER_HEAD}\n\n${text}`)
  if (sent.outcome === "failed" && row.account === undefined) sent.result += ". 시작한 계정의 기록이 없어 지금 설정한 계정을 썼다"
  updateCloudRecord(repo, row.id, (entry) => {
    if (!entry.order) return
    if (entry.order.at === at && entry.order.kind === kind) Object.assign(entry.order, sent)
    // 보내는 사이 다른 지시가 기록을 덮었으면, 결과를 모르던 이 시각이 보낸 시각으로 옮겨져 있다. 실패했으니 그 앞의 시각으로 되돌린다
    else if (sent.outcome === "failed" && entry.order.priorSentAt === at) {
      if (prior === undefined) delete entry.order.priorSentAt
      else entry.order.priorSentAt = prior
    }
  })
  return sent
}

function sendText(repo: string, row: CloudRecord, text: string): SendResult {
  let sent: SendResult
  try {
    sent = send(repo, row, text)
  } catch (error) {
    sent = failed(`보내지 못했다: ${(error as Error).message.split("\n")[0]}`)
  }
  return { ...sent, result: hidden(sent.result) }
}

const failed = (result: string): SendResult => ({ outcome: "failed", result })

function accountOf(row: CloudRecord): { ok: true; configDir: string } | { ok: false; reason: string } {
  if (row.account !== undefined) {
    const found = managedClaudeAccount(row.account, readAccountList("claude"))
    return found ? { ok: true, configDir: found.configDir } : { ok: false, reason: "세션을 시작한 Claude 계정을 Orca 에서 찾지 못했다" }
  }
  const set = cloudAccount()
  return set.ok ? { ok: true, configDir: set.account.configDir } : set
}

function send(repo: string, row: CloudRecord, text: string): SendResult {
  const until = Date.now() + SEND_MS
  const session = /\/(session_[A-Za-z0-9]+)$/.exec(row.url ?? "")?.[1]
  if (!session) return failed("세션 주소를 몰라 보내지 못했다")
  const account = accountOf(row)
  if (!account.ok) return failed(`보내지 못했다: ${account.reason}`)
  // 작업 폴더에서 부르면 그 저장소의 설정과 훅이 함께 돈다. 시작할 때와 같은 복사본에서 부른다
  const slug = repoIdentity(repo)
  const dir = slug ? cloudClone(slug) : null
  if (!dir || !existsSync(dir)) return failed("보내지 못했다: 시작용 복사본이 없다")
  // 셸에 별도 인증이 있으면 정해 둔 계정이 아니라 그 인증으로 보낸다
  const env = { ...Object.fromEntries(AUTH_ENV.map((key) => [key, undefined])), CLAUDE_CONFIG_DIR: account.configDir }
  const done = run(["claude", "-p", text, "--cloud", session], { cwd: dir, env, timeoutMs: Math.max(until - Date.now(), 1_000), killSignal: "SIGKILL" })
  if (done.code === 0) return { outcome: "sent", result: "글을 보냈다" }
  if (done.timedOut) return { outcome: "unknown", result: `${SEND_MS / 1000}초 안에 끝나지 않아 글이 갔는지 모른다` }
  const why = (done.stderr.trim() || done.stdout.trim()).split("\n")[0]
  return failed(`보내지 못했다(종료 코드 ${done.code})${why ? `: ${why}` : ""}`)
}
