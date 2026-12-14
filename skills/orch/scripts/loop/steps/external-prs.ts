// 외부 PR 감시: pipeline.watch_authors 에 맞는 외부 기여자의 열린 PR 에 새 head 커밋이나 작성자 답글이 생기면 주 Run 에 알린다.
//     머지와 정리의 대상(lib/github/gh.ts 의 ownAuthors)은 넓히지 않는다. 이 단계는 알리기만 하고 PR 에 아무것도 쓰지 않는다.
//     설정이 비었거나(기본) 열린 PR 을 읽지 못한 틱은 아무것도 하지 않는다.
//     대상은 열린 PR 조회(prs.ts)의 others 가운데 작성자가 watch_authors 에 있는(`*` 면 모두) PR 이다. 봇(lib/github/gh.ts 의 isBotLogin)은 늘 뺀다.
//     상대 맥 설정이 있으면 이 맥이 맡은 PR 만 본다(skipPeerPr).
//     기록은 state/external-prs.json 이다(prs. 형식은 docs/data-schema.md). 없거나 깨졌으면 빈 기록이고, 옆 파일에 쓰고 rename 한다.
//     1. 기록에서 이번 틱에 감시 대상이 아닌 PR 을 지운다. 머지됐거나 닫혔거나 설정에서 빠진 것이다.
//     2. 처음 본 PR 은 head, updatedAt, 작성자의 마지막 답글 시각을 기준으로 적고 알리지 않는다. 답글을 읽지 못하면 적지 않고 다음 틱에 다시 본다.
//     3. head 가 기록과 다르면 EXTERNAL-PR-PUSHED(pr 그 PR, text `#<PR>(<작성자>) 외부 PR 에 새 커밋 <SHA 7자리> 이 올라왔다. <URL>`)를 보낸다.
//     4. updatedAt 이 기록과 다를 때만 답글을 읽는다. 기록한 시각보다 늦은 작성자 답글이 있으면
//        EXTERNAL-PR-REPLY(pr 그 PR, text `#<PR>(<작성자>) 외부 PR 에 작성자 답글 <N>개가 달렸다. <마지막 답글 URL>`)를 보낸다.
//        답글은 PR 댓글(issues/<PR>/comments)과 리뷰 줄 댓글(pulls/<PR>/comments) 가운데 작성자가 PR 작성자인 것이다.
//     알리지 못하면 그 항목을 기록에 반영하지 않아 다음 틱이 다시 알린다. 답글을 읽지 못하면 updatedAt 을 그대로 두어 다음 틱이 다시 읽는다.
//     오류 이유는 `; ` 로 이어 errors 의 external-prs 에 둔다.

import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { isObject } from '../../core/json.ts'
import { apiTarget, isBotLogin } from '../../lib/github/gh.ts'
import { github } from '../../lib/github/port.ts'
import { makeParent, pathOf } from '../../lib/paths.ts'
import { sendNotice } from '../../lib/coordinator/run-notice.ts'
import type { StepContext, StepResult, StepState } from './context.ts'
import { reporter } from './errors.ts'
import { log, oneLine } from './shared.ts'
import type { OtherPr } from './shared.ts'

// reply_at 은 기준으로 삼은 작성자의 마지막 답글 시각(ISO 8601)이다. 답글이 없었으면 null 이다
export type WatchEntry = { head: string; updated_at: string; reply_at: string | null }
export type WatchState = { prs: Record<string, WatchEntry> }
export type Reply = { at: string; url: string }

export type WatchDeps = {
  // PR 작성자의 답글. 읽지 못하면 오류 이유 문자열이다
  replies: (pr: OtherPr) => Reply[] | string
  // 주 Run 에 알린다. 보내지 못하면 false 다
  notify: (kind: string, pr: number, text: string) => boolean
}

// 감시할 PR. 작성자 비교는 대소문자를 가리지 않는다
export function watchedPrs(others: OtherPr[], authors: string[]): OtherPr[] {
  if (authors.length === 0) return []
  const all = authors.includes('*')
  const names = new Set(authors.map((author) => author.toLowerCase()))
  return others.filter((pr) => !isBotLogin(pr.author) && (all || names.has(pr.author.toLowerCase())))
}

function latest(replies: Reply[]): Reply | null {
  return replies.reduce<Reply | null>((last, reply) => (!last || reply.at > last.at ? reply : last), null)
}

