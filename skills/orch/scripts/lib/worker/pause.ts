// 일시 중지한 worker 의 표시다. `orch worker pause` 가 쓰고 `orch worker unpause` 가 지운다(worker/pause-worker.ts).
// 표시는 <머신 폴더>/worker-pauses/<dispatch id 의 SHA-256>.json 의 { dispatch, run, repo, reason, at, ended? } 이다.
// repo 는 그 worker 를 띄운 기록이 있는 저장소이고, 부른 저장소에 기록이 없으면 worker 워크트리의 저장소다. 모르면 빈 글이다.
// 같은 머신의 다른 저장소에서 멈춰도 그 worker 를 보는 루프가 같은 표시를 읽는다.
//
// --hold 와 다른 점: --hold 는 다음 메시지를 전달하면 풀린다(worker/send-to-worker.ts). 일시 중지는 무엇을 보내도 남고 unpause 로만 풀린다.
// 중지 지시 뒤에 코디네이터가 한마디를 더 보내고 나서 루프가 멈춘 worker 를 다시 움직였다(2026-12-19).
//
// 표시가 있는 동안 루프가 하지 않는 일: 「다음 단계를 이어서 하라」 와 WORKER-IDLE idle(loop/steps/movement.ts), 「계속 진행해」 와 idle 멈춤(loop/steps/stalls.ts),
// 일찍 온 완료 보고를 worker 에게 되돌리기(loop/completion-watch.ts). 끝난 프로세스, 사용 한도, CI, 충돌, 머지 알림은 그대로다.
//
// 표시는 dispatch 하나의 것이다. 후속 지시나 다시 띄우기로 생긴 새 dispatch 는 물려받지 않는다. 새로 맡긴 일이라 움직이는 것이 맞다.
// dispatch 가 끝나거나 해제되면 repo 의 루프가 완료 보고를 확인한 뒤 지운다(dropEndedPauses. loop/steps/reports.ts).
//   - 다른 저장소의 루프는 같은 Run 을 봐도 지우지 않는다. 먼저 지우면 repo 의 루프가 일찍 온 완료 보고를 worker 에게 되돌려 멈춘 일이 다시 움직인다.
//   - 끝난 것을 처음 본 틱은 ended 만 적고 다음 틱에 지운다. 완료 보고를 worker 목록보다 먼저 읽어, 그 사이에 끝난 dispatch 의 보고는 다음 틱이 처리한다.

import { createHash, randomUUID } from 'node:crypto'
import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { objectOr } from '../../core/json.ts'
import { openRows } from '../../core/movement.ts'
import type { Json } from '../../core/movement.ts'
import { real } from '../fs.ts'
import { mainCheckout } from '../git.ts'
import { machineDir } from '../machine/machine.ts'

export type Pause = { dispatch: string; run: string; repo: string; reason: string; at: string; ended?: true }

const pauseDir = (): string => join(machineDir(), 'worker-pauses')
const pauseFile = (dispatch: string): string => join(pauseDir(), `${createHash('sha256').update(dispatch).digest('hex')}.json`)

// 없거나 깨진 파일은 표시가 없는 것으로 본다
function readFile(file: string): Pause | null {
  try {
    const { dispatch, run, repo, reason, at, ended } = objectOr(JSON.parse(readFileSync(file, 'utf8')))
    if (typeof dispatch !== 'string' || typeof reason !== 'string' || !reason) return null
    return { dispatch, run: String(run ?? ''), repo: String(repo ?? ''), reason, at: String(at ?? ''), ...(ended === true ? { ended } : {}) }
  } catch {
    return null
  }
}

export function readPause(dispatch: string): Pause | null {
  return readFile(pauseFile(dispatch))
}

// 루프와 상태 출력이 「기다리는 이유」 로 쓰는 글. 일시 중지가 아니면 null
export function pauseReason(dispatch: string): string | null {
  const pause = readPause(dispatch)
  return pause && `일시 중지: ${pause.reason}`
}

export function writePause(pause: Pause): void {
  const file = pauseFile(pause.dispatch)
  mkdirSync(pauseDir(), { recursive: true })
  const temporary = `${file}.${randomUUID()}.tmp`
  try {
    writeFileSync(temporary, `${JSON.stringify(pause)}\n`, { mode: 0o600 })
    renameSync(temporary, file)
  } finally {
    rmSync(temporary, { force: true })
  }
}

export function clearPause(dispatch: string): void {
  rmSync(pauseFile(dispatch), { force: true })
}

// 그 Run 과 저장소의 표시 가운데 열린 dispatch 의 것이 아닌 것을 정리한다. rows 는 그 Run 의 worker 목록 전부다. 완료 보고 확인이 성공한 틱에만 부른다
export function dropEndedPauses(repo: string, run: string, rows: Json[]): void {
  let names: string[]
  try {
    names = readdirSync(pauseDir()).filter((name) => name.endsWith('.json'))
  } catch {
    return
  }
  const own = real(mainCheckout(repo))
  const open = new Set(openRows(rows).map((row) => String(row.dispatchId)))
  for (const name of names) {
    const pause = readFile(join(pauseDir(), name))
    if (!pause || pause.run !== run || open.has(pause.dispatch) || (pause.repo && real(pause.repo) !== own)) continue
    if (pause.ended) clearPause(pause.dispatch)
    else writePause({ ...pause, ended: true })
  }
}
