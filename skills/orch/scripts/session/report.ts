// 세션 마무리(session-wrapup.ts)의 보고 묶음. 루프를 끌지 정하는 데는 쓰지 않고, 정리 뒤 상태를 다시 읽어 코디네이터가 보고에 옮길 줄만 만든다.
// 원본을 읽기만 한다. 계약은 docs/features/coordinator-session-wrapup/design.md 의 「보고 자료」, 출력 형식은 docs/data-schema.md 의 「세션 마무리 출력」 이다.
//
//     보드 대기          보드 파일(lib/board/board-file.ts 의 boardPath)의 status 가 wait 인 항목의 id 와 제목. 보드 창과 같은 우선순위 차례다
//     외부 대기          그 항목들의 대기 사유 가운데 외부 답, 회신, 배포를 기다리는 줄(extensions/work-board/hooks/wait-reasons.js 의 externalWaitReasons)
//     승인 대기          보드 창과 같은 승인 읽기 경로(lib/board-queries/board-approval-view.ts)의 열린 카드. 모든 Run 의 카드다
//     판정할 개선 후보   pendingFeedback(lib/records/feedback-loop.ts)의 줄. 상태가 「후보」 이고 보드의 개선 후보 수와 같은 범위다.
//                        이 저장소가 core 저장소면 core 후보와 이 저장소의 후보, 아니면 이 저장소의 저장소 몫 후보다.
//                        Orca 에 이 저장소가 등록되지 않았어도 이 저장소의 후보를 읽는다. 후보 파일을 쓰지 않고 PR 도 조회하지 않는다.
//                        이 저장소의 후보 파일을 읽지 못하면 `확인 실패:` 줄이고 묶음이 실패다. 다른 저장소의 파일은 `읽지 못해 건너뜀:` 줄로 남기고
//                        실패로 세지 않는다. 그 저장소의 코디네이터가 자기 마무리에서 확인 실패로 보고, 이 세션이 고칠 일이 아니다.
//                        Orca 저장소 목록을 읽지 못하면 이 저장소의 후보만 읽고 묶음이 실패다(core 저장소라면 다른 저장소의 core 후보를 놓친다)
//     열린 PR            보드 창과 같은 조회 인자(extensions/work-board/bin/github.ts 의 PR_LIMIT, PR_FIELDS)와 정렬(register.js 의 sortPullRequests)
//     지식 점검          오늘(한국 시간 06시 경계의 날과 이 머신의 날) 사실 줄이 적힌 지식 후보(lib/records/knowledge-harvest.ts 의 todayKnowledge).
//                        상태와 적은 쪽을 가리지 않는다. 첫 줄은 건수, 후보마다 `<주제> [<상태>] (<id>)`, 옮기지 않은 지식 파일마다
//                        `옮기지 않은 지식 파일: <절대경로>`(lib/records/knowledge-harvest.ts 의 unmovedKnowledgeFilesOf), 끝에 출처 꼴 예와 적는 안내 줄이다.
//                        옮김 기록을 읽지 못하면 그 자리에 `옮기지 않은 지식 파일: 확인 실패: <이유>` 한 줄이다.
//                        설계는 docs/features/knowledge-harvest/design.md 의 「세션 마무리의 지식 점검 묶음」 이다
//
// 묶음마다 읽기에 실패하면 그 묶음만 `확인 실패: <이유>` 한 줄이고 failed 가 true 다. 보드 파일을 읽지 못하면 보드 대기와 외부 대기가 함께 실패한다.
// 예외: 지식 점검 묶음은 읽기에 실패해도 failed 를 세우지 않는다. 건수 줄 자리에 `확인 실패: <이유>` 를 두고 안내 두 줄은 그대로 낸다.
// 지식 점검은 보고 전 대화 점검을 돕는 안내라, 이 묶음 때문에 세션 마무리의 종료 코드가 바뀌지 않게 하려는 것이다.

