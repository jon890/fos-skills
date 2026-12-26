// 맥 사이 인계 테스트(handoff-*.spec.ts)가 함께 쓰는 준비 도구다. 두 맥의 저장소, GitHub 메모리 모델, 가짜 orca 로 board-handoff.ts 를 부른다.
// 프로세스를 띄우지 않는다(사용자 결정 2026-12-14). 맥마다 환경 변수와 작업 폴더를 바꿔 끼운 채 명령의 main 을 이 프로세스에서 부른다.
//   git    git 메모리 가짜(modules/testkit/git-memory.ts). 두 저장소의 origin 은 git@github.com:jon890/fos-skills.git 이고, 가짜가 같은 bare 저장소로 연결한다
//          작업 파일은 임시 폴더의 실제 파일이다. 끼우는 자리는 docs/features/repo/git-memory-fake/design.md 다
//   GitHub 상태 파일의 메모리 모델(GITHUB_ISSUES_STATE, tests/fixtures/issues-github.ts)
//   orca   ORCA 경로를 부르면 handoff-fake-orca.ts 의 fakeOrca 가 답한다. 두 맥이 우편함 파일을 함께 쓴다
// 테스트가 46개로 늘어 한 파일이 4분 가까이 걸리자 파일을 나누며 이 파일로 뺐다.

import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { after } from "node:test"
import { fileURLToPath } from "node:url"
import { withGitExec } from "../../../../modules/kit/git-exec.ts"
import { MemoryGit } from "../../../../modules/testkit/git-memory.ts"
import { notifyAddress as addressNotice } from "../../scripts/lib/distribution/address-notice.ts"
import { judgeClaims } from "../../scripts/lib/distribution/claims.ts"
import { readRecords, writeRecord } from "../../scripts/lib/distribution/handoff-records.ts"
import { withProbe, type Probe } from "../../scripts/lib/distribution/multi-mac-policy.ts"
import { withRun, withRunAsync, type RunOptions, type RunResult } from "../../scripts/lib/proc.ts"
import { withLocker, type Locker } from "../../scripts/lib/flock.ts"
import { memoryLock } from "./heavy-slot-world.ts"
import { callMain, type Called } from "../fixtures/in-process.ts"
import { withIssuesGitHub } from "../fixtures/issues-github.ts"
import { POLICY, sshConfigFake } from "../fixtures/multi-mac.ts"
import { claimMarker, issuesState, ISSUE, KEY } from "./claims-data.ts"
import { fakeOrca } from "./handoff-fake-orca.ts"

const SCRIPT = fileURLToPath(new URL("../../scripts/board/board-handoff.ts", import.meta.url))
export const BOARD = fileURLToPath(new URL("../../../../extensions/work-board/bin/board.ts", import.meta.url))
const REMOTE = "git@github.com:jon890/fos-skills.git"
// coordinator 는 실제처럼 터미널 handle, device 는 Orca 가 다른 맥 메시지의 보낸 쪽 뒤에 붙이는 장치 이름이다
export const A = { id: "env-a", name: "개인 맥", environment: "mac-a", coordinator: "term_aaaa", device: "DEVICE-A" }
export const B = { id: "env-b", name: "회사 맥", environment: "mac-b", coordinator: "term_bbbb", device: "DEVICE-B" }
export const SUMMARY = "맡음 판정과 보드 표시를 끝냈다. 다음은 인계 명령의 실패 처리다."

const roots: string[] = []
after(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true })
})

export type Mac = { repo: string; board: string; env: NodeJS.ProcessEnv }
// orca 는 ORCA 경로를 부를 때 답하는 함수들이다. 앞에서부터 null 이 아닌 답을 쓴다. 마지막은 우편함 가짜(fakeOrca)다
export type World = { root: string; a: Mac; b: Mac; gh: string; box: string; worktree: string; git: MemoryGit; orca: Map<string, OrcaAnswer>; lock: Locker }
export type OrcaAnswer = (argv: string[], env: NodeJS.ProcessEnv) => RunResult | null
export type Done = Called
type Ports = Pick<World, "git" | "orca" | "lock">

