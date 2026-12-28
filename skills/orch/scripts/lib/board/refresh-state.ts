import { createHash, randomUUID } from "node:crypto"
import { existsSync, realpathSync, readFileSync, mkdirSync, readdirSync, unlinkSync } from "node:fs"
import { join } from "node:path"
import { writeFileAtomic } from "../../../../../modules/kit/atomic-write.ts"
import { issueKey } from "../../core/issue-text.ts"
import { machineDir } from "../machine/machine.ts"
import { noticeOutcome } from "../coordinator/notice-transport.ts"
import { orcaJson } from "../orca.ts"
import { loadRepoConfig, repoConfigPath, allowedPeers, loadMachinePolicy } from "../distribution/multi-mac-policy.ts"
import { readRecords, recordedAtOf, type Peer } from "../distribution/handoff-records.ts"
import { deliverNotice } from "../coordinator/run-notice.ts"
import { parseState, type State, type Finding } from "./refresh-state.schema.ts"
import { HOUR } from "../github/refresh-budget.ts"
import { keyPath, livePath } from "../folder-paths.ts"

export const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex")

// board 를 구한 뒤 보드가 있는 저장소의 작업 폴더를 옮겼을 수 있어 지금 이름으로 바꿔 연다
export function refreshStore(board: string, repo: string, base = machineDir()) {
  const shared = join(base, "board-refresh", hash(keyPath(realpathSync(livePath(board)))))
  const dir = join(shared, hash(realpathSync(repo)))
  const lock = join(shared, "round.lock")
  const file = join(dir, "state.json")
  const read = () => parseState(existsSync(file) ? readFileSync(file, "utf8") : undefined)
  const init = () => mkdirSync(dir, { recursive: true, mode: 0o700 })
  const save = (state: State) => writeFileAtomic(file, JSON.stringify(state), { mode: 0o600 })
  const requests = () =>
    existsSync(dir)
      ? readdirSync(dir)
          .filter((name) => name.startsWith("issue-") && name.endsWith(".json"))
          .map((name) => ({ file: join(dir, name), key: JSON.parse(readFileSync(join(dir, name), "utf8")) as string }))
      : []
  return { dir, lock, read, init, save, requests }
}

// 머지 마무리는 회차 잠금을 기다리지 않는다. 읽기 시작한 파일만 지워 나중에 들어온 예약은 남긴다.
export function requestIssueCheck(board: string, url: unknown, repo: string) {
  const key = issueKey(url)
  if (!key) return
  const store = refreshStore(board, repo)
  store.init()
  writeFileAtomic(join(store.dir, "issue-" + randomUUID() + ".json"), JSON.stringify(key), { mode: 0o600 })
}

export function consumeRequests(requests: { file: string; key: string }[], state: State) {
  for (const { file, key } of requests) if (state.results[key]?.status === "ok" || !state.results[key]) unlinkSync(file)
}

export function due(state: State, now: number) {
  return state.auto === undefined || now - state.auto >= HOUR
}

// 사용자에게 물을 수 있는 후보와 뺄 후보를 나눈다. 근거를 모두 한 시간 안에 확인한 후보만 묻는다
export function questions(state: State, now: number) {
  const results = { ...state.results, ...state.tasks }
  const current = (at?: number) => now - (at ?? 0) < HOUR
  const known = (key: string) => ["ok", "unsupported"].includes(results[key]?.status) && current(results[key].at)
  const askable = (c: Finding) => current(c.at) && (c.keys ?? [c.key]).every(known)
  return {
    ask: state.candidates.filter(askable),
    held: state.candidates.filter((c) => !askable(c)),
    missed: Object.entries(results).filter(([, r]) => r.status === "failed" || r.status === "deferred"),
  }
}

// 보드의 표시 글이나 원격 본문에서 수신 주소를 가져오지 않는다. 마지막 인계와 현재 등록이 모두 맞아야 한다.
export function recipient(repo: string, key: string): Peer | undefined {
  const latest = readRecords(repo)
    .filter((r) => issueKey(r.issue) === key)
    .sort((a, b) => recordedAtOf(b) - recordedAtOf(a))[0]
  if (latest?.role !== "send" || latest.state !== "done" || latest.pullSettledAt) return
  return peerById(repo, key.split("#")[0], latest.peer.id)
}

