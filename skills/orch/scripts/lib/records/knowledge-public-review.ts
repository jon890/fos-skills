// 받는 fos-skills 메인의 공개 지식 처리: 수신 검증, 주제별 원고, 원고 확인, 게시 승인 카드(설계 「수신과 최종 승인」).
// 게시와 PR 상태 회수, 후보별 회신은 knowledge-public-publish.ts 가 맡는다. 상주 루프(loop/steps/requests.ts)가 틱마다 publicTick 을 부른다.
//
// 한 틱의 차례:
//   1. 받기   공개 요청 가운데 처리 기록에 없는 것을 검증해 등록한다. 허용 목록, 출처, 보낸 쪽 승인 고정본을 대조한다
//   2. 원고   묶음마다 고정한 기본 브랜치의 문서, 같은 주제의 열린 공개 PR 과 대조해 주제별 원고를 만든다
//   3. 확인   자동 규칙에 걸린 후보만 값 없는 사유로 닫는다. 사람 확인(orch knowledge public --confirm)이 없으면 카드를 만들지 않는다
//   4. 카드   원고를 content-preview 로 그려 post 카드를 올린다. 카드 버전, 미리보기 해시, 원고 해시를 묶는다
//   5. 승인   승인 소비 전에 예정 게시 버전과 해시를 적고 카드를 쓴다. 재시작하면 소비 기록과 미리보기 해시로 같은 작업만 잇는다
//             카드가 원고와 어긋나면 원고 버전마다 한 번 새 카드를 올린다. 거절하거나 취소한 카드는 이유와 할 일만 한 번 남긴다
//             누른 답을 처리하지 못한 채 기한이 지나 닫힌 카드는 취소가 아니다. 승인이면 새 카드로 다시 묻고, 고치기면 적은 의견을 그대로 따른다
// 원격 호출(git, GitHub, 카드)은 잠금 밖에서 하고, 결과는 처리 기록 잠금 안에서 rev 를 대조해 쓴다.