// 머리 주석의 1~4. 기록을 고쳐 쓰고 오류 이유를 돌려준다
export function watchStep(prs: OtherPr[], state: WatchState, deps: WatchDeps): string[] {
  const errors: string[] = []
  const open = new Set(prs.map((pr) => String(pr.number)))
  for (const key of Object.keys(state.prs)) if (!open.has(key)) delete state.prs[key]
  for (const pr of prs) {
    const key = String(pr.number)
    const entry = state.prs[key]
    if (!entry) {
      const replies = deps.replies(pr)
      if (typeof replies === 'string') {
        errors.push(`#${pr.number}: ${replies}`)
        continue
      }
      state.prs[key] = { head: pr.head, updated_at: pr.updatedAt, reply_at: latest(replies)?.at ?? null }
      continue
    }
    if (pr.head && pr.head !== entry.head) {
      if (deps.notify('EXTERNAL-PR-PUSHED', pr.number, `#${pr.number}(${pr.author}) 외부 PR 에 새 커밋 ${pr.head.slice(0, 7)} 이 올라왔다. ${pr.url}`)) entry.head = pr.head
    }
    if (pr.updatedAt === entry.updated_at) continue
    const replies = deps.replies(pr)
    if (typeof replies === 'string') {
      errors.push(`#${pr.number}: ${replies}`)
      continue
    }
    const fresh = replies.filter((reply) => entry.reply_at === null || reply.at > entry.reply_at)
    const last = latest(fresh)
    if (!last) {
      entry.updated_at = pr.updatedAt
      continue
    }
    if (deps.notify('EXTERNAL-PR-REPLY', pr.number, `#${pr.number}(${pr.author}) 외부 PR 에 작성자 답글 ${fresh.length}개가 달렸다. ${last.url}`)) {
      entry.reply_at = last.at
      entry.updated_at = pr.updatedAt
    }
  }
  return errors
}

// PR 댓글과 리뷰 줄 댓글 가운데 PR 작성자가 쓴 것. 캐시를 쓰지 않는다. updatedAt 이 바뀐 틱에만 부르므로 묵은 결과를 받으면 답글을 놓친다
export function authorReplies(repo: string, pr: OtherPr): Reply[] | string {
  const target = apiTarget(pr.url)
  if (!target) return `PR URL 을 읽지 못했다: ${pr.url}`
  const login = pr.author.toLowerCase()
  const found: Reply[] = []
  for (const [kind, path] of [
    ['comments', `repos/${target.slug}/issues/${pr.number}/comments`],
    ['lineComments', `repos/${target.slug}/pulls/${pr.number}/comments`],
  ] as const) {
    const done = github().pulls.replyRows(target, pr.number, kind, { cwd: repo })
    if (!done.ok) return `gh api ${path} 가 종료 코드 ${done.failure.code} 로 끝났다: ${oneLine(done.failure.stderr || done.failure.stdout)}`
    for (const line of done.value.split('\n')) {
      const [author, at, url] = line.split('\t')
      if (author && at && url && author.toLowerCase() === login) found.push({ at, url })
    }
  }
  return found
}

function stateFile(repo: string): string {
  return join(pathOf('state', repo), 'external-prs.json')
}

function isEntry(value: unknown): value is WatchEntry {
  return isObject(value) && typeof value.head === 'string' && typeof value.updated_at === 'string' && (value.reply_at === null || typeof value.reply_at === 'string')
}

export function readWatchState(file: string): WatchState {
  let parsed: unknown = null
  try {
    parsed = JSON.parse(readFileSync(file, 'utf8'))
  } catch {
    // 없거나 깨졌다
  }
  const prs: Record<string, WatchEntry> = {}
  if (isObject(parsed) && isObject(parsed.prs)) for (const [key, entry] of Object.entries(parsed.prs)) if (isEntry(entry)) prs[key] = entry
  return { prs }
}

function writeWatchState(file: string, repo: string, state: WatchState): void {
  if (!existsSync(file)) makeParent(file, repo)
  const temporary = `${file}.${process.pid}.tmp`
  writeFileSync(temporary, `${JSON.stringify(state, null, 1)}\n`)
  renameSync(temporary, file)
}

export async function watchExternalPrs(ctx: StepContext, state: StepState): Promise<StepResult> {
  const { report, errors } = reporter(ctx)
  const { prs } = state
  if (!prs.ok || ctx.watchAuthors.length === 0) return { errors }
  const file = stateFile(ctx.repo)
  const record = readWatchState(file)
  const found: string[] = []
  try {
    const watched = watchedPrs(prs.others ?? [], ctx.watchAuthors).filter((pr) => !ctx.skipPeerPr(pr.number, pr.branch))
    found.push(
      ...watchStep(watched, record, {
        replies: (pr) => authorReplies(ctx.repo, pr),
        notify: (kind, pr, text) => {
          log(`${kind} #${pr} ${text}`)
          try {
            sendNotice(kind, pr, text, ctx.primary, ctx.repo)
            return true
          } catch (e) {
            log(`orch-loop: Orca 알림을 보내지 못했다: ${oneLine(e)}`)
            return false
          }
        },
      }),
    )
  } catch (e) {
    found.push(oneLine(e))
  } finally {
    try {
      writeWatchState(file, ctx.repo, record)
    } catch (e) {
      found.push(`state/external-prs.json 을 쓰지 못했다: ${oneLine(e)}`)
    }
  }
  report('external-prs', found.length > 0 ? found.join('; ') : null)
  return { errors }
}
