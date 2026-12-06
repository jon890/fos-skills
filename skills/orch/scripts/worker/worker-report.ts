// worker 가 코디네이터의 행동이 필요한 보고(준비됨, 검증 요청)를 메일로 보낸다. 답을 기다리지 않는다.
//
// 사용: worker-report.ts --from HANDLE --task-id ID --dispatch-id ID (--ready PR [--head SHA] [--body TEXT] | --body TEXT | --body-file FILE)
//                       [--subject TEXT]
// 왜 따로 두나: Orca 는 진행 중인 dispatch 가 자기 코디네이터에게 보낸 `--type status` 를 진행 메모로만 남기고 메일로 보내지 않는다.
//   응답이 `recordedOnTask` 와 「NOT delivered as mail」 이다(2026-12-03 실측). 그래서 「준비됨」 status 는 코디네이터를 깨우지 못했다.
//   준비됨은 `--type merge_ready`, 검증 요청은 `--type question` 으로 보낸다. 완료 판정은 옛 준비됨 question 도 계속 읽는다.
// --ready: 첫 줄을 `준비됨 #<PR>, head <40자리 SHA>` 로 만든다. --head 가 없으면 `gh pr view <PR> --json headRefOid` 로 PR head 를 읽는다.
//   로컬 HEAD 와 다르면 보내지 않고 2 로 끝난다. push 하지 않았거나 PR 이 앞서 있다는 뜻이다. 두 SHA 를 함께 알린다.
//   gh 조회가 실패하면 로컬 HEAD 를 쓰고 stderr 에 경고 한 줄을 낸다. --body 를 함께 주면 둘째 줄부터 붙인다(HOLD 이유 같은 덧붙임).
// --subject: 없으면 본문 첫 줄이다.
// Orca 응답이 진행 메모(passive)면 보내지 못한 것으로 보고 4 로 끝난다. 메일로 갔다는 근거는 응답의 메시지 ID 다.
// 종료: 0 보냈다(`REPORTED <메시지 id>`), 2 사용법 오류나 send 실패, 4 진행 메모로만 남았다(`PASSIVE`).
// ORCA 환경 변수로 orca 실행 파일을 바꾼다.

import { objectOr } from '../core/json.ts'
import { readFileSync } from 'node:fs'
import { parseArgs } from 'node:util'
import { expandArgs } from '../lib/args.ts'
import { ghJson } from '../lib/gh.ts'
import { orcaBin, withFull } from '../lib/orca.ts'
import { run } from '../lib/proc.ts'
import { short } from '../lib/output.ts'
import { prepareFixRelease } from '../lib/fix-hold.ts'

const USAGE = [
  '사용법: orch worker report --from <터미널> --task-id <Task> --dispatch-id <Dispatch>',
  '                           (--ready <PR> [--head <SHA>] [--body <덧붙임>] | --body <본문> | --body-file <파일>) [--subject <제목>]',
  '준비됨은 merge_ready 로, 검증 요청은 question 으로 보내 코디네이터를 깨운다.',
  '--ready 는 첫 줄을 `준비됨 #<PR>, head <SHA>` 로 만든다. --head 가 없으면 PR head 를 읽는다.',
  '로컬 HEAD 와 다르면 보내지 않고 2 로 끝난다. PR head 를 읽지 못하면 로컬 HEAD 를 쓰고 경고한다.',
  '0 REPORTED 면 턴을 끝낸다. 4 PASSIVE 면 메일로 가지 않은 것이라 orch worker ask 로 같은 내용을 묻는다. 2 면 오류 안내를 따른다.',
].join('\n')

const SHA = /^[0-9a-f]{40}$/i

type Json = Record<string, unknown>

function err(line: string): void {
  process.stderr.write(`${line}\n`)
}

// 출력의 마지막 JSON 객체의 result(없으면 객체 자체)
function load(text: string): Json {
  for (const candidate of [text, ...text.split('\n').reverse()]) {
    try {
      const found = objectOr(JSON.parse(candidate), null)
      if (found) return objectOr('result' in found ? found.result : found, null) ?? {}
    } catch {
      // 다음 줄을 본다
    }
  }
  return {}
}

// 진행 메모로만 남았는가. Orca 는 recordedOnTask 와 「NOT delivered as mail」 안내를 낸다
function isPassive(output: string): boolean {
  const result = load(output)
  return 'recordedOnTask' in result || /NOT delivered as mail|passive progress note/i.test(output)
}

function sentIdOf(output: string): string {
  const result = load(output)
  return String(objectOr(result.message, null)?.id || result.messageId || result.id || '').trim()
}

// --head 를 생략했을 때의 보고 SHA. 캐시를 쓰지 않는다. gate 가 본 head 와 어긋난 값을 보내면 안 된다.
function resolveReadyHead(pr: string): { head: string } | { error: string } {
  const rev = run(['git', 'rev-parse', 'HEAD'])
  const local = rev.stdout.trim()
  if (rev.code !== 0 || !SHA.test(local)) return { error: 'worker-report: HEAD 를 읽지 못했다. --head 로 준다' }
  const got = ghJson<{ headRefOid?: unknown }>(['pr', 'view', pr, '--json', 'headRefOid'], { cache: false })
  const remote = got.ok && typeof got.data.headRefOid === 'string' ? got.data.headRefOid.trim() : ''
  if (!got.ok || !SHA.test(remote)) {
    err('worker-report: PR head 를 읽지 못해 로컬 HEAD 를 쓴다')
    return { head: local }
  }
  if (remote.toLowerCase() !== local.toLowerCase()) {
    return { error: `worker-report: PR #${pr} 의 head ${remote.toLowerCase()} 와 로컬 HEAD ${local.toLowerCase()} 가 다르다. push 하지 않았거나 PR 이 앞서 있다` }
  }
  return { head: remote }
}