import { splitNext, withNext } from "../help/next.ts"
import { mkdirSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { latest, stateReason } from "../../core/approvals.ts"
import type { Approval } from "../../core/approvals.ts"
import { parseFile } from "../../core/approvals.schema.ts"
import {
  type CandidateResult,
  checkAutomatic,
  checkDocFile,
  checkText,
  type Line,
  checkPublic,
  docPath,
  keyForTopic,
  keyOfPath,
  lostLine,
  mergeDoc,
  parseEvidence,
  type Payload,
  type PayloadCandidate,
  PUBLIC_BRANCH_PREFIX,
  PUBLIC_LAYER,
  strictDoc,
  readPayload,
  renderDoc,
  sameContent,
  sha256,
} from "../../core/knowledge-public.ts"
import { approvalsFile, isAnswered, readApprovals, previewSha } from "../board/approvals.ts"
import { findPreviewGenerators } from "../board/preview-generators.ts"
import { answerRequest, isPublicRequest, listRequests, type RequestRecord } from "../coordinator/requests.ts"
import { isClosed } from "../../core/main-coordinator.ts"
import { mainCheckout } from "../git.ts"
import { pathOf } from "../paths.ts"
import { real, savedText } from "../fs.ts"
import { run } from "../proc.ts"
import { boardApproval } from "../../board/board-approval.ts"
import { readKnowledgeState } from "./knowledge-due.ts"
import type { PublicDay } from "./knowledge-state.schema.ts"
import { publicSettings } from "./knowledge.ts"
import { byCodeUnit, publicDataDir, type PublicFile, type PublicRead, readPublicDocs } from "./knowledge-public-read.ts"
import { collectPr, publishOne, publishPlace, replyAll } from "./knowledge-public-publish.ts"
import {
  bundleKey,
  candidateKey,
  changedCandidates,
  closeCandidate,
  type Draft,
  type DraftFile,
  openCandidates,
  type PublicStore,
  readStore,
  registerRequest,
  releasePublish,
  type StoredBundle,
  type TopicPlan,
  updateStore,
} from "./knowledge-public-store.ts"

// 외부와 닿는 곳. 테스트는 가짜를 넣는다. git 과 GitHub 은 lib/proc.ts 의 withRun 과 lib/github/port.ts 의 withGitHub 로 바꾼다
export type ReviewPorts = {
  base: () => PublicRead
  snapshot: (repo: string, bundle: string) => PublicDay | null
  preview: (input: { md: string; html: string; title: string }) => string | null
  // ifLatest 를 주면 가장 최신 카드가 그 버전이고 사용자의 답이 없을 때만 올린다. 조건이 맞지 않으면 skipped 다
  addCard: (input: { id: string; title: string; preview: string; then: string; ifLatest?: number }) => Promise<{ version: number } | { error: string; skipped?: boolean }>
  card: (id: string) => Approval | null
  // 같은 id 의 모든 카드. 다른 카드로 바뀐 옛 버전도 든다. 없으면 card 가 주는 최신 카드만 본다
  cards?: (id: string) => Approval[]
  // 열린 카드를 거둔다. 거두지 못했으면 이유다
  cancel: (id: string, reason: string) => Promise<string | null>
  consume: (id: string, version: number) => Promise<{ ok: true } | { ok: false; reason: string }>
  answer: (number: number, action: "accept" | "reject" | "hold", reason: string) => { ok: boolean; line?: string }
}

// log 는 줄을 바로 로그에 쓴다. 한 번만 알리는 줄은 쓴 뒤에 알렸다고 적으므로, 끊기면 잃지 않고 한 번 더 나온다
export type TickContext = { repo: string; main: string; today: string; now: string; ports?: Partial<ReviewPorts>; log?: (line: string) => void }

export const shortId = (key: string) => sha256(key).slice(0, 8)
export const cardId = (key: string) => `knowledge-public-${shortId(key)}`

// ── 1. 받기 ──

function sourceAllowed(sources: readonly string[], repo: string): boolean {
  const mine = real(repo)
  const name = repo.split("/").filter(Boolean).at(-1) ?? ""
  return sources.some((s) => (s.startsWith("/") ? real(s) === mine : s === name))
}

export type Received =
  | { action: "registered"; bundle: string; fresh: number; referenced: number; conflicts: number }
  | { action: "rejected"; reason: string }
  | { action: "held"; reason: string }
  | { action: "known" }

// 공개 요청 하나를 검증해 처리 기록에 넣는다. 받기 전에 거절하면 원고를 만들지 않는다
export function receive(
  record: RequestRecord,
  input: { sources: string[] | null; snapshot: PublicDay | null | "error"; store: PublicStore },
): { verdict: Received; payload: Payload | null; excluded: Record<string, CandidateResult> } {
  if (input.store.requests[String(record.number)]) return { verdict: { action: "known" }, payload: null, excluded: {} }
  if (input.sources === null) return { verdict: { action: "held", reason: "받는 쪽 허용 목록(knowledge.public_sources)이 없다" }, payload: null, excluded: {} }
  if (!sourceAllowed(input.sources, record.from.repo)) return { verdict: { action: "rejected", reason: "공개 지식을 받도록 허용하지 않은 송신 저장소다" }, payload: null, excluded: {} }
  const read = readPayload(record.body)
  if (!read.ok) return { verdict: { action: "held", reason: read.reason }, payload: null, excluded: {} }
  const p = read.payload
  if (real(p.source.repo) !== real(record.from.repo) || p.source.run !== record.from.run || p.deliveryId !== record.delivery_id) {
    return { verdict: { action: "rejected", reason: "요청 기록의 출처와 공개 데이터의 출처가 다르다" }, payload: null, excluded: {} }
  }
  if (input.snapshot === "error") return { verdict: { action: "held", reason: "보낸 쪽 승인 고정본을 읽지 못했다" }, payload: null, excluded: {} }
  if (!input.snapshot || input.snapshot.hash !== p.hash || input.snapshot.deliveryId !== p.deliveryId) {
    return { verdict: { action: "rejected", reason: "보낸 쪽 승인 고정본과 공개 데이터가 다르다" }, payload: null, excluded: {} }
  }
  const excluded: Record<string, CandidateResult> = {}
  for (const c of p.candidates) if (c.layer !== PUBLIC_LAYER) excluded[c.id] = { status: "excluded", note: "공개 층 후보가 아니다" }
  const normalized: Payload = { ...p, source: { repo: real(record.from.repo), run: p.source.run } }
  return { verdict: { action: "registered", bundle: "", fresh: 0, referenced: 0, conflicts: 0 }, payload: normalized, excluded }
}

// ── 2. 원고 ──

const STALE_FROM = /^실측 \d{4}-\d{2}-\d{2},/

// 후보 하나가 문서에 보태는 맥락과 근거. 묶음 단계가 만든 오래된 쪽 표시(실측 출처)는 본문에 넣지 않는다.
// 오래된 쪽 표시만 있는 고침은 다시 확인한 근거가 없다. 공개 화면에서 다시 확인한 날짜와 방법이 든 사실이 와야 날짜를 갱신한다
export type Contribution = { context: Line[]; evidence: Line[]; repoDoc: string | null; staleOnly: boolean }

export function contribution(c: PayloadCandidate): Contribution {
  const context: Line[] = []
  const evidence: Line[] = []
  let repoDoc: string | null = null
  let stale = false
  for (const f of c.facts) {
    if (STALE_FROM.test(f.source)) {
      stale = true
      continue
    }
    const e = parseEvidence(f.source)
    if (e?.kind === "repo") repoDoc ??= e.path
    context.push({ text: f.fact, date: f.date })
    if (f.source.trim()) evidence.push({ text: f.source.trim(), date: f.date })
  }
  return { context, evidence, repoDoc, staleOnly: stale && context.length === 0 }
}

// 후보의 주제 키. 기존 쪽 고침은 고칠 쪽 경로, 그 밖은 같은 주제의 기존 문서 키나 새 키다
export function keyFor(c: PayloadCandidate, files: readonly PublicFile[]): string {
  // 고칠 쪽이 지워졌거나 이름이 바뀌었으면 주제로 찾는다
  const fixed = keyOfPath(c.fix.trim())
  if (fixed && files.some((f) => f.key === fixed)) return fixed
  return keyForTopic(c.topic, files)
}

export type DraftBuild = { draft: Omit<Draft, "version" | "review" | "card">; closed: Array<{ id: string; result: CandidateResult }> }

// 묶음의 열린 후보로 원고를 만든다. others 는 다른 묶음의 열린 공개 PR 이 바꾸는 경로와 그 PR 주소다.
// overrides 는 확인 담당자가 고친 본문이다. 그 경로의 원문 줄은 고친 본문으로 카드 단계가 본다
export function buildDraft(
  open: readonly PayloadCandidate[],
  base: { commit: string; files: readonly PublicFile[] },
  others: ReadonlyMap<string, string>,
  overrides: Record<string, string> = {},
): DraftBuild {
  const closed: DraftBuild["closed"] = []
  const groups = new Map<string, { topic: string; members: Array<{ c: PayloadCandidate; part: Contribution }> }>()
  for (const c of open) {
    const part = contribution(c)
    if (part.repoDoc !== null) {
      closed.push({ id: c.id, result: { status: "excluded", note: `원본 문서 ${part.repoDoc} 에서 관리한다` } })
      continue
    }
    if (part.staleOnly) {
      closed.push({ id: c.id, result: { status: "excluded", note: "다시 확인한 근거가 없다. 공개 화면에서 다시 확인한 날짜와 방법을 새 사실로 보낸다" } })
      continue
    }
    const key = keyFor(c, base.files)
    // 카드 단계는 문서의 원문 줄도 본다(checkDocFile). 여기서 함께 보지 않으면 후보 하나가 묶음 전체를 끝없이 붙잡는다
    const own = [
      checkAutomatic({ topic: c.topic, context: part.context.map((l) => l.text), evidence: part.evidence.map((l) => l.text) }),
      ...(overrides[docPath(key)] === undefined ? [checkText(renderDoc(mergeDoc(null, c.topic, part.context, part.evidence)))] : []),
    ]
    const reasons = [...new Set(own.flatMap((v) => (v.verdict === "blocked" ? v.reasons : [])))]
    if (reasons.length) {
      closed.push({ id: c.id, result: { status: "excluded", note: `공개 검사: ${reasons.join(", ")}` } })
      continue
    }
    const group = groups.get(key) ?? { topic: base.files.find((f) => f.key === key)?.doc?.topic ?? c.topic, members: [] }
    group.members.push({ c, part })
    groups.set(key, group)
  }
  const topics: TopicPlan[] = []
  const files: Draft["files"] = []
  for (const [key, group] of [...groups].sort(([a], [b]) => byCodeUnit(a, b))) {
    const path = docPath(key)
    const ids = group.members.map((m) => m.c.id)
    const waitPr = others.get(path)
    if (waitPr) {
      topics.push({ key, topic: group.topic, path, candidates: ids, action: "wait", note: waitPr })
      continue
    }
    const current = base.files.find((f) => f.key === key)
    const waitFile = (why: string) => topics.push({ key, topic: group.topic, path, candidates: ids, action: "wait", note: `${path}@${base.commit.slice(0, 12)} ${why}` })
    // 기본 브랜치의 문서 꼴을 읽지 못하면 덮어쓰지 않고, 그 문서가 고쳐질 때까지 기다린다
    if (current && !current.doc) {
      waitFile("문서 꼴을 읽지 못했다")
      continue
    }
    const existing = current?.doc ?? null
    const merged = mergeDoc(
      existing,
      group.topic,
      group.members.flatMap((m) => m.part.context),
      group.members.flatMap((m) => m.part.evidence),
    )
    if (existing && sameContent(existing, merged) && existing.verified === merged.verified) {
      topics.push({ key, topic: group.topic, path, candidates: ids, action: "existing", note: `${path}@${base.commit.slice(0, 12)}` })
      continue
    }
    // 쓸 내용이 있는데 사람이 더한 절처럼 다시 쓰면 사라질 글이 있을 때도 같다
    const lost = current ? lostLine(current.text) : null
    if (lost !== null) {
      waitFile(`정해진 꼴에 없는 글이 ${lost}줄에 있다`)
      continue
    }
    const whole = checkAutomatic({ ...merged, path })
    if (whole.verdict === "blocked") {
      for (const id of ids) closed.push({ id, result: { status: "excluded", note: `공개 검사: ${whole.reasons.join(", ")}` } })
      continue
    }
    topics.push({ key, topic: group.topic, path, candidates: ids, action: "change", note: "" })
    files.push({ path, text: renderDoc(merged) })
  }
  const title = `docs(knowledge): 공개 지식 문서 ${files.length}건을 갱신한다`
  const body = ["공개 지식 문서를 더하거나 고친다.", "", ...topics.filter((t) => t.action === "change").map((t) => `- \`${t.path}\`: ${t.topic}`), ""].join("\n")
  const hash = sha256(JSON.stringify({ files, title, body }))
  return { draft: { hash, baseCommit: base.commit, topics, files, title, body }, closed }
}

// 열린 PR 이 아니라 기본 브랜치의 문서가 고쳐지기를 기다리는 주제인지. buildDraft 가 문서와 커밋으로 시작하는 이유를 적는다
const waitsForFile = (t: TopicPlan): boolean => t.action === "wait" && t.note.startsWith(`${t.path}@`)

// 문서가 고쳐지기를 기다리는 이유. 기본 브랜치의 커밋이 바뀌어도 같은 이유는 같은 글이다
function fileWaits(store: PublicStore, bundle: StoredBundle): string[] {
  if (!openCandidates(store, bundle).length) return []
  return (bundle.draft?.topics ?? []).filter(waitsForFile).map((t) => t.note.replace(/@[0-9a-f]+/, ""))
}

// 고친 본문의 후보가 하나라도 다른 문서로 가면(옛 이름 규칙으로 만든 원고, 지워진 고칠 문서) 그 본문을 원고에서 뺀다.
// 새 경로로 옮기지 않는다. 그 문서에 함께 모이는 다른 후보의 사실을 덮을 수 있다. lostEdits 에 남겨 tellLost 가 파일로 쓰고 알린다
function dropEdits(bundle: StoredBundle, open: readonly PayloadCandidate[], files: readonly PublicFile[]): void {
  const edits = bundle.overrides ?? {}
  for (const t of bundle.draft?.topics ?? []) {
    const text = edits[t.path]
    if (text === undefined || open.every((c) => !t.candidates.includes(c.id) || docPath(keyFor(c, files)) === t.path)) continue
    delete edits[t.path]
    bundle.lostEdits = [...(bundle.lostEdits ?? []), { path: t.path, text }]
  }
}

// 문서가 고쳐지기를 기다리는 이유를 한 번씩 알린다. 로그를 쓴 뒤에 알렸다고 적어, 그 사이 끊기면 다음 회차에 다시 나온다
function tellWaits(ctx: TickContext, key: string, lines: string[], flush: () => void): void {
  const store = readStore(ctx.repo)
  const told = store.bundles[key].waitTold ?? []
  const waits = fileWaits(store, store.bundles[key])
  if (waits.length === told.length && waits.every((why) => told.includes(why))) return
  for (const why of waits) {
    if (told.includes(why)) continue
    const next = "기본 브랜치의 그 문서를 PR 로 고친다. 남길 글은 작업 맥락이나 근거의 목록으로 옮기고 나머지는 지운다. 고치면 루프가 이어서 원고를 만든다"
    lines.push(withNext(`KNOWLEDGE-PUBLIC-WAIT ${shortId(key)} ${why}. 덮어쓰지 않고 고칠 때까지 기다린다`, next))
  }
  flush()
  updateStore(ctx.repo, (s) => void (s.bundles[key].waitTold = waits))
}

// 원고에서 뺀 고친 본문을 파일로 쓰고 알린다. 알린 것만 기록에서 지운다. 이름에 내용의 해시를 넣어 앞서 남긴 본문을 덮지 않는다
function tellLost(ctx: TickContext, key: string, edit: DraftFile, lines: string[], flush: () => void): void {
  const file = join(publicDataDir(ctx.repo), "edits", `${shortId(key)}-${sha256(edit.path + "\0" + edit.text).slice(0, 12)}.md`)
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, edit.text)
  const what = `문서의 이름이 바뀌어 ${edit.path} 의 고친 본문을 새 원고에 쓰지 않았다. 그 본문은 ${file} 에 있다`
  lines.push(withNext(`KNOWLEDGE-PUBLIC-WAIT ${shortId(key)} ${what}`, "새 원고를 읽고, 남길 글을 orch knowledge public 의 --edit 로 다시 넣는다"))
  flush()
  updateStore(ctx.repo, (s) => {
    const left = (s.bundles[key].lostEdits ?? []).filter((e) => e.path !== edit.path || e.text !== edit.text)
    if (left.length) s.bundles[key].lostEdits = left
    else delete s.bundles[key].lostEdits
  })
}