import { existsSync, readFileSync } from 'node:fs'
import { PR_FIELDS, PR_LIMIT } from '../../../../extensions/work-board/bin/github.ts'
import { mergeVerdict, parsePullRequests, sortPullRequests } from '../../../../extensions/work-board/hooks/register.js'
import { externalWaitReasons } from '../../../../extensions/work-board/hooks/wait-reasons.js'
import { isBoardPriority } from '../../../../modules/work-board/priority.ts'
import { readBoardOrEmpty } from '../../../../modules/work-board/store.ts'
import { boardPath } from '../lib/board/board-file.ts'
import { approvalsFile } from '../lib/board/approvals.ts'
import { boardApprovalReader } from '../lib/board-queries/board-approval-view.ts'
import { github, jsonResult } from '../lib/github/port.ts'
import { feedbackRepos, pendingFeedback, type FeedbackRepo } from '../lib/records/feedback-loop.ts'
import { KNOWLEDGE_CRITERIA, SOURCE_EXAMPLE, UNMOVED_PREFIX } from '../core/knowledge-harvest.ts'
import { todayKnowledge, unmovedKnowledgeFilesOf } from '../lib/records/knowledge-harvest.ts'

export type ReportSection = { title: string; items: string[]; failed: boolean }
// 테스트가 Orca 저장소 목록, 지금 시각, 오늘 지식 후보 읽기, 옮기지 않은 지식 파일 읽기를 바꿔 끼운다.
// 없으면 실제 feedbackRepos, 지금 시각, todayKnowledge, unmovedKnowledgeFilesOf 다
export type ReportDeps = {
  repos?: () => FeedbackRepo[]
  now?: Date
  knowledge?: (repo: string, now: Date) => ReturnType<typeof todayKnowledge>
  harvest?: (repo: string) => string[]
}

export const REPORT_TITLES = ['보드 대기', '외부 대기', '승인 대기', '판정할 개선 후보', '열린 PR', '지식 점검'] as const

const oneLine = (text: string) => text.replace(/\s+/g, ' ').trim()
const message = (error: unknown) => oneLine(error instanceof Error ? error.message : String(error))
const failed = (title: string, reason: string): ReportSection => ({ title, items: [`확인 실패: ${oneLine(reason)}`], failed: true })

type Item = { id?: unknown; title?: unknown; status?: unknown; priority?: unknown }

function boardSections(repo: string): ReportSection[] {
  let items: Item[]
  try {
    items = readBoardOrEmpty(boardPath(repo)).items as Item[]
  } catch (error) {
    return [failed('보드 대기', `보드를 읽지 못했다: ${message(error)}`), failed('외부 대기', `보드를 읽지 못했다: ${message(error)}`)]
  }
  const rank = (item: Item) => (isBoardPriority(item.priority) ? item.priority : Number.MAX_SAFE_INTEGER + 1)
  const waiting = items.filter((item) => item.status === 'wait').sort((a, b) => rank(a) - rank(b))
  const name = (item: Item) => String(item.id ?? '-')
  return [
    { title: '보드 대기', items: waiting.map((item) => `${name(item)} ${String(item.title || item.id || '')}`), failed: false },
    { title: '외부 대기', items: waiting.flatMap((item) => (externalWaitReasons(item) as string[]).map((reason) => `${name(item)} ${reason}`)), failed: false },
  ]
}

async function approvalSection(repo: string): Promise<ReportSection> {
  try {
    // 창은 승인 파일 경로를 별도 프로세스로 받는다(훅이 Node 내장 모듈을 못 쓴다). 여기서는 같은 경로 함수를 바로 부른다
    const read = await boardApprovalReader(repo, '', async () => approvalsFile(repo), {
      exists: async (file) => existsSync(file),
      read: async (file) => readFileSync(file, 'utf8'),
    })
    const view = await read()
    if (view.error !== undefined) return failed('승인 대기', `승인 파일을 읽지 못했다: ${view.error}`)
    return { title: '승인 대기', items: view.open.map((card) => `${card.id} ${card.title}`), failed: false }
  } catch (error) {
    return failed('승인 대기', `승인 파일을 읽지 못했다: ${message(error)}`)
  }
}