const merged = (opts: RunOptions = {}): NodeJS.ProcessEnv => {
  const env: NodeJS.ProcessEnv = { ...process.env }
  for (const [key, value] of Object.entries(opts.env ?? {})) {
    if (value === undefined) delete env[key]
    else env[key] = value
  }
  return env
}

// 이 세계의 외부 명령. git 은 메모리 가짜, ORCA 경로는 가짜 orca, ps 는 이 프로세스만, gh 는 실패(포트를 거치지 않은 gh 호출), 나머지는 모르는 명령으로 알린다
function router(w: Ports): (argv: string[], opts?: RunOptions) => RunResult {
  return (argv, opts = {}) => {
    if (argv[0] === "git") return w.git.run(argv.slice(1), { cwd: opts.cwd })
    const env = merged(opts)
    const answers = w.orca.get(resolve(argv[0]))
    if (answers) return answers(argv.slice(1), env) ?? { code: 1, stdout: "", stderr: `가짜 orca 가 모르는 명령: ${argv.join(" ")}\n`, timedOut: false }
    // 잠금이 쥔 쪽의 시작 시각과 명령줄을 읽는다(lib/process.ts 의 identity). 이 프로세스만 살아 있는 것으로 답한다
    if (argv[0] === (env.PS || "ps") && argv[1] === "-p") {
      return argv[2] === String(process.pid) ? { code: 0, stdout: "Mon Dec 14 00:00:00 2026 node handoff-world\n", stderr: "", timedOut: false } : { code: 1, stdout: "", stderr: "", timedOut: false }
    }
    if (argv[0] === "gh" || argv[0] === env.GH) return { code: 97, stdout: "", stderr: `이 세계는 gh 를 띄우지 않는다: ${argv.slice(1).join(" ")}\n`, timedOut: false }
    throw new Error(`인계 테스트 세계가 모르는 명령: ${argv.join(" ")}`)
  }
}

// 두 맥 경계 판정(multi-mac-policy.ts)이 부르는 외부 명령
function probe(w: Ports): Probe {
  const run = router(w)
  return (command, args, opts) => {
    if (command === "ssh" && args[0] === "-G") return { status: 0, stdout: sshConfigFake(args.slice(1)) }
    if (command === "gh" || command === process.env.GH) return { status: 1, stdout: "" }
    const done = run([command, ...args], { cwd: opts.cwd })
    return { status: done.code, stdout: done.stdout }
  }
}

// 이 세계의 가짜를 끼운 채 action 을 부른다
export function inWorld<T>(w: Ports, action: () => T): T {
  const run = router(w)
  return withRun(run, () =>
    withRunAsync(
      async (argv, opts) => run(argv, opts),
      () => withGitExec(w.git.exec, () => withProbe(probe(w), () => withLocker(w.lock, action))),
    ),
  )
}

// 맥 하나의 환경 변수와 작업 폴더로 lib 함수를 부른다. GitHub 는 그 맥의 상태 파일 모델이다
export async function asMac<T>(w: Ports, mac: Mac, action: () => T | Promise<T>, extra: NodeJS.ProcessEnv = {}): Promise<T> {
  const env = { ...mac.env, ...extra }
  const savedEnv = { ...process.env }
  const savedCwd = process.cwd()
  for (const key of Object.keys(process.env)) delete process.env[key]
  for (const [key, value] of Object.entries(env)) if (value !== undefined) process.env[key] = value
  process.chdir(mac.repo)
  try {
    return await inWorld(w, () => withIssuesGitHub(env.GITHUB_ISSUES_STATE!, action))
  } finally {
    for (const key of Object.keys(process.env)) delete process.env[key]
    Object.assign(process.env, savedEnv)
    process.chdir(savedCwd)
  }
}