async function tellDrafts(ctx: TickContext, lines: string[], flush: () => void): Promise<void> {
  for (const bundle of Object.values(readStore(ctx.repo).bundles)) {
    await guarded(bundle.key, lines, () => tellWaits(ctx, bundle.key, lines, flush))
    for (const edit of bundle.lostEdits ?? []) await guarded(bundle.key, lines, () => tellLost(ctx, bundle.key, edit, lines, flush))
  }
}

// 받는 쪽 확인 담당자가 고친 본문(orch knowledge public --edit)을 원고에 얹는다. 고친 본문도 같은 자동 규칙을 다시 거친다
export function withOverrides(built: DraftBuild, overrides: Record<string, string>): DraftBuild {
  if (!Object.keys(overrides).length) return built
  const files = built.draft.files.map((f) => (overrides[f.path] !== undefined ? { ...f, text: overrides[f.path] } : f))
  // 고친 본문이 덮은 원래 원고도 해시에 넣는다. 기준 브랜치가 같은 문서를 바꾸면 해시가 바뀌어 다시 확인과 승인을 받는다
  const replaced = built.draft.files.filter((f) => overrides[f.path] !== undefined).map((f) => f.text)
  const hash = sha256(JSON.stringify({ files, title: built.draft.title, body: built.draft.body, replaced }))
  return { ...built, draft: { ...built.draft, files, hash } }
}

// 다른 묶음의 열린 공개 PR 이 바꾸는 경로(같은 주제를 기다리게 한다)
export function openPrPaths(store: PublicStore, except: string): Map<string, string> {
  const out = new Map<string, string>()
  for (const b of Object.values(store.bundles)) {
    if (b.key === except || !b.publish || !b.draft || ["merged", "closed"].includes(b.publish.state)) continue
    if (b.publish.pr === null && !["pushed", "open"].includes(b.publish.state)) continue
    for (const f of b.draft.files) out.set(f.path, b.publish.url ?? `${b.publish.branch} 브랜치`)
  }
  return out
}

// 다른 묶음의 끝나지 않은 게시(예정 게시 포함)가 같은 경로를 바꾸는지. 같은 문서를 고치는 PR 이 둘 열리지 않게 승인 단계가 본다
function publishing(store: PublicStore, except: string, files: Draft["files"]): boolean {
  const paths = new Set(files.map((f) => f.path))
  return Object.values(store.bundles).some((b) => b.key !== except && b.publish !== null && !["merged", "closed"].includes(b.publish.state) && !!b.draft?.files.some((f) => paths.has(f.path)))
}

// ── 4. 카드 ──

export function previewMarkdown(draft: Draft): string {
  const lines = [`# ${draft.title}`, "", draft.body, "", "## 게시할 파일", ""]
  for (const f of draft.files) lines.push(`### ${f.path}`, "", "```markdown", f.text.trimEnd(), "```", "")
  const kept = draft.topics.filter((t) => t.action !== "change")
  if (kept.length) {
    lines.push("## 게시하지 않는 주제", "")
    for (const t of kept) lines.push(`- ${t.topic}: ${t.action === "existing" ? "이미 반영" : waitsForFile(t) ? "문서를 고칠 때까지 기다린다" : "열린 PR 을 기다린다"} ${t.note}`)
    lines.push("")
  }
  return lines.join("\n")
}

// 원고 버전마다 새 카드를 올렸는지와, 할 일을 이미 알린 카드(`<카드 버전> <이유>`). 원고에 함께 저장해 새 버전이 되면 사라진다.
// answered 는 새 카드를 올리기 전에 사용자가 답한 카드의 버전이다. 카드 기록이 지워져도 답했다는 것을 안다.
// missed 는 새 카드로 바꿀 차례에 카드 기록이 없는 것을 한 회차 봤다는 표시다.
// 옛 기록에는 없다. 없으면 올린 적도 알린 적도 없는 것이다
type CardNotes = { reissued?: boolean; told?: string; answered?: number; missed?: boolean }
const notesOf = (draft: Draft): Draft & CardNotes => draft

// 원고와 어긋나거나 승인의 기한이 지나 새로 올릴 카드인지. 미리보기 해시를 비워 두어, 새 카드를 올리기 전에 옛 카드가 승인돼도 원고와 맞지 않는다
const isVoid = (card: Draft["card"]): boolean => card?.previewSha === ""

