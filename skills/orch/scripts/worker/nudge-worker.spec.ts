// nudge-worker.ts 의 화면 판정과 은퇴한 직접 깨우기를 본다.
// 프로세스를 띄우지 않는다. main 을 이 프로세스에서 부르고(tests/helpers/in-process.ts) 화면 글은 표준 입력 대신 인자로 준다.
// 자식 실행(Orca 포함)은 in-process.ts 가 거절하고 spawned 에 남기므로, 깨우기가 터미널에 입력하지 않았는지는 spawned 가 비었는지로 본다.
// 진입점(bin/orch.ts)이 `orch worker screen` 을 nudge-worker.ts --state 로 푸는지 함수로 본다.

import assert from 'node:assert/strict'
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, test } from 'node:test'
import { main as orch } from '../../bin/orch.ts'
import { throughEntry } from '../../tests/helpers/entry-start.ts'
import { inProcess } from '../../tests/helpers/in-process.ts'
import { main } from './nudge-worker.ts'

const CLAUDE_FOOTER = (input: string) => `───────────────────────────────────────────────────────────────
${input}
───────────────────────────────────────────────────────────────
   Model: Sonnet 5.5  Context: [██░░░░░░░░░░░░░░] 112k/1.0M (11%)
  ⏵⏵ bypass permissions on · 1 shell · ← 1 agent`

const CLAUDE_IDLE = `⏺ worker_done 을 보냈다.
✻ Baked for 41m 26s · done 오후 11:19 · 1 shell still running
※ recap: 작업은 끝났고 PR 을 열어 코디네이터에게 보고했다. (disable recaps in /config)
${CLAUDE_FOOTER('❯ ')}`

const CLAUDE_WORKING = `⏺ 검사를 다시 돌린다.
✳ Lollygagging… (3m 0s · ↓ 9.2k tokens)
  ⎿  Tip: Use /btw to ask a quick side question without interrupting Claude's current work
${CLAUDE_FOOTER('❯ ')}`

const CLAUDE_DRAFT = CLAUDE_IDLE.replace('❯ ', '❯ 이 브랜치 이름을 바꿔')

const CLAUDE_PERMISSION = ` Bash command
   rm -rf build
 Do you want to proceed?
 ❯ 1. Yes
   2. No, and tell Claude what to do differently (esc)`

const CODEX_FOOTER = (input: string) => `› ${input}
  ~/work/repo · user/branch · GPT-6.1-Sol medium · Context 47% used
  ? for shortcuts                                       ⚠ 2 warnings · f2 to view`

const CODEX_HISTORY = `› You are working inside Orca, a multi-agent IDE. You are a dispatched worker.
• 전체 CI 는 통과했고, 머지 완료를 기다리고 있습니다.
`

const CODEX_WORKING = `${CODEX_HISTORY}• Working (50m 46s • esc to interrupt) · 1 background terminal running · /ps to view
  └ Tip: Use /hooks to view and manage lifecycle hooks.
${CODEX_FOOTER('Ask Codex to do anything')}`

const CODEX_IDLE = CODEX_HISTORY + CODEX_FOOTER('Ask Codex to do anything')
const CODEX_EMPTY = CODEX_HISTORY + CODEX_FOOTER('')
const CODEX_DRAFT = CODEX_HISTORY + CODEX_FOOTER('PR 본문을 고쳐')

const CODEX_PERMISSION = `  Would you like to run the following command?
  $ git push -u origin HEAD
› 1. Yes, proceed (y)
  2. No, and tell Codex what to do differently (esc)`

// 모델 오류로 멈춘 화면. 입력란이 비었고 바로 위 마지막 메시지 묶음이 오류 줄이다
const CODEX_ERROR = `${CODEX_HISTORY}■ Selected model is at capacity. Please try a different model.
${CODEX_FOOTER('Ask Codex to do anything')}`

const CLAUDE_ERROR = `⏺ 검사를 다시 돌린다.
❯ 계속 진행해
  ⎿  API Error: 529 {"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}
${CLAUDE_FOOTER('❯ ')}`

// 오류 뒤에 사람이 「계속」 을 쳐서 답이 나왔다. 마지막 묶음은 그 답이다
const CLAUDE_RECOVERED = `${CLAUDE_ERROR.replace(CLAUDE_FOOTER('❯ '), '')}
❯ 계속 진행해
⏺ 이어서 검사를 끝냈다.
${CLAUDE_FOOTER('❯ ')}`

