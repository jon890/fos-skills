// 승인 대기의 add <id> --kind --title --run [--preview ...] [--link https://… 여러 번], list [--full], cancel <id> [--reason], check <id> [--version].
// 짧은 출력: APPROVAL-ADD <id> <kind> <version> [replaced|kept], APPROVAL(링크가 있으면 줄 끝에 공백으로 이어 적는다), APPROVAL-CANCEL, APPROVAL-OK, APPROVAL-REJECT.
// command 종류의 --command 가 한글 문장이면 사람 단계(--kind step)로 안내하고 사용법 오류로 끝낸다(core/approvals.ts 의 commandStepRefusal).
// 열린 대기의 종류와 --kind 가 다르면 stdout 없이 종료 코드 1 이다. 그때만 --replace-kind 로 바꾼다.
// post 종류는 content-preview 생성기가 head 에 넣는 표지(CONTENT_PREVIEW_MARK)가 없는 미리보기를 종료 코드 1 로 거절하고 만드는 명령을 stderr 한 줄로 안내한다.
// add 는 옛 <orch>/handoff/ 안의 미리보기를 옮긴 곳을 알리며 2 로 거절한다(lib/legacy-handoff.ts).
// add 는 .orch/previews 밖의 미리보기를 본문과 함께 복사해 복사본을 기록하고 stderr 에 알린다(lib/approvals.ts 의 keepPreview).
// 종료 코드: 0 반영·통과, 1 거절·조회/저장 실패, 2 사용법 오류. 승인·고쳐 달라를 쓰는 명령은 없다.
import { guardWrite, MAIN_GUARD_OPTIONS } from '../lib/main-guard.ts'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { legacyHandoffRefusal } from '../lib/legacy-handoff.ts'
import { parseArgs } from 'node:util'
import { applyAdd, applyCancel, applyUsed, checkVerdict, formatLine, latest, stateReason, validateAdd } from '../core/approvals.ts'
import type { AddInput, ApprovalKind, CheckFacts, CheckReason } from '../core/approvals.ts'
import { expandArgs } from '../lib/args.ts'
import { checkSelfWorkerRetrying, keepPreview, previewSha, readApprovals, readSignal, signalWorkers, updateApprovals } from '../lib/approvals.ts'
import { fullAsked } from '../lib/output.ts'
const OPTIONS = { ...MAIN_GUARD_OPTIONS,
  repo: { type: 'string' }, run: { type: 'string' }, title: { type: 'string' }, kind: { type: 'string' }, preview: { type: 'string' },
  item: { type: 'string' }, step: { type: 'string' }, then: { type: 'string' }, target: { type: 'string' }, change: { type: 'string' }, rollback: { type: 'string' },
  command: { type: 'string' }, link: { type: 'string', multiple: true }, reason: { type: 'string' }, version: { type: 'string' }, 'keep-open': { type: 'boolean' }, 'replace-kind': { type: 'boolean' }, full: { type: 'boolean' }, help: { type: 'boolean', short: 'h' },
} as const
// content-preview 의 github-preview, dooray-preview 템플릿이 head 에 넣는 표지다. 본문은 head 밖에 들어가므로 head 안에서만 찾는다
const CONTENT_PREVIEW_MARK = '<meta name="generator" content="content-preview">'
const POST_PREVIEW_HINT = 'post 미리보기는 content-preview 생성기가 만든 HTML 만 받는다. content-preview 스킬 5단계의 scripts/github-preview/generate.ts 나 scripts/dooray-preview/generate.ts 로 --out 에 만든 파일을 --preview 로 준다'
function madeByContentPreview(path: string): boolean {
  const html = readFileSync(path, 'utf8')
  const end = html.indexOf('</head>')
  return end >= 0 && html.slice(0, end).includes(CONTENT_PREVIEW_MARK)
}
const USAGE = '사용법: board-approval.ts add|list|cancel|check [id] [--kind 종류 --title 제목 --preview 파일 --run Run]'
const out = (line: string) => process.stdout.write(line + '\n')
const err = (line: string) => process.stderr.write(line + '\n')
const reject = (id: string, reason: CheckReason) => { out(`APPROVAL-REJECT ${id} ${reason}`); return 1 }
const kindRefusal = (openKind: string, next: string) => `열린 ${openKind} 대기가 있다. 다른 종류(${next})로 바꾸려면 --replace-kind 를 준다`
// worker 판정이 Orca 조회 시간 초과로 끝나면 한 번 다시 묻는다(lib/approvals.ts 의 checkSelfWorkerRetrying)
async function coordinatorAllowed(): Promise<boolean> {
  const check = await checkSelfWorkerRetrying(err)
  if (check.worker === false) return true
  err(check.worker === true ? 'worker 터미널에서는 승인 대기를 올리거나 거두지 않는다'
    : check.timeout ? 'worker 판정이 다시 물어도 Orca 응답 지연으로 시간을 넘겼다. 잠시 뒤 다시 부른다' : 'worker 터미널인지 판정하지 못했다. 잠시 뒤 다시 부른다')
  return false
}
async function main(): Promise<number> {
  let parsed: ReturnType<typeof parseArgs<{ options: typeof OPTIONS; allowPositionals: true }>>
  try { parsed = parseArgs({ args: expandArgs(process.argv.slice(2), OPTIONS), options: OPTIONS, allowPositionals: true }) } catch (error) { err((error as Error).message); return 2 }
  const { values: v, positionals } = parsed
  if (v.help) { out(USAGE); return 0 }
  const [action, id] = positionals
  if (!['add', 'list', 'cancel', 'check'].includes(action) || (action === 'list' ? positionals.length !== 1 : positionals.length !== 2 || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(id))) { err(USAGE); return 2 }
  for (const key of ['step', 'version'] as const) if (v[key] !== undefined && (!/^\d+$/.test(v[key]!) || !Number.isSafeInteger(Number(v[key])) || Number(v[key]) < 1)) { err(`--${key} 은 양의 정수다`); return 2 }
  const repo = resolve(v.repo ?? process.cwd())
  if (action !== 'list') {
    const mainGuard = guardWrite(repo, 'board approval ' + action, v['not-main'])
    if (mainGuard.code !== 0) return mainGuard.code
  }
  if (action === 'add') {
    const preview = v.preview ? resolve(v.preview) : null
    // 옛 handoff/ 는 더 읽지 않는다. 옮긴 곳을 알리고 2 로 끝난다(lib/legacy-handoff.ts)
    const legacy = preview ? legacyHandoffRefusal(preview, repo) : null
    if (legacy) { err(legacy); return 2 }
    const input: AddInput = { id, title: v.title ?? '', kind: (v.kind ?? '') as ApprovalKind, run: v.run ?? '', terminal: process.env.ORCA_TERMINAL_HANDLE || null,
      preview: preview ? { path: preview, sha256: '' } : null, item: v.item ?? null, step: v.step ? Number(v.step) : null, then: v.then ?? null,
      real: v.kind === 'real' ? { target: v.target ?? '', change: v.change ?? '', rollback: v.rollback ?? '' } : null, command: v.command ?? null, links: v.link ?? [], keepOpen: v['keep-open'], replaceKind: v['replace-kind'] }
    const valid = validateAdd(input)
    if (!valid.ok) { err('missing' in valid ? `필수 인자가 빠졌다: ${valid.missing.map(name => `--${name}`).join(', ')}` : valid.error); return 2 }
    if (input.keepOpen && input.replaceKind) { err('--keep-open 과 --replace-kind 는 함께 쓰지 않는다'); return 2 }
    if (!input.run.trim()) { err('지금 Run 을 찾지 못했다'); return 1 }
    if (input.kind === 'command' && !input.terminal) { err('command 종류는 Orca 터미널에서 올린다'); return 1 }
    if (input.kind === 'command') input.preview = null
    if (input.preview && !previewSha(input.preview.path)) { err(`미리보기 파일을 읽지 못했다: ${input.preview.path}`); return 1 }
    if (input.kind === 'post' && input.preview && !madeByContentPreview(input.preview.path)) { err(POST_PREVIEW_HINT); return 1 }
    if (!await coordinatorAllowed()) return 1
    // 복사 전에 거절한다. 잠금 안의 applyAdd 가 같은 규칙을 다시 본다.
    if (!input.keepOpen && !input.replaceKind) {
      try {
        const open = readApprovals(repo).entries.find(entry => entry.id === input.id && entry.state === 'open')
        if (open && open.kind !== input.kind) { err(kindRefusal(open.kind, input.kind)); return 1 }
      } catch (error) { if ((error as NodeJS.ErrnoException).code) throw error }
    }
    if (input.preview) {
      // previews 폴더 밖이면 복사본을 기록한다(lib/approvals.ts 의 keepPreview)
      const kept = keepPreview(repo, id, input.preview.path)
      if (!kept) { err(`미리보기 파일을 읽지 못했다: ${input.preview.path}`); return 1 }
      if (kept.path !== input.preview.path) err(`미리보기를 복사했다: ${kept.path}${kept.copied.length ? ` (본문 ${kept.copied.length}개 함께)` : ''}`)
      for (const file of kept.skipped) err(`본문 후보를 복사하지 않았다(링크, 폴더, 한도 초과): ${file}`)
      input.preview = { path: kept.path, sha256: kept.sha256 }
    }
    const added = updateApprovals(repo, (file, now) => { const result = applyAdd(file, input, now); return { file: result.file, result } }, { recoverBroken: true, onBroken: path => err(`깨진 승인 파일을 옮겼다: ${path}`) })
    if ('error' in added) { err(kindRefusal(added.openKind, input.kind)); return 1 }
    out(`APPROVAL-ADD ${id} ${added.entry.kind} ${added.entry.version}${added.kept ? ' kept' : added.replaced ? ' replaced' : ''}`)
    return 0
  }
  if (action === 'list') {
    const file = readApprovals(repo)
    for (const entry of file.entries.filter(e => v.full || fullAsked() || e.state === 'open').sort((a, b) => a.version - b.version)) out(formatLine(entry, new Date(), !!v.full || fullAsked()))
    return 0
  }
  if (action === 'cancel') {
    if (!await coordinatorAllowed()) return 1
    const result = updateApprovals(repo, (file, now) => { const next = applyCancel(file, id, v.reason ?? null, now); return { file: 'file' in next ? next.file : file, result: next } })
    if ('error' in result) { err(result.error); return 1 }
    out(`APPROVAL-CANCEL ${id}`); return 0
  }
  const entry = latest(readApprovals(repo), id)
  const reason = stateReason(entry)
  if (reason || !entry) return reject(id, reason ?? '기록 없음')
  const facts: CheckFacts = { askedVersion: v.version ? Number(v.version) : null, previewSha: entry.preview ? previewSha(entry.preview.path) : null, message: { found: false }, workers: { ok: false } }
  if (entry.preview && facts.previewSha !== entry.preview.sha256) return reject(id, '미리보기가 바뀜')
  if (facts.askedVersion !== null && facts.askedVersion !== entry.version) return reject(id, '버전이 다름')
  facts.message = readSignal(entry)
  const caller = process.env.ORCA_TERMINAL_HANDLE ?? ''
  if (facts.message.found) facts.workers = await signalWorkers([facts.message.sender, entry.press?.terminal ?? '', entry.terminal ?? '', caller])
  if (caller && facts.workers.ok && facts.workers.workerHandles.has(caller)) return reject(id, 'worker 가 보냄')
  const verdict = checkVerdict(entry, facts)
  if (!verdict.ok) return reject(id, verdict.reason)
  const result = updateApprovals(repo, (file, now) => {
    const next = applyUsed(file, id, entry.version, entry.press!.nonce, now)
    const current = latest(file, id)
    if ('file' in next && current?.preview && previewSha(current.preview.path) !== current.preview.sha256) {
      return { file, result: { reason: '미리보기가 바뀜' as const } }
    }
    return { file: 'file' in next ? next.file : file, result: next }
  })
  if ('reason' in result) return reject(id, result.reason)
  out(`APPROVAL-OK ${id}`); return 0
}
try { process.exitCode = await main() } catch (error) { err((error as Error).message); process.exitCode = 1 }
