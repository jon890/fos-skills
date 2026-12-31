// 루프와 기본 핸들러의 알림을 Run 메일함에 보낸다. 호출자가 성공한 전송만 중복 억제 기록에 남긴다.
// Run 발신이 consumer_fenced 로 거절될 때만 발신자 없이 한 번 재시도한다. 터미널 환경은 그대로 물려준다.
import { createHash } from "node:crypto"
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { orcaJson, orcaJsonAsync } from "../orca.ts"
import { machineDir } from "../machine/machine.ts"
import { noticeBody } from "../help/notices.ts"

// 한 Run 에 저장소마다 상주 루프가 등록되면 루프마다 같은 Run 알림을 보낸다(2026-11-10 DECISION-PENDING, WATCH-ERROR 가 두 번씩 왔다).
// 루프는 자기 저장소(owner)를 setNoticeOwner 로 알린다. 보내기 전에 머신 폴더(lib/machine/machine.ts)의 run-notices/<Run>/<해시> 를 본다.
//   해시는 Run, kind, 본문이다. 다른 저장소가 NOTICE_PEER_SEC(600초) 안에 쓴 기록이 있으면 그 루프가 보냈으니 보내지 않는다.
//   PR 알림은 보지 않는다. 저장소가 다르면 다른 PR 이라 본문이 같아도 다른 일이다.
//   같은 저장소의 기록이거나 오래된 기록이면 보낸다. 같은 저장소의 되풀이 억제는 호출한 쪽의 기록이 맡는다. 보내지 못하면 기록을 지운다.
export const NOTICE_PEER_SEC = 600
let noticeOwner: string | null = null

export function setNoticeOwner(owner: string | null): void {
  noticeOwner = owner
}

// 상주 루프가 setNoticeOwner 로 정한 저장소. repo 를 넘기지 않은 바로 보내는 알림이 들고 있던 LOOP-UPDATED 를 찾을 때 쓴다(run-notice.ts)
export function noticeOwnerRepo(): string | null {
  return noticeOwner
}

function claim(run: string, kind: string, text: string, owner: string, repo?: string): { peer: boolean; file: string } {
  const hash = createHash("sha1")
    .update(`${run}\0${kind}\0${text}${repo ? `\0${repo}` : ""}`)
    .digest("hex")
  const file = join(machineDir(), "run-notices", run.replace(/[^A-Za-z0-9_.-]/g, "_"), hash)
  try {
    if (existsSync(file) && Date.now() - statSync(file).mtimeMs < NOTICE_PEER_SEC * 1000 && readFileSync(file, "utf8") !== owner) return { peer: true, file }
    mkdirSync(join(file, ".."), { recursive: true })
    writeFileSync(file, owner)
  } catch {
    /* 기록을 못 쓰면 중복 억제 없이 보낸다. 알림을 잃는 쪽이 더 나쁘다 */
  }
  return { peer: false, file }
}

type Json = Record<string, unknown>
export type NoticeResult = { ok: true; id: string } | { ok: false; error: string; unconfirmed?: true }
export type NoticeDelivery = { ok: true; data: Json } | { ok: false; error: string; timedOut?: boolean; rejected?: boolean }

// 시간 초과, 깨진 출력, 영수증 id 없음은 전달됐을 수 있어 unconfirmed 다. 봉투 ok: false 만 확정 실패다.
export function noticeOutcome(sent: NoticeDelivery): NoticeResult {
  if (!sent.ok) {
    if (sent.timedOut || !sent.rejected) return { ok: false, error: sent.error, unconfirmed: true }
    return { ok: false, error: sent.error }
  }
  const data = sent.data
  const message = data?.message as Json | undefined
  const id = message?.id ?? data?.messageId ?? data?.id
  return typeof id === "string" && id ? { ok: true, id } : { ok: false, error: "send 영수증에 메시지 id 가 없다", unconfirmed: true }
}

// options.source 는 payload 의 source 다. 기본 orch-loop 이고 요청 메시지(lib/coordinator/requests.ts)는 orch-request 를 준다. options.extra 는 payload 에 더할 칸이다
// 본문 끝에는 이 알림을 받은 코디네이터가 할 일을 `다음:` 으로 붙인다(lib/help/notices.ts). 제목과 중복 억제 해시는 붙이기 전 글(options.tail 포함)로 만든다. options.tail 은 할 일 뒤에 둘 줄이고, options.body 는 할 일을 이미 붙인 본문이다
// 확정 실패와 미확인 모두 중복 억제 기록을 지운다. 미확인을 보낸 것으로 보면 다른 저장소가 재전송을 건너뛴다.
// notifyRun 은 동기 실행이다. 다른 조회가 진행 중일 수 있는 멈춤 확인은 notifyRunAsync 를 쓴다. 그때는 출력을 읽고 시간 초과가 돈다.
type NoticeOptions = { subject?: string; repo?: string; source?: string; extra?: Record<string, unknown>; tail?: string; body?: string }

function prepareNotice(run: string, kind: string, text: string, pr: number | null, options: NoticeOptions): { peer: true } | { peer: false; mine: { file: string } | null; args: string[] } {
  const plain = options.tail ? `${text}\n${options.tail}` : text
  const mine = noticeOwner && pr === null ? claim(run, kind, plain, noticeOwner, options.repo) : null
  if (mine?.peer) return { peer: true }
  return {
    peer: false,
    mine,
    args: [
      "orchestration",
      "send",
      "--to",
      `run:${run}`,
      "--type",
      "status",
      "--subject",
      options.subject ?? `${kind} ${plain.replace(/\s+/g, " ").slice(0, 80)}`,
      "--body",
      [options.body ?? noticeBody(kind, text), ...(options.tail ? [options.tail] : [])].join("\n"),
      "--payload",
      JSON.stringify({ source: options.source ?? "orch-loop", kind, pr, ...(options.repo ? { repo: options.repo } : {}), ...options.extra }),
    ],
  }
}

function finishNotice(mine: { file: string } | null, sent: NoticeDelivery): NoticeResult {
  const outcome = noticeOutcome(sent)
  if (!outcome.ok && mine) rmSync(mine.file, { force: true })
  return outcome
}

export function notifyRun(run: string, kind: string, text: string, pr: number | null = null, options: NoticeOptions = {}): NoticeResult {
  const prepared = prepareNotice(run, kind, text, pr, options)
  if (prepared.peer) return { ok: true, id: "peer" }
  let sent = orcaJson<Json>([...prepared.args, "--from", `run:${run}`])
  if (!sent.ok && sent.rejectionCode === "consumer_fenced") sent = orcaJson<Json>(prepared.args)
  return finishNotice(prepared.mine, sent)
}

// notifyRun 과 같은 알림을 비동기로 보낸다. 멈춤 확인이 다른 worker 의 상태 조회와 겹칠 때 쓴다.
export async function notifyRunAsync(run: string, kind: string, text: string, pr: number | null = null, options: NoticeOptions = {}): Promise<NoticeResult> {
  const prepared = prepareNotice(run, kind, text, pr, options)
  if (prepared.peer) return { ok: true, id: "peer" }
  let sent = await orcaJsonAsync<Json>([...prepared.args, "--from", `run:${run}`])
  if (!sent.ok && sent.rejectionCode === "consumer_fenced") sent = await orcaJsonAsync<Json>(prepared.args)
  return finishNotice(prepared.mine, sent)
}