function feedbackSection(repo: string, deps: ReportDeps): ReportSection {
  const items: string[] = []
  let failedRead = false
  let repos: FeedbackRepo[] = []
  try {
    repos = (deps.repos ?? feedbackRepos)()
  } catch (error) {
    failedRead = true
    items.push(`확인 실패: Orca 저장소 목록을 읽지 못해 이 저장소의 후보만 읽었다: ${message(error)}`)
  }
  let found
  try {
    found = pendingFeedback(repo, repos)
  } catch (error) {
    return failed('판정할 개선 후보', `피드백을 모으지 못했다: ${message(error)}`)
  }
  items.unshift(...found.rows.map((row) => `${row.repo.name} ${row.candidate.title} (${row.candidate.slug})`))
  for (const error of found.errors) {
    failedRead ||= error.here
    items.push(`${error.here ? '확인 실패' : '읽지 못해 건너뜀'}: ${error.repo.name} ${oneLine(error.reason)}`)
  }
  return { title: '판정할 개선 후보', items, failed: failedRead }
}

type Pr = { number: number; title: string; branch: string }

function prSection(repo: string): ReportSection {
  const got = jsonResult<unknown>(github().pulls.list({ state: 'open', limit: PR_LIMIT, fields: PR_FIELDS }, { cwd: repo, cache: false }))
  if (!got.ok) return failed('열린 PR', `gh pr list 가 실패했다: ${got.error}`)
  if (!Array.isArray(got.data)) return failed('열린 PR', 'gh pr list 의 출력이 목록이 아니다')
  let prs: Pr[]
  try {
    prs = sortPullRequests(parsePullRequests(JSON.stringify(got.data))) as Pr[]
  } catch (error) {
    return failed('열린 PR', `gh pr list 의 출력을 읽지 못했다: ${message(error)}`)
  }
  const items = prs.map((pr) => `#${pr.number} ${pr.title} (${pr.branch}, ${(mergeVerdict(pr) as { label: string }).label})`)
  if (prs.length >= PR_LIMIT) items.push(`보드와 같은 한도 ${PR_LIMIT}개까지만 보였다. 나머지는 gh pr list 로 본다`)
  return { title: '열린 PR', items, failed: false }
}

// 오늘 적힌 지식 후보와 적는 안내. 읽기에 실패해도 failed 는 늘 false 다(머리 주석의 예외)
function knowledgeSection(repo: string, deps: ReportDeps): ReportSection {
  let head: string[]
  try {
    const found = (deps.knowledge ?? todayKnowledge)(repo, deps.now ?? new Date())
    head = found.length === 0 ? ['오늘 적힌 지식 후보 없음'] : [`오늘 적힌 지식 후보 ${found.length}건`, ...found.map((one) => `${one.topic} [${one.status}] (${one.id})`)]
  } catch (error) {
    head = [`확인 실패: ${message(error)}`]
  }
  try {
    head.push(...(deps.harvest ?? unmovedKnowledgeFilesOf)(repo).map((file) => `${UNMOVED_PREFIX}${file}`))
  } catch (error) {
    head.push(`${UNMOVED_PREFIX}확인 실패: ${message(error)}`)
  }
  return { title: '지식 점검', items: [...head, `출처 꼴 예: ${SOURCE_EXAMPLE}`, `대화에서 ${KNOWLEDGE_CRITERIA}을 놓쳤으면 orch knowledge add 로 적는다`], failed: false }
}

// 묶음을 REPORT_TITLES 차례로 돌려준다. 예외를 던지지 않고 실패는 묶음 안에 담는다
export async function readReport(repo: string, deps: ReportDeps = {}): Promise<ReportSection[]> {
  return [...boardSections(repo), await approvalSection(repo), feedbackSection(repo, deps), prSection(repo), knowledgeSection(repo, deps)]
}