// 누른 답을 처리하지 못한 채 기한이 지나 정리가 닫은 카드(applyExpire)에서 사용자가 눌렀던 것. 그 밖의 카드는 null 이다.
// 직접 취소는 열린 카드만 닫아 press 가 없다. 이유 글이 expired 여도 여기서 갈린다
function expiredPress(card: Approval): "approve" | "revise" | null {
  if (card.state !== "cancelled" || card.reason !== "expired" || !card.press) return null
  return card.press.action === "decline" ? null : card.press.action
}

// 새 카드로 덮지 않을 답이 있는지. 기한이 지난 승인은 거절이 아니라서 새 카드로 다시 묻는다
const hasAnswer = (card: Approval): boolean => isAnswered(card) && expiredPress(card) !== "approve"

// 원고가 따를 카드. 새로 올릴 차례인 카드는 저장한 버전부터 최신까지에서 사용자가 답한 카드를 최신 카드보다 먼저 본다.
// 카드를 올린 직후 끊기면 저장한 버전보다 새 카드가 남고, 사용자는 그 카드에 답한다.
// 닫힌 카드는 7일 뒤 지워진다. 답했다고 적어 둔 카드가 지워졌으면 null 이다
function currentCard(ports: ReviewPorts, draft: Draft & { card: NonNullable<Draft["card"]> }): Approval | null {
  const { id, version } = draft.card
  if (!isVoid(draft.card)) return ports.card(id)
  const cards = cardsOf(ports, id)
  const answered = notesOf(draft).answered
  if (answered !== undefined) {
    const seen = cards.find((c) => c.version === answered) ?? null
    if (!seen || hasAnswer(seen)) return seen
  }
  return newestOf(cards.filter((c) => c.version >= version && hasAnswer(c))) ?? newestOf(cards)
}

const cardsOf = (ports: ReviewPorts, id: string): Approval[] => ports.cards?.(id) ?? [ports.card(id)].filter((c) => c !== null)

const newestOf = (cards: readonly Approval[]): Approval | null => cards.reduce<Approval | null>((best, c) => (!best || c.version > best.version ? c : best), null)

const cardTitle = (key: string, draft: Draft): string => `공개 지식 게시 ${shortId(key)} v${draft.version}`

const flat = (text: string) => text.replace(/\s+/g, " ").trim()

// 새 카드를 올리지 않는 묶음에서 사람이 할 일. 원고를 고치면 새 버전이 되어 확인 뒤 새 카드가 올라온다
function cardChoices(bundle: StoredBundle, draft: Draft): string {
  const command = `orch knowledge public --bundle ${shortId(bundle.key)}`
  const each = (values: string[]) => (values.length > 1 ? ` (${values.join(", ")} 가운데 하나)` : "")
  const paths = draft.files.map((f) => f.path)
  const ids = changedCandidates(draft)
  const edit = `${command} --edit ${paths[0]} --file <본문 파일>${each(paths)} 로 원고를 고친다`
  // 게시를 시작한 묶음에서는 후보를 뺄 수 없다(confirmDraft)
  const started = bundle.publish !== null && (bundle.publish.state !== "reserved" || bundle.publish.pr !== null)
  const exclude = started ? "" : `. 후보를 빼려면 ${command} --exclude ${ids[0]} --reason "<이유>"${each(ids)}`
  return `${edit}${exclude}. 새 원고를 확인하면 새 카드가 올라온다`
}

// ── 기본 포트 ──

function defaultPorts(repo: string, main: string): ReviewPorts {
  return {
    base: () => readPublicDocs({ remote: "origin", gitDir: join(mainCheckout(repo), ".git"), cwd: mainCheckout(repo) }),
    snapshot: (from, bundle) => readKnowledgeState(from).days[bundle]?.public ?? null,
    preview: ({ md, html, title }) => {
      const found = findPreviewGenerators()
      if (!found) return "content-preview 생성기를 찾지 못했다"
      const done = run(["node", found.github, "--type", "pr", "--repo", "jon890/fos-skills", "--title", title, "--md-file", md, "--out", html], { timeoutMs: 120_000 })
      return done.code === 0 ? null : `미리보기를 만들지 못했다: ${done.stderr.trim().split("\n").pop() ?? done.code}`
    },
    addCard: async ({ id, title, preview, then, ifLatest }) => {
      const only = ifLatest === undefined ? [] : ["--version", String(ifLatest)]
      // 회차가 승인 파일을 확인한 뒤에 깨졌으면 옮기지 않고 실패한다. 다음 회차가 이유를 알린다(waitBroken)
      const done = await boardApproval(["add", id, "--keep-broken", "--kind", "post", "--title", title, "--preview", preview, "--run", main, "--then", then, "--replace", ...only, "--repo", repo], {
        timeoutMs: 120_000,
      })
      const m = /APPROVAL-ADD \S+ post (\d+)/.exec(done.stdout)
      return m ? { version: Number(m[1]) } : { error: (done.stdout + done.stderr).trim().split("\n").pop() || `종료 코드 ${done.code}`, skipped: done.code === 3 }
    },
    card: (id) => latest(readApprovals(repo), id),
    cards: (id) => readApprovals(repo).entries.filter((e) => e.id === id),
    cancel: async (id, reason) => {
      const done = await boardApproval(["cancel", id, "--reason", reason, "--repo", repo], { timeoutMs: 120_000 })
      return done.code === 0 ? null : (done.stdout + done.stderr).trim().split("\n").pop() || `종료 코드 ${done.code}`
    },
    consume: async (id, version) => {
      const done = await boardApproval(["check", id, "--version", String(version), "--repo", repo], { timeoutMs: 120_000 })
      if (done.code === 0 && /APPROVAL-OK/.test(done.stdout)) return { ok: true }
      return {
        ok: false,
        reason:
          splitNext((done.stdout + done.stderr).trim())
            .head.replace(/^[\s\S]*APPROVAL-REJECT\s*/, "")
            .trim() || `종료 코드 ${done.code}`,
      }
    },
    answer: (number, action, reason) => {
      const done = answerRequest(repo, number, action, reason, main, new Date().toISOString(), { knowledge: { mode: "auto" } })
      return done.ok ? { ok: true } : { ok: false, line: done.line }
    },
  }
}

export function portsOf(ctx: TickContext): ReviewPorts {
  return { ...defaultPorts(ctx.repo, ctx.main), ...ctx.ports }
}

// ── 틱 ──

export type TickResult = { lines: string[] }

// 받기 단계. 열린 공개 요청을 검증해 등록하고, 거절하거나 보류한다
export function receiveAll(ctx: TickContext, ports: ReviewPorts, records: readonly RequestRecord[], lines: string[]): void {
  const settings = publicSettings(ctx.repo, (line) => lines.push(`KNOWLEDGE-PUBLIC-WARN ${line}`))
  for (const record of records) {
    if (!isPublicRequest(record) || isClosed(record.state) || record.repo !== ctx.repo) continue
    const known = readStore(ctx.repo).requests[String(record.number)]
    if (known) continue
    let snapshot: PublicDay | null | "error" = null
    const peek = readPayload(record.body)
    if (peek.ok) {
      try {
        snapshot = ports.snapshot(record.from.repo, peek.payload.bundle)
      } catch {
        snapshot = "error"
      }
    }
    const verdict = updateStore(ctx.repo, (store) => {
      const got = receive(record, { sources: settings.sources, snapshot, store })
      if (got.verdict.action !== "registered" || !got.payload) return got.verdict
      const reg = registerRequest(store, { number: record.number, payload: got.payload, excluded: got.excluded })
      if (reg.kind === "existing") return { action: "known" } as const
      return { action: "registered", bundle: reg.bundle, fresh: reg.fresh.length, referenced: reg.referenced.length, conflicts: reg.conflicts.length } as const
    })
    if (verdict.action === "rejected") {
      const done = ports.answer(record.number, "reject", verdict.reason)
      lines.push(done.ok ? `KNOWLEDGE-PUBLIC-REJECT ${record.id} ${verdict.reason}` : `KNOWLEDGE-PUBLIC-REJECT-FAIL ${record.id} ${done.line ?? ""}`.trim())
    } else if (verdict.action === "held") {
      if (record.state !== "held") ports.answer(record.number, "hold", verdict.reason)
      lines.push(`KNOWLEDGE-PUBLIC-HOLD ${record.id} ${verdict.reason}`)
    } else if (verdict.action === "registered") {
      if (record.state === "sent") ports.answer(record.number, "accept", "공개 지식 처리로 받았다")
      lines.push(`KNOWLEDGE-PUBLIC-RECEIVED ${record.id} 묶음 ${shortId(verdict.bundle)} 새 후보 ${verdict.fresh} 앞 처리 참조 ${verdict.referenced} 충돌 ${verdict.conflicts}`)
    }
  }
}

