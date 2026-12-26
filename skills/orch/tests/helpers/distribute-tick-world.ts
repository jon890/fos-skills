// 상주 루프의 분배 테스트가 두 인스턴스의 GitHub 상태, 메모리 git, 가짜 Orca 우편함을 공유하며 틱을 직접 부른다.
// 스펙: docs/features/orch/instance-distribution/spec.md 의 REQ1~REQ8, REQ18. 다른 맥에 실제로 접속하지 않는다. 시각은 틱마다 넣는다.
// 테스트가 늘어 한 파일이 1분을 넘자, 실행기가 묶음을 동시에 돌리도록 파일을 나누며 이 파일로 뺐다.

import assert from "node:assert/strict"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { after } from "node:test"
import { fileURLToPath } from "node:url"
import { MemoryGit } from "../../../../modules/testkit/git-memory.ts"
import { distributeTick, relaySyncTick, rememberNote, reserveInstance } from "../../scripts/lib/distribution/distribute.ts"
import { withLocker } from "../../scripts/lib/flock.ts"
import { withPidTable } from "../../scripts/lib/process.ts"
import { claimMarker, issuesState, ISSUE, KEY } from "./claims-data.ts"
import { A, B, asMac, script, type OrcaAnswer } from "./handoff-world.ts"
import { fakeOrca } from "./handoff-fake-orca.ts"
import { memoryLock } from "./heavy-slot-world.ts"

export { A, B }
const HANDOFF = fileURLToPath(new URL("../../scripts/board/board-handoff.ts", import.meta.url))
const STATUS = fileURLToPath(new URL("../../scripts/distribute/distribute-status.ts", import.meta.url))
export const SLUG = "jon890/fos-skills"
const REMOTE = `git@github.com:${SLUG}.git`
export const MIN = 60_000
// 인계 기록의 시각은 실제 시계로 적힌다. 틱에 넣는 시각을 지금 기준으로 둬 둘이 어긋나지 않게 한다
export const T0 = Date.now()
export const FOLDER = "docs/features/a"

const roots: string[] = []
after(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true })
})

export type Mac = {
  repo: string
  board: string
  env: NodeJS.ProcessEnv
  machine: string
  machineConfig: string
  git: MemoryGit
  orca: Map<string, OrcaAnswer>
  lock: ReturnType<typeof memoryLock>["lock"]
}
export type World = { root: string; a: Mac; b: Mac; gh: string; box: string }
export type Wait = Record<string, unknown> & { id: string; item?: string; distributeNote?: string }
export type Tick = { notices: Array<{ kind: string; text: string }>; log: string[] }

// 맥 A 는 분배를 켰고 맥 B(상한 2)를 후보로 둔다. 맥 B 는 받기만 한다. 보드 항목 feat-a 는 이슈 7 을 맥 A 가 맡았고 브랜치가 없다
export function world(): World {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "distribute-")))
  roots.push(root)
  const git = new MemoryGit()
  const bare = join(root, "origin.git")
  assert.equal(git.run(["init", "-q", "--bare", bare]).code, 0)
  git.route(REMOTE, bare)
  const gh = join(root, "gh-state.json")
  writeFileSync(
    gh,
    JSON.stringify(
      issuesState(
        { [KEY]: { title: "두 맥 인계", state: "open", comments: [{ id: 1, ...claimMarker("jon890", A) }] } },
        { repos: { [SLUG]: { visibility: "public", owner: "jon890", default_branch: "main" } }, files: {} },
      ),
    ),
  )
  const box = join(root, "box.json")
  writeFileSync(box, JSON.stringify({ next: 1, messages: [] }))
  const orcaBin = join(root, "orca")
  const orca = new Map<string, OrcaAnswer>([[orcaBin, (args, env) => ({ ...fakeOrca(args, env), timedOut: false })]])
  const lock = memoryLock().lock
  writeFileSync(join(root, "words.txt"), "secretword\n")
  const mac = (self: typeof A, peer: typeof A, name: string): Mac => {
    const repo = join(root, name)
    assert.equal(git.run(["init", "-q", repo]).code, 0)
    assert.equal(git.run(["remote", "add", "origin", REMOTE], { cwd: repo }).code, 0)
    mkdirSync(join(repo, ".orch"))
    writeFileSync(join(repo, ".orch", "peer-boundary.json"), JSON.stringify({ version: 1, peers: [{ id: peer.id, environment: peer.environment, coordinator: peer.coordinator }] }))
    const policy = join(root, `${name}-policy.json`)
    writeFileSync(
      policy,
      JSON.stringify({
        version: 1,
        role: "personal",
        owner: "jon890",
        self: { id: self.id, name: self.name },
        peers: [{ id: peer.id, names: [peer.environment], addresses: ["100.64.0.9"] }],
        repos: [{ repo: SLUG, peer: peer.id, coordinators: [peer.coordinator] }],
      }),
    )
    const board = join(repo, ".orch", "board.json")
    writeFileSync(board, JSON.stringify({ items: [] }))
    const machine = join(root, `${name}-machine`)
    const machineConfig = join(root, `${name}-machine.json`)
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      GH: join(root, "no-gh"),
      ORCA: orcaBin,
      GITHUB_ISSUES_STATE: gh,
      FAKE_ORCA_BOX: box,
      FAKE_ORCA_ENV: self.environment,
      FAKE_ORCA_SELF: self.coordinator,
      FAKE_ORCA_DEVICE: self.device,
      ORCH_MULTI_MAC_POLICY: policy,
      ORCH_OUTPUT: "short",
      ORCH_PRIVATE_WORDS: join(root, "words.txt"),
      ORCH_GH_CACHE: "0",
      ORCH_MACHINE_DIR: machine,
      ORCH_MACHINE_CONFIG: machineConfig,
      CLAUDECODE: "1",
    }
    for (const key of ["ORCA_TERMINAL_HANDLE", "ORCH_DIR", "GITHUB_ISSUES_LOGIN", "FAKE_ORCA_FAIL", "GIT_DIR", "ORCH_SESSION_CWD"]) delete env[key]
    return { repo, board, env, machine, machineConfig, git, orca, lock }
  }
  const a = mac(A, B, "mac-a")
  const b = mac(B, A, "mac-b")
  gitA({ root, a, b, gh, box }, a.repo, "commit", "-q", "--allow-empty", "-m", "init")
  gitA({ root, a, b, gh, box }, a.repo, "push", "-q", "origin", "HEAD:refs/heads/main")
  writeFileSync(join(a.repo, ".orch", "config.json"), JSON.stringify({ distribute: { enabled: true } }))
  writeFileSync(a.machineConfig, JSON.stringify({ distribute: { instances: [{ id: B.id }] } }))
  writeFileSync(a.board, JSON.stringify({ items: [{ id: "feat-a", title: "두 맥 인계", status: "wait", issue: ISSUE, claim: "맡음: jon890 / 개인 맥" }] }))
  return { root, a, b, gh, box }
}

