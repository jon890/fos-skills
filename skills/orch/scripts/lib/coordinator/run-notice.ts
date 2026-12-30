import { LockTimeout } from "../../../../../modules/file-lock.ts"
import { noticeOwnerRepo, notifyRun, notifyRunAsync, type NoticeResult } from "./notice-transport.ts"
import { DIGEST_KINDS, dropLoopUpdates, heldLoopUpdates, queueDigest } from "./notice-digest.ts"

export { NOTICE_PEER_SEC, notifyRun, setNoticeOwner } from "./notice-transport.ts"
export type { NoticeResult } from "./notice-transport.ts"

// Run 없는 옛 루프는 로그에만 남긴다. 실패를 던져 호출자가 알림 기록을 진행하지 않게 한다.
// repo 가 있고 kind 가 모아 보낼 것(lib/coordinator/notice-digest.ts 의 DIGEST_KINDS)이면 바로 보내지 않고 쌓는다. now 가 true 면 모아 보낼 kind 도 바로 보낸다.
export function sendNotice(kind: string, pr: number | null, text: string, run: string | null, repo: string | null = null, now = false, options: { subject?: string } = {}): void {
  if (!run) {
    console.log(`${kind} ${text}`)
    return
  }
  if (repo && !now && DIGEST_KINDS.has(kind)) {
    queueDigest(repo, run, kind, text)
    return
  }
  const sent = withHeldUpdates(repo, run, (tail) => notifyRun(run, kind, text, pr, { ...options, ...tail, ...(kind === "STEP-READY" && repo ? { repo } : {}) }))
  if (!sent.ok) {
    console.error(`NOTICE-FAIL ${kind} ${sent.error}`)
    throw new Error(sent.error)
  }
}

// sendNotice 와 같지만 전송을 기다릴 뿐 이벤트 루프를 점유하지 않는다. 멈춤 확인이 진행 중인 상태 조회와 겹칠 때 쓴다.
export async function sendNoticeAsync(kind: string, pr: number | null, text: string, run: string | null, repo: string | null = null, now = false, options: { subject?: string } = {}): Promise<void> {
  if (!run) {
    console.log(`${kind} ${text}`)
    return
  }
  if (repo && !now && DIGEST_KINDS.has(kind)) {
    queueDigest(repo, run, kind, text)
    return
  }
  const sent = await withHeldUpdatesAsync(repo, run, (tail) => notifyRunAsync(run, kind, text, pr, { ...options, ...tail, ...(kind === "STEP-READY" && repo ? { repo } : {}) }))
  if (!sent.ok) {
    console.error(`NOTICE-FAIL ${kind} ${sent.error}`)
    throw new Error(sent.error)
  }
}

// notifyRun 과 같지만 options.repo 가 있고 kind 가 모아 보낼 것이면 보내지 않고 쌓은 뒤 성공으로 돌려준다
export function deliverNotice(run: string, kind: string, text: string, pr: number | null = null, options: Parameters<typeof notifyRun>[4] = {}): NoticeResult {
  if (options.repo && DIGEST_KINDS.has(kind)) {
    try {
      queueDigest(options.repo, run, kind, text)
    } catch (error) {
      if (!(error instanceof LockTimeout)) throw error
      return { ok: false, error: error.message }
    }
    return { ok: true, id: "digest" }
  }
  return withHeldUpdates(options.repo ?? null, run, (tail) => notifyRun(run, kind, text, pr, { ...options, ...tail }))
}

// 바로 보내는 알림 끝에 들고 있던 LOOP-UPDATED 한 줄을 붙인다(lib/coordinator/notice-digest.ts). 보낸 뒤에만 들고 있던 것을 지운다.
// 호출자가 repo 를 넘기지 않으면 상주 루프가 정한 저장소(setNoticeOwner)에서 찾는다. CI 실패, worker 정체 알림이 repo 없이 부른다
function withHeldUpdates(given: string | null, run: string, send: (tail: { tail?: string }) => NoticeResult): NoticeResult {
  const repo = given ?? noticeOwnerRepo()
  const held = repo ? heldLoopUpdates(repo, run) : null
  const sent = send(held ? { tail: held.line } : {})
  if (sent.ok && held && repo) dropLoopUpdates(repo, run, held.count)
  return sent
}

async function withHeldUpdatesAsync(given: string | null, run: string, send: (tail: { tail?: string }) => Promise<NoticeResult>): Promise<NoticeResult> {
  const repo = given ?? noticeOwnerRepo()
  const held = repo ? heldLoopUpdates(repo, run) : null
  const sent = await send(held ? { tail: held.line } : {})
  if (sent.ok && held && repo) dropLoopUpdates(repo, run, held.count)
  return sent
}
