// 승인 파일의 읽기·쓰기와 외부 조회. Orca 조회는 잠금 밖에서 하고 저장만 잠금 안에서 한다.
import { createHash, randomUUID } from "node:crypto"
import { copyFileSync, lstatSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs"
import { basename, dirname, join, resolve } from "node:path"
import { writeFileAtomic } from "../../../../../modules/kit/atomic-write.ts"
import { refuseRealHomeInTest } from "../../../../../modules/kit/real-home-guard.ts"
import { emptyFile, parseFile, type Approval, type ApprovalFile } from "../../core/approvals.schema.ts"
import { applyPress, latest, prune, revertPress, signalMatches, stateReason } from "../../core/approvals.ts"
import type { CheckFacts, PressInput } from "../../core/approvals.ts"
import { isObject } from "../../core/json.ts"
import { ASSIGNMENT } from "../../core/shell-args.ts"
import { payloadOf, recipientOf, senderOf, subjectOf } from "../../core/message-fields.ts"
import { orcaJson } from "../orca.ts"
import { inside, realPath, savedText, withStateLock } from "../fs.ts"
import { makeParent, orchDir, pathOf } from "../paths.ts"
import { shQuote } from "../py.ts"
import { stateFile, type StateFile } from "../state-layout.ts"
import { approvalRoot } from "./board-file.ts"
import { bodyRelation } from "./preview-bodies.ts"
import { APPROVAL_STATES, lookupWorkerTerminals } from "../worker/worker-terminal.ts"
import { livePath } from "../folder-paths.ts"

// 2026-11-10 실제 bound Run: 11089, 10019, 9270ms. 최댓값의 3배와 30초 중 큰 값.
export const WORKER_LOOKUP_MS = 33_267
// finish.board 를 설정한 저장소는 보드가 있는 루트의 승인 파일을 쓴다(보드창이 그 파일을 읽는다). 카드를 올리는 add·check·cancel 과 지식 게시(knowledge send)가 같은 파일을 본다
export const approvalsFile = (repo: string): StateFile => stateFile(approvalRoot(repo), "approvals.json")

// 승인 파일이 저장소 자신의 루트가 아니라 finish.board 가 가리키는 다른 루트에 있는지. 그러면 같은 보드를 쓰는 다른 저장소의 카드가 함께 들어 있다
export function approvalsShared(repo: string): boolean {
  return orchDir(approvalRoot(repo)) !== orchDir(repo)
}

// 테스트가 실제 홈의 승인 파일을 바꾸려 하면 폴더와 잠금을 만들기 전에 던진다
const refuseRealHome = (repo: string): void => refuseRealHomeInTest(join(orchDir(approvalRoot(repo)), "approvals.json"))

// 카드를 올린 뒤 폴더를 옮겼으면 미리보기의 경로가 옛 이름이다. 같은 보드를 쓰는 다른 저장소의 카드도 들어 있어, 정하지 못한 저장소의 경로는 그대로 둔다
function withLivePreviews(file: ApprovalFile): ApprovalFile {
  const live = (path: string): string => livePath(path, { soft: true })
  const entries = file.entries.map((entry) => {
    const { preview } = entry
    if (!preview) return entry
    return { ...entry, preview: { ...preview, path: live(preview.path), ...(preview.source ? { source: { ...preview.source, path: live(preview.source.path) } } : {}) } }
  })
  return { ...file, entries }
}

function readAt(file: StateFile): ApprovalFile {
  const source = savedText(file)
  if (source === null) return emptyFile()
  try {
    return withLivePreviews(parseFile(source))
  } catch (error) {
    throw new Error(`${file}: ${(error as Error).message}`)
  }
}

export function readApprovals(repo: string): ApprovalFile {
  return readAt(approvalsFile(repo))
}

function moveAt(file: string, now: Date): string {
  const moved = `${file}.broken-${now.getTime()}`
  renameSync(file, moved)
  return moved
}

export function moveBroken(repo: string, now: Date): string {
  refuseRealHome(repo)
  return approvalsFile(repo).write((path) => moveAt(path, now))
}

export function updateApprovals<T>(
  repo: string,
  change: (file: ApprovalFile, now: Date) => { file: ApprovalFile; result: T },
  options: { recoverBroken?: boolean; onBroken?: (path: string) => void } = {},
): T {
  return withApprovalUpdate(
    repo,
    (file, now, save) => {
      const next = change(file, now)
      if (next.file !== file) save(next.file)
      return next.result
    },
    options,
  )
}

// 보드의 거절 처리가 쓰는 순서와 같이 승인 파일을 먼저 잠근다.
// 보드 단계 번호를 재사용하기 직전에 완료된 카드만 닫을 수 있게 저장 시점을 부르는 쪽에 맡긴다.
export function withApprovalUpdate<T>(
  repo: string,
  work: (file: ApprovalFile, now: Date, save: (next: ApprovalFile) => void) => T,
  options: { recoverBroken?: boolean; onBroken?: (path: string) => void } = {},
): T {
  refuseRealHome(repo)
  const target = approvalsFile(repo)
  return withStateLock(target, (path, lock) => {
    const now = new Date()
    let file: ApprovalFile
    try {
      file = readAt(target)
    } catch (error) {
      if (!options.recoverBroken) throw error
      // 읽기 권한 오류는 손상으로 취급하지 않는다.
      if ((error as NodeJS.ErrnoException).code) throw error
      const moved = moveAt(path, now)
      options.onBroken?.(moved)
      file = { seq: now.getTime(), entries: [] }
    }
    return work(file, now, (next) => {
      writeFileAtomic(path, JSON.stringify(prune(next, now), null, 2) + "\n", {
        beforeRename: () => {
          if (!lock.held()) throw new Error(`승인 파일 잠금을 잃었다: ${target}`)
        },
      })
    })
  })
}

// 사용자가 거절하거나 고쳐 달라고 했거나 거둔 카드. 이 답을 새 카드로 덮지 않는다
export const isAnswered = (card: Approval | null): boolean => ["보내지 않음", "취소됨", "고쳐 달라"].includes(stateReason(card) ?? "")

// 새 카드를 더하면 안 되는 이유. 가장 최신 카드가 version 이고 위의 답이 없으면 null 이다. 승인 파일 잠금 안에서 본다(add --version).
// 승인은 답으로 세지 않는다. 내용이 어긋난 카드의 승인은 쓰지 않고 새 카드에서 다시 받는다
export function latestRefusal(file: ApprovalFile, id: string, version: number): string | null {
  const newest = latest(file, id)
  if (!newest) return "기록 없음"
  if (newest.version !== version) return `최신 카드는 v${newest.version} 다`
  return isAnswered(newest) ? `v${version} 에 이미 답했다: ${stateReason(newest)}` : null
}

// 낱말로 나눈 명령을 셸에 그대로 넣을 수 있는 글로 잇는다. 앞에 붙은 환경 변수는 값만 따옴표로 감싸야 대입으로 읽힌다
export function commandText(words: readonly string[]): string {
  const command = words.findIndex((word) => !ASSIGNMENT.test(word))
  return words.map((word, i) => (command < 0 || i < command ? word.slice(0, word.indexOf("=") + 1) + shQuote(word.slice(word.indexOf("=") + 1)) : shQuote(word))).join(" ")
}

export function previewSha(file: string): string | null {
  try {
    return createHash("sha256").update(readFileSync(file)).digest("hex")
  } catch {
    return null
  }
}

// 함께 복사할 본문 파일의 한도. content-preview 의 본문(body.md)은 몇 KB 라, 넘는 파일은 본문이 아니라고 보고 남긴다
export const BODY_COPY_MAX_BYTES = 1024 * 1024
export const BODY_COPY_MAX_FILES = 20

// 카드가 지금도 누른 것과 같은지 재는 해시. 원문을 함께 둔 카드는 원문이 바뀌어도 바뀐 것으로 본다
export function intactSha(preview: { path: string; source?: { path: string; sha256: string } }): string | null {
  if (preview.source && previewSha(preview.source.path) !== preview.source.sha256) return null
  return previewSha(preview.path)
}

// 관계를 보려고 읽는 옆 파일. 읽지 못하면 관계를 모르는 것으로 두고, 다른 일의 파일 때문에 카드가 막히지 않게 한다
function textOrEmpty(file: string): string {
  try {
    return readFileSync(file, "utf8")
  } catch {
    return ""
  }
}

export type KeptPreview = { path: string; sha256: string; copied: string[]; skipped: string[]; unrelated: string[] }

// 승인 대기가 며칠 열려 있어도 미리보기가 남게 한다. 세션 임시 폴더는 재부팅에 비워진다(2026-12-03).
// previews 폴더 밖의 미리보기는 <previews>/<id>/<내용 해시 앞 12자리>/ 에 복사하고, 같은 폴더의 *.md 가운데 이 미리보기의 본문도 함께 복사한다.
// 본문인지는 lib/board/preview-bodies.ts 가 가린다. 관계를 알 수 없는 *.md 는 복사하지 않고 unrelated 로 알린다.
// 본문이라도 하위 폴더, 링크, 한도를 넘는 파일은 복사하지 않고 skipped 로 알린다. 원본은 건드리지 않는다.
// 미리보기나 본문 하나라도 바뀌면 폴더가 달라 앞 버전 복사본을 덮지 않는다. 카드가 닫히면 정기 정리가 <id>/ 를 통째로 옮긴다.
// previews 폴더 안의 미리보기는 그대로 둔다. 읽지 못하면 null.
// asked 는 사람이 --body 로 고른 옆 파일의 이름이다. 관계를 묻지 않고 본문으로 본다.
export function keepPreview(repo: string, id: string, source: string, asked: string[] = []): KeptPreview | null {
  const sha256 = previewSha(source)
  if (!sha256) return null
  const dir = pathOf("previews", repo)
  if (inside(resolve(source), resolve(dir)) || inside(realPath(source), realPath(dir))) return { path: source, sha256, copied: [], skipped: [], unrelated: [] }
  const bodies: { name: string; data: Buffer }[] = [],
    skipped: string[] = [],
    unrelated: string[] = []
  const from = dirname(source)
  const relation = bodyRelation({ dir: resolve(from), name: basename(source), text: readFileSync(source, "utf8") })
  const chosen = new Set(asked.map((name) => name.normalize("NFC")))
  const siblings = readdirSync(from, { withFileTypes: true })
    .filter((entry) => entry.name !== basename(source) && entry.name.endsWith(".md"))
    .map((entry) => ({ entry, known: chosen.has(entry.name.normalize("NFC")) || relation.named(entry.name) }))
    .sort((a, b) => Number(b.known) - Number(a.known) || a.entry.name.localeCompare(b.entry.name))
  for (const { entry, known } of siblings) {
    const file = join(from, entry.name)
    const readable = entry.isFile() && lstatSync(file).size <= BODY_COPY_MAX_BYTES
    if (!known && !relation.featureSpec && !(readable && relation.embeds(textOrEmpty(file)))) {
      unrelated.push(file)
      continue
    }
    if (!readable || bodies.length >= BODY_COPY_MAX_FILES) {
      skipped.push(file)
      continue
    }
    bodies.push({ name: entry.name, data: readFileSync(file) })
  }
  // 폴더 이름은 미리보기와 함께 복사할 본문 전체의 내용으로 정한다. 본문만 바뀌어도 다른 폴더라,
  // keep-open 으로 남은 카드나 앞 버전이 가리키는 복사본을 덮지 않는다
  const key = createHash("sha256").update(sha256)
  for (const body of bodies) key.update(`\0${body.name}\0`).update(createHash("sha256").update(body.data).digest("hex"))
  const target = join(dir, id, key.digest("hex").slice(0, 12))
  const copy = join(target, basename(source))
  makeParent(copy, repo)
  copyFileSync(source, copy)
  if (previewSha(copy) !== sha256) throw new Error(`미리보기 복사본이 원본과 다르다: ${copy}`)
  for (const body of bodies) writeFileSync(join(target, body.name), body.data)
  return { path: copy, sha256, copied: bodies.map((body) => join(target, body.name)), skipped, unrelated }
}

export const RUNTIME_ORIGIN = "board-runtime"

export function readSignal(entry: Approval): CheckFacts["message"] {
  if (entry.press?.action !== "approve") return { found: false }
  // 기존 창은 첫 조회의 짧은 응답을 그대로 대조한다. 범위를 넓힐 때는 전체 신호를 검증한다.
  for (const { messages, full } of pressInbox(entry, entry.press.origin === RUNTIME_ORIGIN)) {
    if (full) {
      const receipt = matchPressSignal(entry, messages)
      if (receipt) return { found: true, sender: receipt.sender }
      continue
    }
    const message = messages.find((m) => isObject(m) && signalMatches(payloadOf(m), entry))
    if (isObject(message)) return { found: true, sender: senderOf(message) }
  }
  return { found: false }
}

const PRESS_INBOX_TIMEOUT_MS = 10_000
type PressAction = PressInput["action"]
// 누름마다 올린 Run 으로 보내는 신호의 종류와 제목. 보내는 쪽(recordPress)과 메일함에서 찾는 쪽(readPressSignal)이 함께 쓴다
const PRESS_SIGNALS: Record<PressAction, { type: string; title: string }> = {
  approve: { type: "status", title: "APPROVED" },
  revise: { type: "status", title: "REVISE" },
  decline: { type: "question", title: "DECLINED" },
}
const pressSubject = (entry: Approval, action: PressAction): string => `${PRESS_SIGNALS[action].title} ${entry.id} ${entry.version}`

function* pressInbox(entry: Approval, full: boolean) {
  // 최근 신호는 한 번에 찾는다. 첫 조회가 꽉 찼을 때만 같은 시간 한도 안에서 한 번 더 찾는다.
  const deadline = performance.now() + PRESS_INBOX_TIMEOUT_MS
  for (const limit of [200, 1000]) {
    const timeoutMs = Math.ceil(deadline - performance.now())
    if (timeoutMs <= 0) return
    const result = orcaJson<{ messages?: unknown }>(["orchestration", "inbox", "--terminal", `run:${entry.run}`, "--limit", String(limit), ...(full ? ["--full"] : [])], { timeoutMs })
    if (!result.ok || !Array.isArray(result.data?.messages)) return
    yield { messages: result.data.messages as unknown[], full }
    if (result.data.messages.length < limit) break
    full = true
  }
}

function matchPressSignal(entry: Approval, messages: unknown[], messageId?: string) {
  const press = entry.press
  if (!press) return null
  for (const message of messages) {
    if (!isObject(message) || typeof message.id !== "string" || !message.id || (messageId !== undefined && message.id !== messageId)) continue
    if (message.type !== PRESS_SIGNALS[press.action].type || recipientOf(message) !== `run:${entry.run}` || subjectOf(message) !== pressSubject(entry, press.action)) continue
    const payload = payloadOf(message)
    if (payload.source !== "board-approval" || payload.action !== press.action || payload.id !== entry.id || payload.version !== entry.version || payload.nonce !== press.nonce) continue
    const sender = senderOf(message)
    if (sender) return { id: message.id, sender }
  }
  return null
}

// 누름의 신호가 올린 Run 의 메일함에 도착했는지. 없거나 메일함을 읽지 못하면 null 이다. messageId 를 주면 그 메시지만 본다
export function readPressSignal(entry: Approval, messageId?: string): { id: string; sender: string } | null {
  if (!entry.press) return null
  for (const { messages } of pressInbox(entry, true)) {
    const receipt = matchPressSignal(entry, messages, messageId)
    if (receipt) return receipt
  }
  return null
}

export function readDeclineSignal(entry: Approval, messageId?: string): { id: string; sender: string } | null {
  return entry.press?.action === "decline" ? readPressSignal(entry, messageId) : null
}

export async function signalWorkers(handles: string[]): Promise<CheckFacts["workers"]> {
  const result = await lookupWorkerTerminals([...new Set(handles.filter(Boolean))], { states: APPROVAL_STATES, deadline: Date.now() + WORKER_LOOKUP_MS })
  return result.ok ? { ok: true, workerHandles: new Set(result.found.keys()) } : { ok: false }
}

// 이 터미널이 worker 인지와, 모르면(null) 그 까닭이 Orca 조회 시간 초과인지. ms 는 조회에 걸린 시간이다.
export type SelfCheck = { worker: boolean | null; timeout: boolean; ms: number }

export async function checkSelfWorker(): Promise<SelfCheck> {
  const handle = process.env.ORCA_TERMINAL_HANDLE
  if (!handle) return { worker: false, timeout: false, ms: 0 }
  const started = Date.now()
  const result = await lookupWorkerTerminals([handle], { states: APPROVAL_STATES, deadline: started + WORKER_LOOKUP_MS })
  const ms = Date.now() - started
  return result.ok ? { worker: result.found.has(handle), timeout: false, ms } : { worker: null, timeout: result.timeout, ms }
}

// 판정이 Orca 조회 시간 초과로 모름(null)이면 한 번 다시 묻는다. Orca 가 잠깐 늦은 것을 거절로 끝내지 않는다. 다시 묻기 전에 note 로 알린다
export async function checkSelfWorkerRetrying(note: (line: string) => void, check: () => Promise<SelfCheck> = checkSelfWorker): Promise<SelfCheck & { retried: boolean }> {
  const first = await check()
  if (first.worker !== null || !first.timeout) return { ...first, retried: false }
  note(`worker 판정이 Orca 응답 지연으로 ${Math.round(first.ms / 1000)}초 만에 시간을 넘겼다. 한 번 다시 묻는다`)
  return { ...(await check()), retried: true }
}

export type PressRequest = Pick<PressInput, "id" | "version" | "action" | "note" | "origin">
export type PressOutcome = { ok: true; messageId: string } | { ok: false; reason: string }
// 창의 PRESS_TIMEOUT_MS 는 worker 조회, 저장 잠금, 발송, 메일함 조회, 복구를 포함한다.
export const SEND_TIMEOUT_MS = 30_000
const REVERT_FAILED = "승인 기록을 되돌리지 못했어요. 코디네이터에게 다시 올려 달라고 하세요"

// 기존 창과 공통 처리기가 같은 잠금을 쓴다. 공통 처리기의 추가 판정도 저장 직전에 한다.
export async function recordPress(
  repo: string,
  request: PressRequest,
  guard?: { preserveOrigin?: boolean; beforeLock: () => boolean; locked: (entry: Approval) => string | null },
): Promise<PressOutcome> {
  if (guard && !guard.preserveOrigin) request = { ...request, origin: RUNTIME_ORIGIN }
  else if (request.origin === RUNTIME_ORIGIN) return { ok: false, reason: "창에서 다시 확인해 주세요" }
  const terminal = process.env.ORCA_TERMINAL_HANDLE || null
  if (terminal) {
    const { worker } = await checkSelfWorker()
    if (worker !== false) return { ok: false, reason: worker ? "worker 터미널에서는 누를 수 없어요" : "worker 터미널인지 확인하지 못했어요" }
  }
  if (guard && !guard.beforeLock()) return { ok: false, reason: "처음 요청한 반장을 확인할 수 없어요" }
  const nonce = randomUUID()
  let pressed: Approval
  try {
    const written = updateApprovals<{ refusal: string } | { entry: Approval }>(repo, (file, now) => {
      const next = applyPress(file, { ...request, terminal, nonce }, now)
      if ("entry" in next && guard) {
        const refusal = guard.locked(next.entry)
        if (refusal) return { file, result: { refusal } }
      }
      return { file: "file" in next ? next.file : file, result: next }
    })
    if ("refusal" in written) return { ok: false, reason: written.refusal }
    pressed = written.entry
  } catch (error) {
    if (guard) return { ok: false, reason: "승인 기록을 저장하지 못했어요" }
    return { ok: false, reason: `승인 파일을 쓰지 못했어요: ${(error as Error).message}` }
  }
  const decline = request.action === "decline"
  const subject = pressSubject(pressed, request.action)
  const body = (
    decline ? [pressed.title, pressed.note] : [subject, pressed.title, pressed.then ? `승인 뒤 할 일: ${pressed.then}` : "", pressed.preview ? `미리보기: ${pressed.preview.path}` : "", pressed.note]
  )
    .filter(Boolean)
    .join("\n")
  const payload = JSON.stringify({ source: "board-approval", action: request.action, id: pressed.id, version: pressed.version, nonce })
  const sent = orcaJson<Record<string, unknown>>(
    ["orchestration", "send", "--to", `run:${pressed.run}`, "--type", PRESS_SIGNALS[request.action].type, "--subject", subject, "--body", body, "--payload", payload],
    {
      timeoutMs: SEND_TIMEOUT_MS,
    },
  )
  const message = sent.ok ? sent.data?.message : null
  const id = sent.ok ? ((isObject(message) ? message.id : undefined) ?? sent.data?.messageId ?? sent.data?.id) : null
  if (sent.ok && typeof id === "string" && id) return { ok: true, messageId: id }
  if (sent.ok || !sent.rejected) {
    const delivered = readPressSignal(pressed)
    if (delivered) return { ok: true, messageId: delivered.id }
    if (guard) return { ok: false, reason: "첫 답을 기록했어요. 신호가 도착했는지 다시 확인해 주세요" }
    if (decline) return { ok: false, reason: "거절 신호가 도착했는지 확인하지 못했어요. 코디네이터에게 카드를 다시 올려 달라고 하세요" }
  }
  const why = sent.ok ? "신호 영수증에 메시지 id 가 없어요" : sent.error
  try {
    const restored = updateApprovals(repo, (file) => {
      const back = revertPress(file, pressed.id, pressed.version, nonce)
      return { file: "file" in back ? back.file : file, result: back }
    })
    if (decline && "skipped" in restored) return { ok: false, reason: "Orca가 거절 신호를 받지 않았고 카드가 바뀌었어요. 코디네이터에게 다시 올려 달라고 하세요" }
  } catch {
    return { ok: false, reason: REVERT_FAILED }
  }
  if (decline) return { ok: false, reason: "Orca가 거절 신호를 받지 않았어요. 이 카드에서 다시 제출할 수 있어요" }
  if (guard) return { ok: false, reason: "신호가 거절됐어요. 카드 상태를 확인해 주세요" }
  return { ok: false, reason: `신호를 보내지 못했어요: ${why.split("\n")[0]}` }
}