// 자동 재시도 중인 오류는 작업 중이다
const CLAUDE_RETRYING = `❯ 계속 진행해
  ⎿  API Error (529 Overloaded) · Retrying in 5 seconds… (attempt 2/10)
✳ Thinking… (12s · esc to interrupt)
${CLAUDE_FOOTER('❯ ')}`

type Result = { code: number; stdout: string; stderr: string; spawned: string[][] }

// main 을 이 프로세스에서 부른다. input 은 표준 입력 대신 --classify 가 읽는 화면 글이다. Orca 를 포함한 모든 자식 실행은 거절로 남는다
function nudge(args: string[], input = ''): Promise<Result> {
  return inProcess(() => main(args, () => input))
}

describe('화면 판정', () => {
  const classify = (text: string) => nudge(['--classify'], text)

  const cases: [string, string, string][] = [
    ['Claude 입력 대기', CLAUDE_IDLE, 'idle'],
    ['Claude 작업 중', CLAUDE_WORKING, 'working'],
    ['Claude 쓰다 만 글', CLAUDE_DRAFT, 'draft'],
    ['Claude 권한 확인', CLAUDE_PERMISSION, 'permission'],
    ['Codex 안내 문구', CODEX_IDLE, 'idle'],
    ['Codex 빈 입력란', CODEX_EMPTY, 'idle'],
    ['Codex 작업 중', CODEX_WORKING, 'working'],
    ['Codex 쓰다 만 글', CODEX_DRAFT, 'draft'],
    ['Codex 권한 확인', CODEX_PERMISSION, 'permission'],
    ['Codex 용량 초과', CODEX_ERROR, 'error'],
    ['Claude API 오류', CLAUDE_ERROR, 'error'],
    ['오류 뒤에 답이 나온 Claude', CLAUDE_RECOVERED, 'idle'],
    ['자동 재시도 중인 Claude', CLAUDE_RETRYING, 'working'],
    [
      '옛 오류 줄 위에서 다시 작업 중인 Codex',
      CODEX_ERROR.replace(CODEX_FOOTER('Ask Codex to do anything'), `› 계속 진행해\n• Working (5s • esc to interrupt)\n${CODEX_FOOTER('Ask Codex to do anything')}`),
      'working',
    ],
    ['사람이 Esc 로 끊은 Codex', `${CODEX_HISTORY}■ Conversation interrupted - use /feedback if something went wrong\n${CODEX_FOOTER('Ask Codex to do anything')}`, 'interrupted'],
    ['오류 화면의 쓰다 만 글', CODEX_ERROR.replace('› Ask Codex to do anything', '› 다른 모델로 바꿔'), 'draft'],
    // 아래 12줄만 본다. 그 위의 입력란 기호는 대화 기록이다
    ['화면 위쪽의 입력란은 기록이다', `› 지난 지시\n${Array.from({ length: 20 }, (_, i) => `출력 ${i}`).join('\n')}`, 'unknown'],
    ['셸 화면', '~/work/repo on main\n$ ', 'unknown'],
  ]
  for (const [name, text, expected] of cases) {
    test(`${name} 은 ${expected} 다`, async () => {
      const r = await classify(text)
      assert.equal(r.code, 0, r.stderr)
      assert.equal(r.stdout, `${expected}\n`, text)
    })
  }
})

test('직접 깨우기는 안내로 끝나고 터미널에 입력하지 않는다', async () => {
  const result = await nudge(['--terminal', 'term_x', '--text', 'old'])
  assert.equal(result.code, 2)
  assert.match(result.stderr, /^RETIRED/)
  assert.deepEqual(result.spawned, [])
})

test('orch worker screen 은 nudge-worker.ts 를 --state 와 터미널로 부른다', async () => {
  // 이 체크아웃은 orch 루트가 있어 진입점이 설정 참고 파일 생성기를 띄우려 한다. orch 루트가 없는 빈 폴더에서 부른다
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'nudge-entry-')))
  const r = await throughEntry((start) => orch(['worker', 'screen', 'term_x'], start), dir).finally(() => rmSync(dir, { recursive: true, force: true }))
  assert.equal(r.code, 0, r.stderr)
  assert.deepEqual(
    r.started.map((s) => [s.script, s.args]),
    [['worker/nudge-worker.ts', ['--state', '--terminal', 'term_x']]],
  )
})