// 맥 하나에서 명령 스크립트의 main 을 부른다. 결과는 종료 코드(status)와 출력이다
export function script(w: Ports, mac: Mac, file: string, args: string[], extra: NodeJS.ProcessEnv = {}): Promise<Done> {
  return inWorld(w, () => callMain(file, args, { env: { ...mac.env, ...extra }, cwd: mac.repo }))
}

// 테스트가 git 을 직접 부르는 자리. 실패하면 던진다
export function gitIn(w: World, cwd: string, ...args: string[]): string {
  const done = w.git.run(args, { cwd })
  assert.equal(done.code, 0, `git ${args.join(" ")}: ${done.stderr}`)
  return done.stdout
}

export function world(): World {
  const root = mkdtempSync(join(tmpdir(), "handoff-"))
  roots.push(root)
  const git = new MemoryGit()
  const bare = join(root, "origin.git")
  git.run(["init", "-q", "--bare", bare])
  git.route(REMOTE, bare)
  const gh = join(root, "gh-state.json")
  writeFileSync(gh, JSON.stringify(issuesState({ [KEY]: { title: "두 맥 인계", comments: [{ id: 1, ...claimMarker("jon890", A) }] } })))
  const box = join(root, "box.json")
  writeFileSync(box, JSON.stringify({ next: 1, messages: [] }))
  // ORCA 는 실행 파일이 아니라 가짜 orca 를 고르는 열쇠다. 이 경로를 부르면 fakeOrca 가 답한다
  const orcaKey = join(root, "orca")
  const mac = (self: typeof A, peer: typeof A, name: string): Mac => {
    const repo = join(root, name)
    git.run(["init", "-q", repo])
    git.run(["remote", "add", "origin", REMOTE], { cwd: repo })
    mkdirSync(join(repo, ".orch"))
    writeFileSync(join(repo, ".orch", "peer-boundary.json"), JSON.stringify({ version: 1, peer: { id: peer.id, environment: peer.environment, coordinator: peer.coordinator } }))
    const policy = join(root, `${name}-policy.json`)
    writeFileSync(policy, JSON.stringify({ ...POLICY, self: { id: self.id, name: self.name } }))
    const board = join(repo, ".orch", "board.json")
    writeFileSync(board, JSON.stringify({ items: [] }))
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      GH: join(root, "no-gh"),
      ORCA: orcaKey,
      GITHUB_ISSUES_STATE: gh,
      FAKE_ORCA_BOX: box,
      FAKE_ORCA_ENV: self.environment,
      FAKE_ORCA_SELF: self.coordinator,
      FAKE_ORCA_DEVICE: self.device,
      ORCH_MULTI_MAC_POLICY: policy,
      ORCH_OUTPUT: "short",
      ORCH_PRIVATE_WORDS: join(root, "words.txt"),
      // 넘김 장부는 머신 폴더에 쓴다. 맥마다 따로 둔다
      ORCH_MACHINE_DIR: join(root, `${name}-machine`),
      // 이 PC 의 실제 머신 설정을 읽지 않게 한다. 사람 없는 인스턴스 테스트만 이 파일을 쓴다
      ORCH_MACHINE_CONFIG: join(root, `${name}-machine-config.json`),
    }
    for (const key of ["ORCA_TERMINAL_HANDLE", "ORCH_DIR", "GITHUB_ISSUES_LOGIN", "FAKE_ORCA_FAIL", "GIT_DIR"]) delete env[key]
    return { repo, board, env }
  }
  writeFileSync(join(root, "words.txt"), "secretword\n")
  const a = mac(A, B, "mac-a")
  const b = mac(B, A, "mac-b")
  const w: World = { root, a, b, gh, box, worktree: join(root, "wt-x"), git, lock: memoryLock().lock, orca: new Map([[orcaKey, (argv, env) => ({ ...fakeOrca(argv, env), timedOut: false })]]) }
  // 보내는 맥: 브랜치 feat/x 의 워크트리에서 커밋해 push 한다
  gitIn(w, a.repo, "commit", "-q", "--allow-empty", "-m", "init")
  gitIn(w, a.repo, "push", "-q", "origin", "HEAD:refs/heads/main")
  gitIn(w, a.repo, "worktree", "add", "-q", "-b", "feat/x", w.worktree)
  gitIn(w, w.worktree, "commit", "-q", "--allow-empty", "-m", "work")
  gitIn(w, w.worktree, "push", "-q", "origin", "feat/x")
  live.push(w)
  writeFileSync(a.board, JSON.stringify({ items: [{ id: "feat-a", title: "두 맥 인계", status: "wait", issue: ISSUE, branch: "feat/x", claim: "맡음: jon890 / 개인 맥" }] }))
  return w
}