// 원고 단계. 기본 브랜치나 후보가 바뀌었으면 원고를 다시 만든다. 내용이 바뀌면 버전을 올리고 사람 확인과 카드를 다시 받는다
export function draftAll(ctx: TickContext, base: PublicRead, lines: string[]): void {
  if (!base.ok) {
    lines.push(`KNOWLEDGE-PUBLIC-WAIT 기본 브랜치를 읽지 못했다: ${base.error}`)
    return
  }
  updateStore(ctx.repo, (store) => {
    for (const bundle of Object.values(store.bundles)) {
      if (bundle.publish && ["reserved", "ready"].includes(bundle.publish.state)) {
        if (bundle.draft?.hash !== "") continue
        // 옛 버전이 다른 묶음의 머지 뒤 원고 해시를 비운 기록이다. 그대로 두면 게시와 새 원고가 서로를 기다린다
        releasePublish(bundle)
      }
      const open = openCandidates(store, bundle)
      if (!open.length) continue
      dropEdits(bundle, open, base.files)
      const others = openPrPaths(store, bundle.key)
      const built = withOverrides(buildDraft(open, base, others, bundle.overrides), bundle.overrides ?? {})
      // 열린 PR 이 게시한 후보는 PR 결과(collectPr)로 닫는다. 기준 브랜치가 바뀌어 검사에 걸려도 PR 은 열려 있고,
      // PR 상태를 읽지 못한 회차에 머지된 내용을 이미 반영으로 닫지 않는다
      const inPr = new Set(bundle.publish && ["pushed", "open"].includes(bundle.publish.state) ? (bundle.publish.candidates ?? []) : [])
      for (const c of built.closed) {
        if (inPr.has(c.id)) continue
        closeCandidate(store, bundle, c.id, c.result)
        lines.push(`KNOWLEDGE-PUBLIC-EXCLUDED ${shortId(bundle.key)} ${c.id} ${c.result.note}`)
      }
      for (const t of built.draft.topics) {
        if (t.action !== "existing") continue
        for (const id of t.candidates) if (!inPr.has(id)) closeCandidate(store, bundle, id, { status: "existing", note: t.note })
      }
      const prev = bundle.draft
      if (prev && prev.hash === built.draft.hash) {
        prev.baseCommit = built.draft.baseCommit
        prev.topics = built.draft.topics
        continue
      }
      bundle.draft = { ...built.draft, version: (prev?.version ?? 0) + 1, review: null, card: null }
      bundle.rev += 1
      if (built.draft.files.length)
        lines.push(
          `KNOWLEDGE-PUBLIC-REVIEW ${shortId(bundle.key)} v${bundle.draft.version} 원고 확인 뒤 orch knowledge public --bundle ${shortId(bundle.key)} --version ${bundle.draft.version} --confirm "<확인 근거>" 로 남긴다`,
        )
    }
  })
}

// 한 묶음의 예외가 다른 묶음의 처리와 로그를 막지 않게 한다
async function guarded(key: string, lines: string[], work: () => void | Promise<void>): Promise<void> {
  try {
    await work()
  } catch (e) {
    lines.push(`KNOWLEDGE-PUBLIC-WAIT ${shortId(key)} 처리하다 오류가 났다: ${flat((e as Error).message)}`)
  }
}

// 승인 파일이 깨졌으면 읽기 오류의 이유다. 멀쩡하거나 없으면 null 이다. 권한 오류처럼 읽지 못한 것은 그대로 던진다
function approvalsError(repo: string): string | null {
  const text = savedText(approvalsFile(repo))
  if (text === null) return null
  try {
    parseFile(text)
    return null
  } catch (e) {
    return flat((e as Error).message)
  }
}

function noteBroken(repo: string, reason: string | undefined): void {
  if (readStore(repo).brokenApprovalsTold === reason) return
  updateStore(repo, (store) => {
    if (reason === undefined) delete store.brokenApprovalsTold
    else store.brokenApprovalsTold = reason
  })
}

// 승인 파일이 깨졌으면 참이고, 이유마다 한 번 알린다. 이번 회차는 카드를 올리지도 승인을 쓰지도 않는다.
// 승인 기록은 코디네이터가 직접 고치지 않으므로 사용자에게 넘긴다.
// 읽지 못한 파일은 묶음마다의 처리가 오류로 알린다
function waitBroken(ctx: TickContext, lines: string[], flush: () => void): boolean {
  let reason: string | null
  try {
    reason = approvalsError(ctx.repo)
  } catch {
    return false
  }
  if (reason === null) {
    noteBroken(ctx.repo, undefined)
    return false
  }
  if (readStore(ctx.repo).brokenApprovalsTold === reason) return true
  lines.push(
    withNext(
      `KNOWLEDGE-PUBLIC-WAIT 승인 파일이 깨져 사용자의 답을 읽을 수 없다: ${approvalsFile(ctx.repo)} (${reason}). 읽을 수 있을 때까지 카드를 올리지 않고 승인도 쓰지 않는다`,
      "파일 경로와 이유를 사용자에게 알린다. 고칠지는 사용자가 정하고, 승인 파일을 직접 고치지 않는다. 그 전에 orch board approval add 를 부르면 파일을 옮기고 새로 시작해 든 답과 승인을 잃는다",
    ),
  )
  // 줄을 쓴 뒤에 적는다. 그 사이 끊기면 한 번 더 나온다
  flush()
  noteBroken(ctx.repo, reason)
  return true
}

// 원고의 첫 카드를 올린 직후 끊겨 원고에 적지 못한 카드가 있으면 새로 올릴 카드로 적는다. 그래야 그 카드의 답을 찾는다.
// 원고 버전은 묶음 안에서 겹치지 않아 제목으로 찾는다. 그 카드의 승인은 쓰지 않고 새 카드에서 다시 받는다
function adoptCard(ctx: TickContext, ports: ReviewPorts, key: string, draft: Draft): boolean {
  const left = cardsOf(ports, cardId(key)).filter((c) => c.title === cardTitle(key, draft))
  if (!left.length) return false
  const version = Math.min(...left.map((c) => c.version))
  return updateStore(ctx.repo, (s) => {
    const b = s.bundles[key]
    if (!b?.draft || b.draft.card || b.draft.hash !== draft.hash || b.draft.version !== draft.version) return false
    b.draft.card = { id: cardId(key), version, previewSha: "" }
    b.rev += 1
    return true
  })
}