export function gitA(w: World, cwd: string, ...args: string[]): string {
  const done = w.a.git.run(args, { cwd })
  assert.equal(done.code, 0, `git ${args.join(" ")}: ${done.stderr}`)
  return done.stdout.trim()
}

function withLocks<T>(mac: Mac, action: () => T): T {
  return withLocker(mac.lock, () =>
    withPidTable(
      {
        signal(pid, sig) {
          if (pid !== process.pid || sig !== 0) throw Object.assign(new Error(`가짜 프로세스 표에 PID ${pid}의 신호 ${sig}가 없다`), { code: "ESRCH" })
        },
      },
      action,
    ),
  )
}

export function onMac<T>(mac: Mac, action: () => T | Promise<T>, extra: NodeJS.ProcessEnv = {}): Promise<T> {
  return withLocks(mac, () => asMac(mac, mac, action, extra))
}

export const handoff = (mac: Mac, ...args: string[]) => withLocks(mac, () => script(mac, mac, HANDOFF, [...args, "--repo", mac.repo, "--board", mac.board]))
export const status = (mac: Mac, ...args: string[]) => withLocks(mac, () => script(mac, mac, STATUS, args))

export function reserve(mac: Mac, key: string, item: string, max: number) {
  return onMac(mac, () => reserveInstance([{ id: B.id, max }], key, item, T0))
}

export function tick(mac: Mac, minutes: number, extra: NodeJS.ProcessEnv = {}): Promise<Tick> {
  return onMac(
    mac,
    async () => {
      const deps = { now: () => T0 + minutes * MIN }
      const log: string[] = []
      const collect = (line: string) => {
        log.push(line)
      }
      const relay = await relaySyncTick(mac.repo, "run_main", deps, collect)
      const distribute = await distributeTick(mac.repo, "run_main", deps, collect)
      // 분배 단계처럼 알림이 주 Run 에 간 뒤 적는다
      for (const { memo, text } of distribute) if (memo) rememberNote(mac.repo, memo, text)
      return { notices: [...relay, ...distribute], log }
    },
    extra,
  )
}

export const waitFile = (mac: Mac) => join(mac.repo, ".orch", "queue", "launch-wait.json")
export const waits = (mac: Mac): Wait[] => (existsSync(waitFile(mac)) ? JSON.parse(readFileSync(waitFile(mac), "utf8")) : [])

// 대기 목록에 새 띄우기를 minutes 분에 등록한 것처럼 넣는다
export function enqueue(mac: Mac, id: string, item: string | undefined, minutes = 0, extra: Record<string, unknown> = {}): void {
  mkdirSync(join(mac.repo, ".orch", "queue"), { recursive: true })
  const row = {
    id,
    command: "launch",
    spec: join(mac.repo, `${id}.md`),
    args: ["--spec", `${id}.md`],
    cwd: mac.repo,
    registeredAt: T0 + minutes * MIN,
    notifiedAt: null,
    ...(item ? { item } : {}),
    ...extra,
  }
  writeFileSync(waitFile(mac), JSON.stringify([...waits(mac), row]))
}

export const items = (mac: Mac) => JSON.parse(readFileSync(mac.board, "utf8")).items as Array<Record<string, unknown>>
export const setItems = (mac: Mac, rows: Array<Record<string, unknown>>) => writeFileSync(mac.board, JSON.stringify({ items: rows }))
export const box = (w: World) => JSON.parse(readFileSync(w.box, "utf8")).messages as Array<{ id: string; to: string; subject: string; body: string }>

export const ghState = (w: World) =>
  JSON.parse(readFileSync(w.gh, "utf8")) as { issues: Record<string, { title: string; state?: string; body?: string; comments: Array<{ body: string }> }>; calls: string[] }

export const patchGh = (w: World, edit: (state: ReturnType<typeof ghState>) => void) => {
  const state = ghState(w)
  edit(state)
  writeFileSync(w.gh, JSON.stringify(state))
}

export const ledger = (mac: Mac) => {
  try {
    return JSON.parse(readFileSync(join(mac.machine, "distribute", "ledger.json"), "utf8")).rows as Array<Record<string, unknown>>
  } catch {
    return []
  }
}

export const kinds = (t: Tick) => t.notices.map((n) => n.kind)
export const syncB = (w: World) => handoff(w.b, "--sync", "--run", "run_b")