// 이 저장소에 등록했고 머신 정책도 허락한 상대
export function peerById(repo: string, slug: string, id: string): Peer | undefined {
  const policy = loadMachinePolicy()
  const config = loadRepoConfig(repoConfigPath(repo))
  if (!config.ok || !policy.ok || !allowedPeers(policy.value, slug).includes(id)) return
  return config.value.peers.find((p) => p.id === id)
}

// 다른 인스턴스의 코디네이터에게 완료 근거가 있는 이슈를 알린다
export function tellPeer(peer: Peer, keys: string[]) {
  return noticeOutcome(
    orcaJson<Record<string, unknown>>([
      "orchestration",
      "send",
      "--on",
      peer.environment,
      "--to",
      peer.coordinator,
      "--subject",
      "보드 이슈 완료 후보",
      "--body",
      keys.map((key) => key + " 완료 근거를 다음 보드 새로 고침에서 확인한다.").join("\n"),
    ]),
  )
}

const receiver = (c: Finding, run: string | null) => (c.peer ? "peer:" + c.peer : run)
const deliveryKey = (to: string, c: Finding) => hash([to, c.key, c.revision])

// 더 알릴 것이 없는 후보다. 받을 쪽이 없으면 이미 적어 둔 후보인지만 본다
export function settled(state: State, c: Finding, run: string | null) {
  const to = receiver(c, run)
  if (!to) return state.candidates.some((old) => old.key === c.key && old.revision === c.revision)
  const sent = state.delivery[deliveryKey(to, c)]
  return !!sent && sent.status !== "failed"
}

// 이번에 다 읽지 못한 대상에 근거를 둔 이전 후보다. 연결이 남아 있는데 판정을 다시 하지 못했으므로 지우지 않는다
export function unread(old: Finding[], next: Finding[], linked: (key: string) => boolean, trusted: (key: string) => boolean) {
  return old.filter((c) => {
    const keys = c.keys ?? [c.key]
    return !next.some((n) => n.key === c.key && n.revision === c.revision) && keys.every(linked) && !keys.every(trusted)
  })
}

// 이 후보의 알림이 받을 쪽에 도착했는가. 받을 쪽이 없거나 도착을 모르면 거짓이다
export function announced(state: State, c: Finding, run: string | null): boolean {
  const to = receiver(c, run)
  return !!to && state.delivery[deliveryKey(to, c)]?.status === "sent"
}

// again 을 주면 도착을 모르는 닫기 대상의 알림을 다시 보낸다. 닫기는 되돌리기 전까지 일이 사라지므로 중복 알림보다 빠진 알림을 막는다.
// kept 는 근거를 다시 읽지 못해 남긴 후보다. 목록에만 두고 새로 알리지 않는다
export function publish(state: State, candidates: Finding[], run: string | null, save: () => void, send = deliverNotice, peers = new Map<string, Peer>(), kept: Finding[] = [], again = false) {
  state.candidates = [...candidates, ...kept]
  const groups = new Map<string, Finding[]>()
  for (const c of candidates) {
    const to = receiver(c, run)
    if (to) groups.set(to, [...(groups.get(to) ?? []), c])
  }
  if (!groups.size) save()
  for (const [to, rows] of groups) {
    const fresh = new Map(rows.map((c) => [deliveryKey(to, c), c]))
    for (const [key, c] of fresh) {
      const old = state.delivery[key]
      const resend = old?.status === "failed" || (again && c.closable && old?.status === "unknown")
      if (old && !resend) fresh.delete(key)
      else state.delivery[key] = { status: "unknown" }
    }
    save()
    if (!fresh.size) continue
    const peer = peers.get(to)
    const sent = peer
      ? tellPeer(
          peer,
          [...fresh.values()].map((c) => c.key),
        )
      : send(to, "BOARD-REFRESH", "새 보드 후보 " + fresh.size + "건. orch board refresh --show 로 근거를 확인한다. 사용자에게 바로 묻지 않는다.")
    for (const key of fresh.keys()) state.delivery[key] = sent.ok ? { status: "sent", receipt: sent.id } : { status: sent.unconfirmed ? "unknown" : "failed" }
    save()
  }
}