// 새 카드를 올리지 말아야 하는지. 사용자가 앞 카드에 답했으면 그 답을 적어 두고, 카드 기록이 없으면 답을 알 수 없어 기다린다.
// 조건 없이 올리던 옛 버전이 끊기면 답한 카드 뒤에 열린 카드가 남는다. 그 카드는 거둔다. 거두지 못하면 다음 회차에 다시 거둔다
async function keepAnswer(ctx: TickContext, ports: ReviewPorts, key: string, draft: Draft, lines: string[]): Promise<boolean> {
  if (!draft.card || !isVoid(draft.card)) return false
  const card = currentCard(ports, { ...draft, card: draft.card })
  const noted = notesOf(draft).answered
  if (card && !hasAnswer(card)) {
    // 신호를 보내지 못해 답이 되돌려졌거나, 옛 버전이 기한이 지난 승인을 답으로 적었다
    if (noted !== undefined) note(ctx, key, draft, { answered: undefined })
    return false
  }
  const answered = card?.version ?? noted
  if (answered === undefined) return true
  if (answered !== noted) note(ctx, key, draft, { answered })
  const newest = ports.card(draft.card.id)
  if (!newest || newest.version <= answered || stateReason(newest) !== "아직 누르지 않음") return true
  const failed = await ports.cancel(newest.id, "앞 카드에 이미 답했다")
  if (failed) lines.push(`KNOWLEDGE-PUBLIC-WAIT ${shortId(key)} 앞 카드에 답한 뒤 올라온 카드 v${newest.version} 를 거두지 못했다: ${flat(failed)}. 그 카드의 승인은 쓰지 않는다`)
  return true
}

// 읽은 뒤 원고와 카드가 그대로일 때만 카드 기록을 고친다
function note(ctx: TickContext, key: string, draft: Draft, change: CardNotes): void {
  updateStore(ctx.repo, (s) => {
    const b = s.bundles[key]
    if (!b || !sameCard(b.draft, draft)) return
    Object.assign(notesOf(b.draft), change)
    b.rev += 1
  })
}

// 확인과 카드 단계. 사람 확인을 마친 원고만 카드로 올린다
export async function cardAll(ctx: TickContext, ports: ReviewPorts, lines: string[]): Promise<void> {
  for (const bundle of Object.values(readStore(ctx.repo).bundles)) await guarded(bundle.key, lines, () => cardOne(ctx, ports, bundle, lines))
}

async function cardOne(ctx: TickContext, ports: ReviewPorts, bundle: StoredBundle, lines: string[]): Promise<void> {
  const draft = bundle.draft
  // 해시가 비었으면 후보를 빼거나 본문을 고쳐 원고를 다시 만들 차례다
  if (!draft || !draft.files.length || (draft.card && !isVoid(draft.card)) || draft.hash === "") return
  if (!draft.card && adoptCard(ctx, ports, bundle.key, draft)) return cardOne(ctx, ports, readStore(ctx.repo).bundles[bundle.key], lines)
  // 바꿀 카드의 버전은 답을 보기 전에 읽는다. 그 뒤에 온 답은 카드를 올릴 때 잠금 안에서 걸린다
  // 기한이 지난 승인은 취소 상태라 버전을 주면 잠금 안에서 거절된다. 닫힌 카드에는 답이 더 올 수 없어 버전 없이 올린다
  const newest = draft.card ? ports.card(draft.card.id) : null
  const ifLatest = newest && expiredPress(newest) !== "approve" ? newest.version : undefined
  // 새 카드를 올리기 전에 사용자가 옛 카드에 답했다. 답은 승인 단계가 다룬다
  if (await keepAnswer(ctx, ports, bundle.key, draft, lines)) return
  // 승인을 쓰기 전이거나, 열린 PR 의 내용이 바뀌어 새 승인이 필요할 때만 카드를 올린다
  const pub = bundle.publish
  if (pub && !(pub.hash !== draft.hash && ["pushed", "open"].includes(pub.state))) return
  const verdicts = draft.files.map((f) => {
    const file = checkDocFile(f.text, f.path)
    if (file.verdict === "blocked") return file
    return checkPublic({ ...strictDoc(f.text)!, path: f.path }, draft.review)
  })
  const blocked = verdicts.find((v) => v.verdict === "blocked")
  if (blocked && blocked.verdict === "blocked") {
    lines.push(`KNOWLEDGE-PUBLIC-HOLD ${shortId(bundle.key)} 공개 검사: ${blocked.reasons.join(", ")}`)
    return
  }
  if (verdicts.some((v) => v.verdict === "unknown")) return
  const dir = join(pathOf("previews", ctx.repo), cardId(bundle.key))
  mkdirSync(dir, { recursive: true })
  const md = join(dir, `draft-v${draft.version}.md`)
  const html = join(dir, `draft-v${draft.version}.html`)
  writeFileSync(md, previewMarkdown(draft))
  const failed = ports.preview({ md, html, title: draft.title })
  if (failed) {
    lines.push(`KNOWLEDGE-PUBLIC-WAIT ${shortId(bundle.key)} ${failed}`)
    return
  }
  const sha = previewSha(html)
  if (!sha) {
    lines.push(`KNOWLEDGE-PUBLIC-WAIT ${shortId(bundle.key)} 미리보기 파일이 없다`)
    return
  }
  const added = await ports.addCard({ id: cardId(bundle.key), title: cardTitle(bundle.key, draft), preview: html, then: "승인한 공개 문서를 PR 하나로 올린다", ifLatest })
  if ("error" in added) {
    // 미리보기를 만들거나 카드를 올리는 동안 답했다. 답은 승인 단계가 다룬다
    if (added.skipped) return
    lines.push(`KNOWLEDGE-PUBLIC-WAIT ${shortId(bundle.key)} 카드를 올리지 못했다: ${added.error}`)
    return
  }
  const saved = updateStore(ctx.repo, (s) => {
    const b = s.bundles[bundle.key]
    if (!b?.draft || b.draft.hash !== draft.hash || (b.draft.card && !isVoid(b.draft.card))) return false
    b.draft.card = { id: cardId(bundle.key), version: added.version, previewSha: sha }
    b.rev += 1
    return true
  })
  if (saved) lines.push(`KNOWLEDGE-PUBLIC-CARD ${cardId(bundle.key)} v${added.version} 원고 v${draft.version}`)
}

// line 은 로그에 한 번만 남길 줄이다. 줄을 쓴 뒤에 logged 를 불러야 다음 회차에 되풀이하지 않는다
export type ApprovalStep = { action: "wait"; why: string; line?: string; logged?: () => void } | { action: "go"; version: number; hash: string } | { action: "revise"; note: string }

// 카드가 원고와 어긋났거나 승인의 기한이 지났다. 원고 버전마다 한 번만 새 카드를 올리게 하고, 새 카드도 어긋나면 할 일을 한 번 알린다
function mismatched(ctx: TickContext, key: string, draft: Draft, card: Approval, what: string): ApprovalStep {
  if (isVoid(draft.card)) return { action: "wait", why: "새 카드를 올리기를 기다린다" }
  if (notesOf(draft).reissued) return tellOnce(ctx, key, draft, card, `${what}. 이 원고의 카드는 이미 한 번 새로 올렸다`)
  const voided = updateStore(ctx.repo, (s) => {
    const b = s.bundles[key]
    if (!b || !sameCard(b.draft, draft)) return false
    // 사용자가 지금 보는 카드의 버전을 적어, 새 카드가 올라온 뒤에도 그 카드의 답을 찾는다
    b.draft.card = { ...b.draft.card, version: card.version, previewSha: "" }
    notesOf(b.draft).reissued = true
    // 바뀔 카드에 한 알림이다. 남기면 카드 기록이 지워졌을 때 이미 알린 것으로 보고 말없이 멈춘다
    delete notesOf(b.draft).told
    // 옛 카드로 적어 둔 예정 게시를 되돌린다. 남기면 새 카드를 올리지 못한다
    if (b.publish?.state === "reserved") releasePublish(b)
    b.rev += 1
    return true
  })
  if (!voided) return { action: "wait", why: "원고가 바뀌었다" }
  const why = `${what}. 새 카드를 올린다`
  return { action: "wait", why, line: `KNOWLEDGE-PUBLIC-WAIT ${shortId(key)} ${why}` }
}