// 명령을 부르는 도우미는 mac 만 받는다. 그 맥이 든 세계를 저장소 경로로 찾는다
const live: World[] = []

export const worldOf = (mac: Mac): World => {
  const found = live.find((w) => w.a.repo === mac.repo || w.b.repo === mac.repo || w.root === mac.repo)
  if (!found) throw new Error(`이 맥의 세계를 찾지 못했다: ${mac.repo}`)
  return found
}

export const handoff = (mac: Mac, ...args: string[]) => script(worldOf(mac), mac, SCRIPT, [...args, "--repo", mac.repo, "--board", mac.board])
export const send = (w: World, extra: NodeJS.ProcessEnv = {}, summary = SUMMARY) => handoff({ ...w.a, env: { ...w.a.env, ...extra } }, "feat-a", "--on", B.environment, "--summary", summary)
export const syncB = (w: World, extra: NodeJS.ProcessEnv = {}) => handoff({ ...w.b, env: { ...w.b.env, ...extra } }, "--sync", "--run", "run_b")
export const syncA = (w: World) => handoff(w.a, "--sync", "--run", "run_a")
export const items = (mac: Mac) => JSON.parse(readFileSync(mac.board, "utf8")).items as Array<Record<string, unknown>>
export const issue = (w: World) => JSON.parse(readFileSync(w.gh, "utf8")).issues[KEY] as { comments: Array<{ id: number; login: string; body: string }>; assignees: string[] }
export const box = (w: World) => JSON.parse(readFileSync(w.box, "utf8")).messages as Array<{ id: string; to: string; subject: string; body: string }>
export const ok = (done: { status: number | null; stdout: unknown; stderr: unknown }) => assert.equal(done.status, 0, `${done.stdout}${done.stderr}`)
export const holder = (w: World) => judgeClaims(issue(w).comments, () => true)

// 두 맥이 서로를 환경과 장치 이름으로 알아보게 머신 정책을 바꾼다(match: "environment")
export function byEnvironment(w: World): void {
  const policy = (self: typeof A, peer: typeof A) => ({
    version: 1,
    role: "personal",
    owner: "jon890",
    self: { id: self.id, name: self.name },
    peers: [{ id: peer.id, names: [peer.environment], addresses: [], devices: [peer.device] }],
    repos: [{ repo: "jon890/fos-skills", peer: peer.id, match: "environment" }],
  })
  writeFileSync(w.a.env.ORCH_MULTI_MAC_POLICY!, JSON.stringify(policy(A, B)))
  writeFileSync(w.b.env.ORCH_MULTI_MAC_POLICY!, JSON.stringify(policy(B, A)))
}

export const rawBox = (w: World) =>
  JSON.parse(readFileSync(w.box, "utf8")) as { next: number; messages: Array<{ id: string; to: string; target?: string; subject: string; body: string }>; workers?: unknown[]; closed?: string[] }

export const peerConfig = (mac: Mac) =>
  JSON.parse(readFileSync(join(mac.repo, ".orch", "peer-boundary.json"), "utf8")) as { peers?: Array<{ id: string; coordinator: string }>; peer?: { coordinator: string } }