function main(argv: string[]): number {
  let values
  try {
    const spec = {
      from: { type: 'string' },
      'task-id': { type: 'string' },
      'dispatch-id': { type: 'string' },
      ready: { type: 'string' },
      head: { type: 'string' },
      body: { type: 'string', default: '' },
      'body-file': { type: 'string', default: '' },
      subject: { type: 'string', default: '' },
      help: { type: 'boolean', short: 'h' },
    } as const
    values = parseArgs({ args: expandArgs(argv, spec, ['from', 'task-id', 'dispatch-id', 'ready', 'head', 'body', 'body-file', 'subject']), options: spec }).values
  } catch (e) {
    err(`${USAGE}\nworker-report: ${(e as Error).message}`)
    return 2
  }
  if (values.help) {
    process.stdout.write(`${USAGE}\n`)
    return 0
  }
  // 환경 변수로 채우지 않는다. 터미널 핸들이 창과 어긋나면 잘못된 값으로 보낸다.
  const missing = (['from', 'task-id', 'dispatch-id'] as const).filter((name) => !values[name])
  if (missing.length > 0) {
    err(`${USAGE}\nworker-report: ${missing.map((name) => `--${name}`).join(', ')} 가 필요하다. dispatch 머리말의 값을 쓴다`)
    return 2
  }
  let body = values.body as string
  const bodyFile = values['body-file'] as string
  if (bodyFile) {
    if (body) {
      err(`${USAGE}\nworker-report: --body 와 --body-file 은 함께 줄 수 없다`)
      return 2
    }
    try {
      body = readFileSync(bodyFile, 'utf8').replace(/\r?\n$/, '')
    } catch {
      err(`worker-report: --body-file 을 읽을 수 없다: ${bodyFile}`)
      return 2
    }
  }
  let releaseFix: (() => void) | undefined
  if (values.ready !== undefined) {
    if (!/^[1-9][0-9]*$/.test(values.ready)) {
      err(`worker-report: --ready 는 PR 번호다: ${values.ready}`)
      return 2
    }
    let head = values.head
    if (head === undefined) {
      const resolved = resolveReadyHead(values.ready)
      if ('error' in resolved) {
        err(resolved.error)
        return 2
      }
      head = resolved.head
    }
    if (!SHA.test(head)) {
      err(`worker-report: head 는 40자리 SHA 다: ${head}`)
      return 2
    }
    const readyHead = head.toLowerCase()
    try { releaseFix = prepareFixRelease(process.cwd(), values.ready, values['dispatch-id']!, readyHead) }
    catch (e) { err(`worker-report: 수정 요청 보류를 확인하지 못했다: ${(e as Error).message}`) }
    body = [`준비됨 #${values.ready}, head ${readyHead}`, body].filter(Boolean).join('\n')
  } else if (values.head !== undefined) {
    err(`${USAGE}\nworker-report: --head 는 --ready 와 함께 준다`)
    return 2
  }
  if (!body.trim()) {
    err(`${USAGE}\nworker-report: --ready, --body, --body-file 중 하나가 필요하다`)
    return 2
  }
  const subject = (values.subject as string) || body.split(/\r?\n/)[0].trim()
  const type = values.ready !== undefined ? 'merge_ready' : 'question'
  const sent = run([orcaBin(), ...withFull(['orchestration', 'send', '--from', values.from!, '--type', type, '--subject', subject,
    '--body', body, '--task-id', values['task-id']!, '--dispatch-id', values['dispatch-id']!, '--json'])])
  const output = `${sent.stdout}${sent.stderr}`
  if (sent.code !== 0) {
    err(output.trim())
    err('worker-report: send 가 실패했다')
    return 2
  }
  if (isPassive(output)) {
    process.stdout.write(short() ? 'PASSIVE\n' : `PASSIVE\n${output}\n`)
    err('worker-report: Orca 가 진행 메모로만 남겨 코디네이터에게 가지 않았다. orch worker ask 로 같은 내용을 묻는다')
    return 4
  }
  const id = sentIdOf(output)
  if (!id) {
    process.stdout.write(short() ? 'PASSIVE\n' : `PASSIVE\n${output}\n`)
    err('worker-report: 응답에 메시지 ID 가 없어 메일로 갔는지 알 수 없다. orch worker ask 로 같은 내용을 묻는다')
    return 4
  }
  try { releaseFix?.() }
  catch (e) { err(`worker-report: 준비 보고는 보냈지만 수정 요청 보류를 풀지 못했다: ${(e as Error).message}`) }
  process.stdout.write(short() ? `REPORTED ${id}\n` : `REPORTED ${id}\n${output}\n`)
  return 0
}

process.exitCode = main(process.argv.slice(2))