// 새 카드를 이미 한 번 올린 원고의 카드를 누가 같은 내용으로 다시 올렸으면 그 카드를 원고의 카드로 적는다. 적지 않으면 사용자가 그 카드를 승인해도 게시가 멈춘다.
// 제목(원고 버전)과 미리보기 해시가 적어 둔 것과 같고 미리보기 파일도 그대로일 때만이다. 승인을 쓸 때의 확인은 새로 적은 버전으로 모두 다시 한다.
// 새 카드를 아직 올릴 수 있는 원고는 바꾸지 않는다. 버전이 다르면 새 카드로 다시 묻는다
function followAgain(ctx: TickContext, key: string, draft: Draft, card: Approval): boolean {
  const saved = draft.card
  if (!saved || isVoid(saved) || !notesOf(draft).reissued) return false
  // 아직 누르지 않았거나(open) 승인만 한 카드다. 승인은 이유가 null 이다
  if (card.version <= saved.version || ![null, "아직 누르지 않음"].includes(stateReason(card))) return false
  if (card.kind !== "post" || card.title !== cardTitle(key, draft)) return false
  if (card.preview?.sha256 !== saved.previewSha || previewSha(card.preview.path) !== saved.previewSha) return false
  return updateStore(ctx.repo, (s) => {
    const b = s.bundles[key]
    if (!b || !sameCard(b.draft, draft)) return false
    b.draft.card = { ...b.draft.card, version: card.version }
    delete notesOf(b.draft).told
    b.rev += 1
    return true
  })
}

// 카드를 올렸는데 승인 파일에 그 기록이 없다. 답을 알 수 없어 새 카드를 올리지 않으므로, 할 일을 알리지 않으면 이 묶음은 까닭 없이 멈춘 것으로 보인다.
// 닫힌 카드는 7일 뒤 지워진다. 그 전에 할 일을 알렸으면 되풀이하지 않는다. 새로 올릴 차례(isVoid)인 카드는 다음 회차에도 기록이 없으면 알린다
function missing(ctx: TickContext, key: string, draft: Draft, card: NonNullable<Draft["card"]>): ApprovalStep {
  const why = "카드 기록이 없다"
  const { told, answered, missed } = notesOf(draft)
  if (told !== undefined) return { action: "wait", why }
  if (isVoid(card) && !missed) {
    note(ctx, key, draft, { missed: true })
    return { action: "wait", why }
  }
  // 새 카드를 올리기 전에 온 답은 적어 두므로, 답했다는 것은 안다
  const lost = answered === undefined ? "사용자의 답을 알 수 없다" : `사용자가 카드 v${answered} 에 답했지만 그 내용을 알 수 없다`
  return tellMark(ctx, key, draft, card, `${why}. ${lost}`, `${card.version} missing`)
}

// 새 카드를 올리지 않는 이유와 할 일. 같은 카드의 같은 이유는 한 번만 알린다
function tellOnce(ctx: TickContext, key: string, draft: Draft, card: Approval, why: string): ApprovalStep {
  return tellMark(ctx, key, draft, card, why, `${card.version} ${expiredPress(card) ? "expired" : isAnswered(card) ? card.state : "mismatch"}`)
}

function tellMark(ctx: TickContext, key: string, draft: Draft, card: { id: string; version: number }, why: string, mark: string): ApprovalStep {
  const b = readStore(ctx.repo).bundles[key]
  if (!b || !sameCard(b.draft, draft) || notesOf(b.draft).told === mark) return { action: "wait", why }
  const line = withNext(`KNOWLEDGE-PUBLIC-CLOSED ${card.id} v${card.version} ${why}. 새 카드를 올리지 않는다`, cardChoices(b, b.draft))
  return { action: "wait", why, line, logged: () => note(ctx, key, draft, { told: mark }) }
}

// 저장된 원고와 카드가 읽었을 때 그대로인지
function sameCard(now: Draft | null, read: Draft): now is Draft & { card: NonNullable<Draft["card"]> } {
  return !!now?.card && now.hash === read.hash && now.version === read.version && now.card.version === read.card?.version && now.card.previewSha === read.card.previewSha
}

// 승인 단계. 승인 소비 전에 예정 게시 버전과 해시를 적는다. 재시작하면 이미 쓴 카드의 버전과 미리보기 해시를 다시 대조해 같은 작업만 잇는다
export async function approveOne(ctx: TickContext, ports: ReviewPorts, key: string): Promise<ApprovalStep> {
  const bundle = readStore(ctx.repo).bundles[key]
  const draft = bundle?.draft
  if (!bundle || !draft?.card) return { action: "wait", why: "카드가 없다" }
  // 후보를 빼거나 본문을 고친 뒤 원고를 아직 다시 만들지 않았다. 지금 카드는 고치기 전 원고의 승인이다
  if (draft.hash === "") return { action: "wait", why: "원고를 다시 만드는 중이다. 새 승인을 기다린다" }
  const renew = bundle.publish && ["pushed", "open"].includes(bundle.publish.state) && bundle.publish.hash !== draft.hash
  if (bundle.publish && bundle.publish.state !== "reserved" && !renew) return { action: "wait", why: "이미 승인을 썼다" }
  const card = currentCard(ports, { ...draft, card: draft.card })
  if (!card) return missing(ctx, key, draft, draft.card)
  const pressed = stateReason(card)
  const late = expiredPress(card)
  // 거절, 취소, 고쳐 달라는 답을 어긋남보다 먼저 본다. 닫힌 카드의 미리보기는 정리가 옮겨 어긋난 것처럼 보인다
  if (pressed === "고쳐 달라" || late === "revise") return { action: "revise", note: card.note ?? "" }
  if (late === "approve") return mismatched(ctx, key, draft, card, "승인한 지 오래되어 기한이 지났다")
  if (isAnswered(card)) {
    const reason = flat([card.note, card.reason].filter(Boolean).join(", "))
    return tellOnce(ctx, key, draft, card, `${pressed === "보내지 않음" ? "거절됨" : "취소됨"}: ${reason || "이유 없음"}`)
  }
  if (followAgain(ctx, key, draft, card)) return approveOne(ctx, ports, key)
  if (card.version !== draft.card.version) return mismatched(ctx, key, draft, card, "카드 버전이 원고와 다르다")
  if (card.preview?.sha256 !== draft.card.previewSha || previewSha(card.preview.path) !== draft.card.previewSha) return mismatched(ctx, key, draft, card, "미리보기가 바뀌었다")
  if (card.state === "used" && bundle.publish?.state === "reserved" && bundle.publish.version === draft.version && bundle.publish.hash === draft.hash) {
    return markApproved(ctx, key, draft)
  }
  if (pressed !== null) return { action: "wait", why: `카드가 ${card.state} 상태다` }
  const reserved = updateStore(ctx.repo, (s) => {
    const b = s.bundles[key]
    // 읽은 뒤에 카드가 바뀌었으면 옛 카드의 승인을 쓰지 않는다
    if (!b || !sameCard(b.draft, draft)) return "changed" as const
    if (b.publish?.state !== "reserved" && publishing(s, key, draft.files)) return "busy" as const
    b.publish ??= {
      version: draft.version,
      hash: draft.hash,
      branch: `${PUBLIC_BRANCH_PREFIX}${shortId(key)}${(b.round ?? 1) > 1 ? `-${b.round}` : ""}`,
      baseCommit: draft.baseCommit,
      commit: null,
      pr: null,
      url: null,
      state: "reserved",
      mergeCommit: null,
      candidates: changedCandidates(draft),
    }
    // 열린 PR 의 새 버전이면 같은 브랜치와 PR 을 두고 커밋만 새로 만든다
    if (b.publish.state === "reserved" || (["pushed", "open"].includes(b.publish.state) && b.publish.hash !== draft.hash)) {
      const fresh = b.publish.state === "reserved" && b.publish.pr === null
      Object.assign(b.publish, { version: draft.version, hash: draft.hash, baseCommit: draft.baseCommit, commit: null, state: "reserved", wantBase: false })
      if (fresh) b.publish.candidates = changedCandidates(draft)
      else b.publish.next = changedCandidates(draft)
    }
    b.rev += 1
    return "reserved" as const
  })
  if (reserved === "busy") return { action: "wait", why: "다른 묶음이 같은 문서를 게시하는 중이다" }
  if (reserved === "changed") return { action: "wait", why: "원고가 바뀌었다" }
  const used = await ports.consume(draft.card.id, draft.card.version)
  if (!used.ok) return { action: "wait", why: `승인을 쓰지 못했다: ${used.reason}` }
  return markApproved(ctx, key, draft)
}