// 테스트가 orca 로 직접 보내는 메시지. 그 맥의 환경으로 가짜 orca 에 묻는다
export const orcaSend = (mac: Mac, on: string, to: string, text: { subject: string; body: string }, extra: NodeJS.ProcessEnv = {}) => {
  const done = fakeOrca(["orchestration", "send", "--on", on, "--to", to, "--subject", text.subject, "--body", text.body, "--json"], { ...mac.env, ...extra })
  return { status: done.code, stdout: done.stdout, stderr: done.stderr }
}

// 코디네이터 주소 변경 알림(lib/distribution/address-notice.ts)을 그 맥에서 부르고 낸 줄을 stdout 처럼 돌려준다. closed 면 모든 이슈를 닫힌 것으로 본다
export async function notifyAddress(mac: Mac, terminal: string, extra: NodeJS.ProcessEnv = {}, closed = false): Promise<{ status: number; stdout: string }> {
  const lines = await asMac(worldOf(mac), mac, () => addressNotice(mac.repo, terminal, () => closed), extra)
  return { status: 0, stdout: lines.map((line) => `${line}\n`).join("") }
}

// prepare 는 넘기기 전에 부른다. A 가 B 로 넘기고 양쪽이 받기를 마친 뒤, B 에 그 브랜치의 워크트리와 일하는 worker 를 둔다. B 는 사람 없는 인스턴스다
export async function handedOver(opts: { prepare?: (w: World) => Promise<void> } = {}): Promise<World & { wtB: string }> {
  const w = world()
  await opts.prepare?.(w)
  ok(await send(w))
  ok(await syncB(w))
  ok(await syncA(w))
  const wtB = join(w.root, "wt-b")
  gitIn(w, w.b.repo, "fetch", "-q", "origin", "feat/x")
  gitIn(w, w.b.repo, "worktree", "add", "-q", "-b", "feat/x", wtB, "FETCH_HEAD")
  ok(await boardCli(w.b, "worker-add", "issue-7", "impl", "--worktree", "wt-b", "--branch", "feat/x", "--dispatch", "ctx_1"))
  const raw = rawBox(w)
  writeFileSync(w.box, JSON.stringify({ ...raw, workers: [{ dispatchId: "ctx_1", dispatchStatus: "running", agentTerminalHandle: "term_worker" }] }))
  writeFileSync(w.b.env.ORCH_MACHINE_CONFIG!, JSON.stringify({ machine: { unattended: true } }))
  return Object.assign(w, { wtB })
}

// 보드 CLI(extensions/work-board/bin/board.ts)를 그 맥의 보드 파일로 부른다
export const boardCli = (mac: Mac, ...args: string[]) => script(worldOf(mac), mac, BOARD, [...args, "--file", mac.board])

// B 의 받은 기록에 맥의 가져오기 요청을 받았다고 적는다. --return 은 그 요청이 있을 때만 돈다
export function pullAsked(w: World): void {
  for (const record of readRecords(w.b.repo)) {
    if (record.role !== "receive" || record.pullRequestedAt) continue
    writeRecord(w.b.repo, { ...record, pullRequestedAt: new Date().toISOString() })
  }
}

export const giveBack = (w: World, ...args: string[]) => (pullAsked(w), handoff(w.b, "issue-7", "--return", ...args))

// GitHub 의 feat/x 끝 커밋 제목. 보내는 맥에서 받아 읽는다
export const remoteLog = (w: World) => {
  gitIn(w, w.a.repo, "fetch", "-q", "origin", "feat/x")
  return gitIn(w, w.a.repo, "log", "-1", "--format=%s", "FETCH_HEAD").trim()
}

export const ledger = (mac: Mac) => JSON.parse(readFileSync(join(mac.env.ORCH_MACHINE_DIR!, "distribute", "ledger.json"), "utf8")).rows as Array<{ endReason?: string }>
