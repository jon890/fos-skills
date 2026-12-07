// 이 저장소의 코디네이터 터미널이 바뀌었다는 것을 진행 중인 기능이 걸린 상대 인스턴스에게 알린다.
// 설계: docs/features/instance-distribution/design.md 「홈서버 코디네이터」 의 주소 변경. 사람 없는 인스턴스에서는 이것이 「다시 떴다」 는 알림이다(스펙 REQ16).
//
// 부르는 곳: 루프를 띄운 `orch loop start`(loop/lifecycle.ts 의 launch. 터미널이 바뀌어 다시 띄운 것도 여기를 지난다)와
//   상주 루프의 분배 단계(lib/distribute.ts 의 distributeTick). 틱은 앞에서 보내지 못한 상대에게만 다시 보낸다.
//   둘 다 코디네이터 Claude 세션의 환경(CLAUDECODE, ORCA_TERMINAL_HANDLE)을 물려받은 프로세스라 경계 래퍼를 통과한다.
// 알릴 상대: 저장소 경계 설정에 등록한 상대 가운데
//   받은 쪽  받은 인계 기록의 상대. 그 이슈가 닫혔거나 그 상대로 다시 보낸(되돌린) 기록이 있으면 뺀다. 받은 기록은 회신 직후 끝난 것으로 보므로 기록 상태로는 정하지 않는다
//   보낸 쪽  넘김 장부에서 이 저장소의 끝나지 않은 줄의 인스턴스
// 기억: <state>/address-notice.json = { terminal: 마지막으로 알린 코디네이터 터미널, pending: 아직 보내지 못한 상대 id }
//   터미널이 기억한 값과 같으면 상대를 다시 정하지 않고 pending 만 본다. 그래서 GitHub 조회는 터미널이 바뀔 때 한 번이다.
// 메시지 꼴은 lib/handoff-records.ts 의 formatAddress 가, 받는 쪽 처리는 board/board-handoff.ts 의 --sync 가 소유한다.
// 돌려주는 줄: ADDRESS-NOTICE <상대 id> <터미널>, ADDRESS-NOTICE-FAIL <상대 id> <이유>

import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { openRows, readLedger } from './handoff-ledger.ts'
import { formatAddress, readRecords, recordedAtOf } from './handoff-records.ts'
import { repoKey } from './issues.ts'
import { loadMachinePolicy, loadRepoConfig, repoConfigPath } from './multi-mac-policy.ts'
import { orcaJson } from './orca.ts'
import { ensure, pathOf } from './paths.ts'

type Memo = { terminal?: string; pending?: string[] }

function memoFile(repo: string): string {
  return join(pathOf('state', repo), 'address-notice.json')
}

function readMemo(repo: string): Memo {
  try {
    const data = JSON.parse(readFileSync(memoFile(repo), 'utf8')) as Memo
    return data && typeof data === 'object' ? data : {}
  } catch {
    return {}
  }
}

// 진행 중인 기능이 걸린 상대 id. closed 는 이슈가 닫혔는지(모르면 null)다
export function addressTargets(repo: string, registered: string[], closed: (issue: string) => boolean | null): string[] {
  const records = readRecords(repo)
  const out = new Set<string>()
  for (const got of records) {
    if (got.role !== 'receive') continue
    const sentBack = records.some((r) => r.role === 'send' && r.state !== 'preparing' && r.issue === got.issue && r.peer.id === got.peer.id && recordedAtOf(r) > recordedAtOf(got))
    if (!sentBack && closed(got.issue) !== true) out.add(got.peer.id)
  }
  const key = repoKey(repo)
  for (const row of openRows(readLedger())) if (row.repo === key) out.add(row.instance)
  return [...out].filter((id) => registered.includes(id))
}

export function notifyAddress(repo: string, terminal: string | undefined, closed: (issue: string) => boolean | null): string[] {
  if (!terminal || !/^term_[\w-]+$/.test(terminal)) return []
  const config = loadRepoConfig(repoConfigPath(repo))
  const policy = loadMachinePolicy()
  if (!config.ok || !policy.ok || !policy.value.self) return []
  const memo = readMemo(repo)
  const fresh = memo.terminal !== terminal
  if (!fresh && (memo.pending ?? []).length === 0) return []
  const targets = fresh ? addressTargets(repo, config.value.peers.map((p) => p.id), closed) : memo.pending ?? []
  const lines: string[] = []
  const pending: string[] = []
  for (const id of targets) {
    const peer = config.value.peers.find((p) => p.id === id)
    if (!peer) continue
    const { subject, body } = formatAddress({ from: policy.value.self.id, to: peer.id, coordinator: terminal })
    const done = orcaJson(['orchestration', 'send', '--on', peer.environment, '--to', peer.coordinator, '--subject', subject, '--body', body])
    if (done.ok) lines.push(`ADDRESS-NOTICE ${peer.id} ${terminal}`)
    else {
      pending.push(id)
      lines.push(`ADDRESS-NOTICE-FAIL ${peer.id} ${done.error.replace(/\s*\n\s*/g, ' ').slice(0, 300)}`)
    }
  }
  ensure('state', repo)
  writeFileSync(memoFile(repo), JSON.stringify({ terminal, pending }) + '\n')
  return lines
}