function markApproved(ctx: TickContext, key: string, draft: Draft): ApprovalStep {
  const ok = updateStore(ctx.repo, (s) => {
    const b = s.bundles[key]
    if (!b?.publish || b.publish.version !== draft.version || b.publish.hash !== draft.hash) return false
    if (b.publish.state === "reserved") b.publish.state = "ready"
    b.rev += 1
    return true
  })
  return ok ? { action: "go", version: draft.version, hash: draft.hash } : { action: "wait", why: "예정 게시 기록이 원고와 다르다" }
}

// 원고 확인과 제외(orch knowledge public). 확인 담당자가 남긴 확인이 있어야 카드를 만든다
export type ConfirmInput = { by: string; note: string; version?: number } | { exclude: string; reason: string } | { edit: string; text: string }

export function confirmDraft(repo: string, short: string, input: ConfirmInput, now: string): { ok: true; line: string } | { ok: false; reason: string } {
  return updateStore(repo, (store) => {
    const bundle = Object.values(store.bundles).find((b) => shortId(b.key) === short)
    if (!bundle) return { ok: false, reason: `묶음 ${short} 이 없다` }
    if ("edit" in input) {
      if (!bundle.draft?.files.some((f) => f.path === input.edit)) return { ok: false, reason: `원고에 ${input.edit} 가 없다` }
      // 승인을 쓰고 push 를 기다리는 동안(ready)에는 원고를 바꾸지 않는다. 바꾸면 게시와 새 원고가 서로를 기다려 멈춘다
      if (bundle.publish?.state === "ready") return { ok: false, reason: "승인한 버전을 게시하는 중이다. PR 이 열린 뒤 고친다" }
      if (strictDoc(input.text) === null) return { ok: false, reason: "고친 본문이 공개 문서 꼴이 아니다. 머리의 주제와 마지막 확인, 작업 맥락과 근거 절의 목록만 둔다" }
      bundle.overrides = { ...bundle.overrides, [input.edit]: input.text }
      bundle.draft.hash = ""
      if (bundle.publish?.state === "reserved") releasePublish(bundle)
      bundle.rev += 1
      return { ok: true, line: `KNOWLEDGE-PUBLIC-EDITED ${short} ${input.edit}` }
    }
    if ("exclude" in input) {
      if (!bundle.candidates.some((c) => c.id === input.exclude)) return { ok: false, reason: `묶음에 후보 ${input.exclude} 가 없다` }
      if (bundle.publish && (bundle.publish.state !== "reserved" || bundle.publish.pr !== null)) return { ok: false, reason: "이미 게시를 시작한 묶음이다. 열린 PR 에서 고친다" }
      closeCandidate(store, bundle, input.exclude, { status: "excluded", note: input.reason })
      // 고친 본문에는 뺀 후보의 내용이 들어 있을 수 있다. 그 문서는 남은 후보로 다시 만든다
      for (const t of bundle.draft?.topics ?? []) if (t.candidates.includes(input.exclude)) delete bundle.overrides?.[t.path]
      // 남은 후보로 원고를 다시 만들게 한다. 승인 소비 전의 예정 게시도 지운다
      if (bundle.draft) bundle.draft.hash = ""
      if (bundle.publish?.state === "reserved") bundle.publish = null
      return { ok: true, line: `KNOWLEDGE-PUBLIC-EXCLUDED ${short} ${input.exclude} ${input.reason}` }
    }
    if (!bundle.draft) return { ok: false, reason: "아직 원고가 없다" }
    // 확인 담당자가 본 버전과 지금 원고가 다르면 남기지 않는다
    if (input.version !== undefined && input.version !== bundle.draft.version) return { ok: false, reason: `지금 원고는 v${bundle.draft.version} 이다. 그 버전을 다시 읽고 확인한다` }
    bundle.draft.review = { by: input.by, note: input.note, at: now }
    bundle.rev += 1
    return { ok: true, line: `KNOWLEDGE-PUBLIC-CONFIRMED ${short} v${bundle.draft.version}` }
  })
}

export { bundleKey, candidateKey, listRequests }

// ── 틱 ──

function activeBundles(store: PublicStore): StoredBundle[] {
  return Object.values(store.bundles).filter((b) => openCandidates(store, b).length > 0 || (b.publish !== null && !["merged", "closed"].includes(b.publish.state)))
}

// 받는 메인의 루프가 틱마다 부른다. 공개 요청이 없고 처리 기록도 비었으면 아무것도 부르지 않는다
export async function publicTick(ctx: TickContext): Promise<TickResult> {
  const lines: string[] = []
  let written = 0
  const flush = () => {
    for (const line of lines.slice(written)) {
      written += 1
      ctx.log?.(line)
    }
  }
  try {
    await tickSteps(ctx, lines, flush)
  } finally {
    // 뒤 단계가 예외로 끝나도 앞에서 만든 줄은 남긴다
    flush()
  }
  return { lines }
}

async function tickSteps(ctx: TickContext, lines: string[], flush: () => void): Promise<void> {
  const records = listRequests(ctx.repo).filter((r) => isPublicRequest(r) && r.repo === ctx.repo)
  let store = readStore(ctx.repo)
  if (!records.length && !Object.keys(store.requests).length) return
  const ports = portsOf(ctx)
  receiveAll(ctx, ports, records, lines)
  store = readStore(ctx.repo)
  // 옮기지 못한 본문을 알리기 전에 끊기고 후보가 모두 닫혔어도 알린다
  if (activeBundles(store).length || Object.values(store.bundles).some((b) => b.lostEdits?.length)) {
    const place = publishPlace(ctx.repo)
    // 열린 PR 의 결과를 원고 대조보다 먼저 읽는다. 머지된 내용이 기본 브랜치에 들어간 뒤 원고 단계가 그 후보를 이미 반영으로 닫지 않게 한다
    if (!("error" in place)) {
      for (const bundle of activeBundles(store)) if (bundle.publish?.pr != null) await guarded(bundle.key, lines, () => void lines.push(...collectPr(place, bundle.key).lines))
    }
    draftAll(ctx, ports.base(), lines)
    await tellDrafts(ctx, lines, flush)
    const broken = waitBroken(ctx, lines, flush)
    if (!broken) await cardAll(ctx, ports, lines)
    for (const bundle of activeBundles(readStore(ctx.repo))) {
      await guarded(bundle.key, lines, async () => {
        if (!broken && bundle.draft?.card) {
          const step = await approveOne(ctx, ports, bundle.key)
          if (step.action === "revise") lines.push(`KNOWLEDGE-PUBLIC-REVISE ${bundle.draft.card.id} ${flat(step.note)}`.trim())
          if (step.action === "wait" && step.line) {
            lines.push(step.line)
            flush()
            step.logged?.()
          }
        }
        if ("error" in place) {
          lines.push(`KNOWLEDGE-PUBLIC-WAIT ${place.error}`)
          return
        }
        lines.push(...publishOne(place, bundle.key).lines)
        lines.push(...collectPr(place, bundle.key).lines)
      })
    }
  }
  lines.push(...replyAll(ctx.repo, ctx.main, ctx.now).lines)
}
