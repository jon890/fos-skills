// 보드 항목의 기능을 등록한 상대 맥으로 넘기고(송신), 받은편지함의 인계 요청과 회신을 처리한다(--sync).
// 설계: docs/features/multi-mac/design.md 「인터페이스와 데이터」, 「실패와 일관성」. 안내: references/multi-mac.md 「맡음과 인계」.
// 기록과 메시지 꼴은 lib/handoff-records.ts, 맡음 판정은 lib/claims.ts 가 소유한다.
//
// 사용법:
//     board-handoff.ts <항목> --on <환경> --summary <글> [--repo DIR] [--board PATH]
//     board-handoff.ts --sync --run <Run> [--repo DIR] [--board PATH]
//
// 송신: 항목에 이슈와 브랜치가 있고, 이 맥이 맡았고, 일하는 worker 가 없고, 브랜치의 워크트리가 깨끗하며 로컬 끝과 GitHub 브랜치 끝이 같을 때 보낸다.
//   인계 기록을 남기고 넘김 댓글을 단 뒤 보드 handoff 칸에 인계 번호를 적고 `orchestration send --on` 으로 요청을 보낸다.
//   같은 이슈로 끝나지 않은 인계가 있으면 그 번호와 본문으로 다시 보낸다(재시도). 자동 해제와 취소는 하지 않는다.
// --sync: 코디네이터 Run 의 받은편지함을 읽기만 한다(읽음 처리는 코디네이터의 일반 흐름). 인계 제목의 메시지만 본다.
//   보낸 쪽은 다른 맥 꼴(`<handle> on <장치 이름>`)이고 handle 이 등록한 상대 코디네이터여야 한다(lib/handoff-records.ts remoteSender).
//   요청: 저장소, 받는 맥, 보낸 코디네이터, 브랜치 끝을 확인하고 같은 이슈의 항목을 이어 쓰거나 새로 올린 뒤 맡음 댓글을 달고 회신한다.
//     맡지 못하면 항목을 작업 대기로 두고 이유를 알린다. 같은 인계가 다시 오면 항목을 더하지 않고 기존 상태의 회신을 보낸다.
//   회신: 보낸 코디네이터가 지금 등록한 상대이고 수신 맥이 맡은 쪽으로 보이면 인계 번호가 그대로인 원본 항목만 내린다.
//   끝나지 않은 수신 기록(회신 전)은 메시지 없이도 이어 간다.
//
// 짧은 출력: HANDOFF-SENT <항목> <번호> <환경>, HANDOFF-RECEIVED <항목> <번호>, HANDOFF-DONE <항목> <번호> <설명>,
//   HANDOFF-WAIT <항목|번호> <이유>, HANDOFF-REFUSED <이유>, HANDOFF-SKIP <메시지 id> <이유>, 끝 줄 HANDOFF-SYNC <처리한 수>.
// 종료 코드: 0 성공(--sync 는 기다리는 일이 있어도 0), 1 송신을 거절했거나 보내지 못했다, 2 사용법 오류

import { resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { boardPath } from '../lib/board-file.ts'
import { BOARD_BIN, readBoard } from '../lib/board.ts'
import { assignee, claimContext, claimIssue, claimText, ClaimError, handOverIssue, issueTitle, parseIssueUrl, readClaims, sameSide, selfMac, type ClaimContext } from '../lib/claims.ts'
import { senderOf } from '../core/message-fields.ts'
import { locked } from '../lib/flock.ts'
import { git } from '../lib/git.ts'
import {
  activeSend, finished, formatMessage, lockFile, newHandoffId, parseMessage, readRecord, readRecords, readSeen, remoteSender, summaryProblem, writeRecord, writeSeen,
  type HandoffMessage, type HandoffRecord, type Peer,
} from '../lib/handoff-records.ts'
import { boardRepo, guardWrite, MAIN_GUARD_OPTIONS } from '../lib/main-guard.ts'
import { loadRepoConfig, repoConfigPath, repoIdentity } from '../lib/multi-mac-policy.ts'
import { orcaJson } from '../lib/orca.ts'
import { run, scriptCommand } from '../lib/proc.ts'

const USAGE = '사용법: board-handoff.ts <항목> --on <환경> --summary <글> | --sync --run <Run>  [--repo DIR] [--board PATH]'

class Refused extends Error {}
const say = (line: string) => process.stdout.write(line + '\n')

type Env = { repo: string; board: string; peer: Peer; selfId: string }

function registeredPeer(repo: string): Peer {
  const config = loadRepoConfig(repoConfigPath(repo))
  if (!config.ok) throw new Refused(`${config.error}. 상대 등록은 skills/orch/references/multi-mac.md 「설정」 을 따른다`)
  return config.value.peer
}

function boardCall(env: Env, args: string[]): { ok: boolean; error: string } {
  const done = run(scriptCommand(process.env.BOARD_BIN || BOARD_BIN, [...args, '--file', env.board]))
  return { ok: done.code === 0, error: (done.stderr || done.stdout).trim() }
}

function boardSet(env: Env, args: string[]): void {
  const done = boardCall(env, ['set', ...args])
  if (!done.ok) throw new ClaimError(`보드를 고치지 못했다: ${done.error}`)
}

function findItem(env: Env, id: string): Record<string, unknown> | undefined {
  return readBoard(env.board).find((row) => row.id === id) as Record<string, unknown> | undefined
}

function sendMessage(env: Env, m: HandoffMessage): { ok: true } | { ok: false; error: string } {
  const { subject, body } = formatMessage(m)
  const done = orcaJson(['orchestration', 'send', '--on', env.peer.environment, '--to', env.peer.coordinator, '--subject', subject, '--body', body])
  // 실패 글에는 보낸 명령 전체가 들어 있다. 본문을 빼고 한 줄로 줄인다
  return done.ok ? { ok: true } : { ok: false, error: done.error.split(body).join('<본문>').replace(/\s*\n\s*/g, ' ') }
}

function remoteHead(repo: string, branch: string): string | null {
  const done = git(repo, ['ls-remote', 'origin', `refs/heads/${branch}`])
  if (done.code !== 0) throw new ClaimError(`GitHub 브랜치를 읽지 못했다: ${done.stderr.trim()}`)
  return done.stdout.split(/\s/)[0] || null
}

// 인계할 커밋. 브랜치의 워크트리가 있으면 깨끗하고 로컬 끝이 GitHub 끝과 같아야 한다
function handoffCommit(repo: string, branch: string): string {
  const remote = remoteHead(repo, branch)
  if (!remote) throw new Refused(`GitHub 에 ${branch} 브랜치가 없다. push 한 뒤 다시 보낸다`)
  const listed = git(repo, ['worktree', 'list', '--porcelain'])
  if (listed.code !== 0) throw new Refused(`워크트리 목록을 읽지 못해 보내지 않는다: ${listed.stderr.trim()}`)
  const block = listed.stdout.split('\n\n').find((b) => b.split('\n').includes(`branch refs/heads/${branch}`))
  const path = block ? /^worktree (.+)$/m.exec(block)?.[1] : null
  if (path) {
    const status = git(path, ['status', '--porcelain'])
    if (status.code !== 0 || status.stdout.trim()) throw new Refused(`${branch} 의 워크트리에 커밋하지 않은 변경이 있거나 상태를 읽지 못했다. 커밋하고 push 한 뒤 다시 보낸다`)
  }
  // 워크트리가 없어도 로컬 브랜치가 남아 있으면 그 끝을 본다. push 하지 않은 커밋을 빼고 넘기지 않는다
  const local = git(path ?? repo, ['rev-parse', '--verify', '--quiet', path ? 'HEAD' : `refs/heads/${branch}`])
  const head = local.code === 0 ? local.stdout.trim() : null
  if (head && head !== remote) throw new Refused(`${branch} 의 로컬 끝(${head.slice(0, 7)})이 GitHub 브랜치 끝(${remote.slice(0, 7)})과 다르다. push 하거나 원격 커밋을 받아 맞춘 뒤 다시 보낸다`)
  return remote
}

function checkRepo(repo: string, issueUrl: string): void {
  const issue = parseIssueUrl(issueUrl)
  const here = repoIdentity(repo)
  if (!issue || !here || issue.repo.toLowerCase() !== here) throw new Refused(`이슈 저장소(${issue?.repo ?? issueUrl})가 이 저장소의 origin(${here ?? '읽지 못함'})과 다르다`)
}

// ---- 송신 ----

function sendHandoff(env: Env, itemId: string, on: string, summary: string | undefined): number {
  if (on !== env.peer.environment && on !== env.peer.id) throw new Refused(`\`${on}\` 은 이 저장소에 등록한 상대(${env.peer.environment})가 아니다`)
  const item = findItem(env, itemId)
  if (!item) throw new Refused(`보드에 항목이 없다: ${itemId}`)
  if (typeof item.issue !== 'string' || !item.issue) throw new Refused(`${itemId} 에 이슈 링크가 없다. 이슈를 연결한 항목만 맥 사이로 넘긴다`)
  checkRepo(env.repo, item.issue)
  const ctx = claimContext(env.repo, item.issue)
  let record = activeSend(env.repo, item.issue)
  if (record) {
    if (record.peer.id !== env.peer.id) throw new Refused(`같은 이슈의 인계 ${record.id} 가 다른 상대(${record.peer.environment})로 진행 중이다`)
    if (summary !== undefined && summary.trim() !== record.summary) say(`HANDOFF-WAIT ${record.id} 앞 인계의 본문으로 다시 보낸다`)
  } else {
    if (summary === undefined) throw new Refused('--summary 로 지금까지 한 일과 다음 일을 한 문단으로 적는다')
    const problem = summaryProblem(summary)
    if (problem) throw new Refused(problem)
    const rows = Array.isArray(item.workers) ? item.workers as Array<Record<string, unknown>> : []
    const working = rows.filter((row) => row.status === 'working').map((row) => row.worktree)
    if (working.length > 0) throw new Refused(`${itemId} 에 일하는 worker(${working.join(', ')})가 있다. 작업을 정리한 뒤 넘긴다`)
    if (typeof item.branch !== 'string' || !item.branch) throw new Refused(`${itemId} 에 브랜치가 없다. push 한 브랜치만 넘긴다`)
    const commit = handoffCommit(env.repo, item.branch)
    const { state } = readClaims(ctx)
    if (state.pending || !sameSide(state.holder, { login: ctx.login, mac: ctx.self.id })) throw new Refused(`이 맥이 맡은 이슈가 아니다(${claimText(state)})`)
    record = { version: 1, id: newHandoffId(), role: 'send', state: 'recorded', issue: item.issue, item: itemId, peer: env.peer, branch: item.branch, commit, summary: summary.trim(), messages: [], updatedAt: '' }
    writeRecord(env.repo, record)
  }
  // 재시도에서 받는 맥이 이미 맡았으면 넘김 댓글 없이 요청만 다시 보낸다
  const now = readClaims(ctx).state
  const taken = !now.pending && now.holder?.mac === env.peer.id
  const over = taken ? { ok: true as const, state: now } : handOverIssue(ctx, { id: env.peer.id, name: env.peer.environment }, record.id)
  if (!over.ok) throw new Refused(`넘김 댓글을 달지 못했다: ${over.reason}. 인계 기록 ${record.id} 는 남았다`)
  boardSet(env, [itemId, '--handoff', record.id, '--claim', claimText(over.state)])
  const sent = sendMessage(env, { kind: 'request', id: record.id, issue: record.issue, branch: record.branch, commit: record.commit, from: env.selfId, to: env.peer.id, summary: record.summary })
  if (!sent.ok) {
    say(`HANDOFF-REFUSED 인계 ${record.id} 를 보내지 못했다: ${sent.error}. 원본과 기록은 남았다. 같은 명령으로 다시 보낸다`)
    return 1
  }
  record.state = 'sent'
  writeRecord(env.repo, record)
  say(`HANDOFF-SENT ${itemId} ${record.id} ${env.peer.environment}`)
  return 0
}

// ---- 수신 ----

type Outcome = 'done' | 'retry'

function freeItemId(env: Env, base: string): string {
  const ids = new Set(readBoard(env.board).map((row) => String(row.id)))
  if (!ids.has(base)) return base
  let n = 2
  while (ids.has(`${base}-${n}`)) n++
  return `${base}-${n}`
}

function receiveRequest(env: Env, m: HandoffMessage, messageId: string): Outcome {
  let record = readRecord(env.repo, m.id)
  if (record && record.role !== 'receive') return skip(messageId, `인계 ${m.id} 는 이 맥이 보낸 인계다`)
  if (m.to !== env.selfId) return skip(messageId, `받는 맥(${m.to})이 이 맥(${env.selfId})이 아니다`)
  const issue = parseIssueUrl(m.issue)
  if (!issue) return skip(messageId, `이슈 주소가 틀렸다: ${m.issue}`)
  const here = repoIdentity(env.repo)
  if (!here) {
    say(`HANDOFF-WAIT ${m.id} 이 저장소의 origin 을 읽지 못했다. 다음 --sync 에서 다시 본다`)
    return 'retry'
  }
  if (issue.repo.toLowerCase() !== here) return skip(messageId, `이슈 저장소(${issue.repo})가 이 저장소의 origin(${here})과 다르다`)
  if (record) {
    if (!record.messages.includes(messageId)) record.messages.push(messageId)
    writeRecord(env.repo, record)
    // 같은 인계가 다시 왔다. 회신까지 끝났으면 회신만 다시 보낸다
    if (finished(record)) return reply(env, record)
    return continueReceive(env, record)
  }
  const remote = remoteHead(env.repo, m.branch)
  if (remote !== m.commit) {
    say(`HANDOFF-WAIT ${m.id} GitHub ${m.branch} 의 끝(${remote?.slice(0, 7) ?? '없음'})이 인계한 커밋(${m.commit.slice(0, 7)})과 다르다. 보낸 맥에 확인한다`)
    return 'retry'
  }
  const items = readBoard(env.board) as Array<Record<string, unknown>>
  const existing = items.find((row) => row.issue === m.issue)
  if (existing) {
    if (existing.handoff && existing.handoff !== m.id) {
      say(`HANDOFF-WAIT ${existing.id} 같은 이슈의 다른 인계(${existing.handoff})가 진행 중이라 받지 않았다. 코디네이터가 확인한다`)
      return 'retry'
    }
    const rows = Array.isArray(existing.workers) ? existing.workers as Array<Record<string, unknown>> : []
    if (rows.some((row) => row.status === 'working')) {
      say(`HANDOFF-WAIT ${existing.id} 같은 이슈를 이 맥에서 이미 작업 중이라 받지 않았다. 코디네이터가 확인한다`)
      return 'retry'
    }
  }
  const itemId = existing ? String(existing.id) : freeItemId(env, `issue-${issue.number}`)
  record = { version: 1, id: m.id, role: 'receive', state: 'registered', issue: m.issue, item: itemId, peer: env.peer, branch: m.branch, commit: m.commit, summary: m.summary, messages: [messageId], updatedAt: '' }
  // 보드 항목을 먼저 올린 뒤 기록을 남긴다. 항목 없이 기록만 남아 맡음까지 가는 일을 막는다
  ensureItem(env, record)
  writeRecord(env.repo, record)
  return continueReceive(env, record)
}

// 수신 항목을 올리거나 이어 쓴다. 이슈 제목을 읽지 못하면 이슈 번호로 제목을 대신한다
function ensureItem(env: Env, record: HandoffRecord): void {
  const existing = findItem(env, record.item)
  if (existing) {
    boardSet(env, [record.item, '--issue', record.issue, '--branch', record.branch, '--handoff', record.id])
    return
  }
  const issue = parseIssueUrl(record.issue)!
  let title = `이슈 #${issue.number}`
  try {
    title = issueTitle(env.repo, issue) || title
  } catch {
    // 제목은 나중에 고칠 수 있다. 인계를 멈추지 않는다
  }
  boardSet(env, [record.item, 'wait', '--title', title, '--issue', record.issue, '--branch', record.branch, '--handoff', record.id, '--detail', `인계 받음(${record.peer.environment}): ${record.summary}`])
}

function continueReceive(env: Env, record: HandoffRecord): Outcome {
  if (!findItem(env, record.item)) ensureItem(env, record)
  if (record.state === 'registered') {
    let claimed: ReturnType<typeof claimIssue>
    try {
      claimed = claimIssue(claimContext(env.repo, record.issue), record.id)
    } catch (e) {
      say(`HANDOFF-WAIT ${record.item} 맡음을 확인하지 못해 작업 대기로 둔다: ${(e as Error).message}`)
      return 'retry'
    }
    boardSet(env, [record.item, '--claim', claimText(claimed.state)])
    if (!claimed.ok) {
      say(`HANDOFF-WAIT ${record.item} 맡음 댓글을 달지 못해 작업 대기로 둔다: ${claimed.reason}`)
      return 'retry'
    }
    record.state = 'claimed'
    writeRecord(env.repo, record)
  }
  return reply(env, record)
}

function reply(env: Env, record: HandoffRecord): Outcome {
  const sent = sendMessage(env, { kind: 'reply', id: record.id, issue: record.issue, branch: record.branch, commit: record.commit, from: env.selfId, to: record.peer.id, summary: '' })
  if (!sent.ok) {
    say(`HANDOFF-WAIT ${record.item} 회신을 보내지 못했다: ${sent.error}. --sync 로 다시 보낸다`)
    return 'retry'
  }
  if (record.state !== 'replied') {
    record.state = 'replied'
    writeRecord(env.repo, record)
    boardSet(env, [record.item, '--handoff', ''])
  }
  say(`HANDOFF-RECEIVED ${record.item} ${record.id}`)
  return 'done'
}

// ---- 회신 받기(송신 정리) ----

function finishSend(env: Env, m: HandoffMessage, messageId: string): Outcome {
  const record = readRecord(env.repo, m.id)
  if (!record || record.role !== 'send') return skip(messageId, `이 맥이 보낸 인계 ${m.id} 의 기록이 없다`)
  if (record.state === 'done') return 'done'
  if (record.peer.coordinator !== env.peer.coordinator || record.peer.id !== env.peer.id) return skip(messageId, '회신한 쪽이 지금 등록한 상대가 아니다')
  if (m.issue !== record.issue || m.from !== record.peer.id) return skip(messageId, '회신의 이슈나 보낸 맥이 인계 기록과 다르다')
  const ctx: ClaimContext = claimContext(env.repo, record.issue)
  const { state } = readClaims(ctx)
  if (state.pending || state.holder?.mac !== record.peer.id) {
    say(`HANDOFF-WAIT ${record.item} 회신은 왔지만 이슈의 맡은 쪽이 아직 받는 맥이 아니다(${claimText(state)})`)
    return 'retry'
  }
  // 두 맥이 다른 계정이면 넘긴 쪽 계정을 담당자에서 뺀다(담당자는 맡은 사람이다)
  if (state.holder.login.toLowerCase() !== ctx.login.toLowerCase()) assignee(ctx, false)
  const deleted = boardCall(env, ['del', record.item, '--if-handoff', record.id])
  let note: string
  if (deleted.ok) note = '원본 항목을 내렸다'
  else if (/항목이 없다/.test(deleted.error)) note = '원본 항목이 이미 없다'
  else if (/인계 번호가/.test(deleted.error)) note = '원본 항목이 바뀌어 남겼다'
  else {
    say(`HANDOFF-WAIT ${record.item} 원본 항목을 내리지 못했다: ${deleted.error}`)
    return 'retry'
  }
  record.state = 'done'
  record.note = note
  record.messages.push(messageId)
  writeRecord(env.repo, record)
  say(`HANDOFF-DONE ${record.item} ${record.id} ${note}`)
  return 'done'
}

function skip(messageId: string, why: string): Outcome {
  say(`HANDOFF-SKIP ${messageId} ${why}`)
  return 'done'
}

type InboxMessage = { id: string; subject?: string; body?: string; from_handle?: string; sequence?: number; [key: string]: unknown }

function sync(env: Env, runId: string): number {
  const inbox = orcaJson<{ messages?: InboxMessage[] }>(['orchestration', 'inbox', '--terminal', `run:${runId}`, '--limit', '500'])
  if (!inbox.ok) throw new ClaimError(`받은편지함을 읽지 못했다: ${inbox.error}`)
  const seen = readSeen(env.repo)
  const messages = [...(inbox.data.messages ?? [])].sort((a, b) => (a.sequence ?? 0) - (b.sequence ?? 0))
  let handled = 0
  const touched = new Set<string>()
  for (const row of messages) {
    if (seen.has(row.id) || !/^\[orch 인계/.test(row.subject ?? '')) continue
    const m = parseMessage(row.subject ?? '', row.body ?? '')
    const from = senderOf(row)
    const sender = remoteSender(from)
    let outcome: Outcome
    try {
      if (!m) outcome = skip(row.id, '인계 메시지의 꼴이 틀렸다')
      else if (!sender) outcome = skip(row.id, `보낸 쪽(${from || '없음'})이 다른 맥에서 온 메시지가 아니다`)
      else if (sender.terminal !== env.peer.coordinator) outcome = skip(row.id, `보낸 쪽(${from})이 이 저장소에 등록한 상대 코디네이터가 아니다`)
      else {
        touched.add(m.id)
        outcome = m.kind === 'request' ? receiveRequest(env, m, row.id) : finishSend(env, m, row.id)
      }
    } catch (e) {
      say(`HANDOFF-WAIT ${m?.id ?? row.id} ${(e as Error).message}`)
      outcome = 'retry'
    }
    if (outcome === 'done') {
      seen.add(row.id)
      handled++
    }
  }
  writeSeen(env.repo, seen)
  // 메시지 없이도 회신 전의 수신 기록은 이어 간다
  for (const record of readRecords(env.repo)) {
    if (record.role !== 'receive' || finished(record) || touched.has(record.id)) continue
    try {
      continueReceive(env, record)
    } catch (e) {
      say(`HANDOFF-WAIT ${record.item} ${(e as Error).message}`)
    }
  }
  say(`HANDOFF-SYNC ${handled}`)
  return 0
}

async function main(argv: string[]): Promise<number> {
  let parsed
  try {
    parsed = parseArgs({ args: argv, allowPositionals: true, options: { ...MAIN_GUARD_OPTIONS, on: { type: 'string' }, summary: { type: 'string' }, sync: { type: 'boolean' }, run: { type: 'string' }, repo: { type: 'string' }, board: { type: 'string' }, help: { type: 'boolean', short: 'h' } } })
  } catch (e) {
    process.stderr.write(`${(e as Error).message}\n${USAGE}\n`)
    return 2
  }
  const { values, positionals } = parsed
  if (values.help) {
    say(USAGE)
    return 0
  }
  const sending = positionals.length === 1 && !values.sync && Boolean(values.on)
  const syncing = positionals.length === 0 && Boolean(values.sync) && !values.on && values.summary === undefined
  if (!sending && !syncing) {
    process.stderr.write(`${USAGE}\n`)
    return 2
  }
  if (syncing && !values.run) {
    say('HANDOFF-REFUSED --sync 는 코디네이터 Run 의 받은편지함을 읽는다. --run 을 주거나 Run 에 묶인 코디네이터 셸에서 부른다')
    return 1
  }
  const repo = resolve(values.repo ?? '.')
  const board = values.board ? resolve(values.board) : boardPath(repo)
  const guard = guardWrite(boardRepo(repo, board), 'board handoff', values['not-main'])
  if (guard.code !== 0) return guard.code
  try {
    const env: Env = { repo, board, peer: registeredPeer(repo), selfId: selfMac().id }
    return await locked(lockFile(repo), () => sending ? sendHandoff(env, positionals[0], values.on!, values.summary) : sync(env, values.run!))
  } catch (e) {
    if (e instanceof Refused || e instanceof ClaimError) {
      say(`HANDOFF-REFUSED ${e.message}`)
      return 1
    }
    throw e
  }
}

if (import.meta.main) process.exitCode = await main(process.argv.slice(2))
