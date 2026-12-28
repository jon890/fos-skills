// cleanup/steps/docker.ts 의 Docker 자원 정리와, 컨테이너 목록을 읽지 못한 워크트리를 남기는 것(cleanup/steps/worktrees.ts)을 본다.
// 판정의 세부는 docker.spec.ts 가 본다.
// 가짜 실행 파일, 상태와 공통 도우미는 fixtures/cleanup-sweep.ts 가 소유한다. 여기서는 docker 만 상태를 가진 가짜로 바꾼다.

import assert from "node:assert/strict"
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { beforeEach, describe } from "node:test"
import { linkBin } from "../../../../modules/testkit/fake-bin.ts"
import { test } from "../../tests/helpers/repo-path-test.ts"
import { CLEANUP_NEXT } from "../lib/help/cleanup.ts"
import { nextAction } from "../lib/help/next.ts"
import { recordLaunch } from "../lib/launch/launched.ts"
import { DEFAULT_DOCKER_CONTEXT, exists, fx, git, gone, has, lacks, runSweep, runSweepFull, squashMerge, worktree } from "../../tests/fixtures/cleanup-sweep.ts"
import { orphanGit } from "../../tests/fixtures/orphan-git.ts"
import { answerNotPushed, plainTemp, recordTemp } from "../../tests/fixtures/temp-worktrees.ts"
import { dedicatedFolder } from "../lib/cleanup/orphan-repos.ts"
import { sweepLine } from "./steps/output.ts"

let dockerState: string

// 띄운 프로세스가 없는 PID. 2^22 보다 큰 PID 는 macOS 와 Linux 기본 설정에서 나오지 않는다
const DEAD_PID = 4_999_999

function config(body: unknown): void {
  mkdirSync(join(fx.repo, ".orch"), { recursive: true })
  writeFileSync(join(fx.repo, ".orch", "config.json"), JSON.stringify(body))
}

function dockerCalls(): string[] {
  return existsSync(dockerState) ? ((JSON.parse(readFileSync(dockerState, "utf8")) as { calls?: string[] }).calls ?? []) : []
}

beforeEach(() => {
  dockerState = join(fx.tmp, "docker.json")
  const containers = [
    { Id: "stale", Name: `/mysql-migration-check-${DEAD_PID}`, Image: "sha256:m", State: { Running: true }, Config: { Labels: { "fos-assistant.temp": "true" } } },
    { Id: "live", Name: `/mysql-migration-check-${process.pid}`, Image: "sha256:m", State: { Running: true }, Config: { Labels: { "fos-assistant.temp": "true" } } },
    { Id: "company", Name: "/mysql-migration-check-1", Image: "sha256:m", State: { Running: true }, Config: { Labels: {} } },
  ]
  writeFileSync(dockerState, JSON.stringify({ containers, calls: [] }))
  const bin = linkBin(
    fx.tmp,
    "docker",
    `
const fs = require('node:fs')
const file = process.env.DOCKER_STATE
const st = JSON.parse(fs.readFileSync(file, 'utf8'))
const argv = process.argv.slice(2)
if (argv[0] === 'context' && argv[1] === 'ls') {
  console.log(${JSON.stringify(DEFAULT_DOCKER_CONTEXT)})
  process.exit(0)
}
if (argv[0] === '--context' && argv[1] === 'default') argv.splice(0, 2)
st.calls.push(argv.join(' '))
fs.writeFileSync(file, JSON.stringify(st))
if (argv[0] === 'info') console.log('daemon-1')
else if (argv[0] === 'ps') console.log(st.containers.map((c) => c.Id).join('\\n'))
else if (argv[0] === 'container' && argv[1] === 'inspect') console.log(JSON.stringify(st.containers))
else if (argv[0] === 'volume' && argv[1] === 'ls') console.log((st.volumes || []).map((v) => v.Name).join('\\n'))
else if (argv[0] === 'volume' && argv[1] === 'inspect') console.log(JSON.stringify(st.volumes))
else if (argv[0] === 'system' && argv[1] === 'df') console.log(JSON.stringify(st.volumes))
`,
  )
  fx.env.DOCKER_STATE = dockerState
  fx.env.DOCKER = bin
})

const RULES = { docker: { containers: [{ label: "fos-assistant.temp", name: "mysql-migration-check-(?<pid>\\d+)" }] } }

describe("Docker 자원", () => {
  test("dry-run 은 띄운 프로세스가 없는 선언 컨테이너를 지울 것으로만 낸다", async () => {
    config(RULES)
    const out = await runSweep()
    has(out, `Docker 컨테이너 지울 것 mysql-migration-check-${DEAD_PID} (stale)`)
    has(out, `Docker 컨테이너 남김 mysql-migration-check-${process.pid} (live): `)
    assert.ok(!out.includes("(company)"), out)
    assert.ok(!dockerCalls().some((c) => c.startsWith("rm")), dockerCalls().join("\n"))
  })

  test("--apply 는 그 컨테이너만 익명 볼륨과 함께 지운다", async () => {
    config(RULES)
    const out = await runSweep(["--apply"])
    has(out, `Docker 컨테이너 삭제 mysql-migration-check-${DEAD_PID} (stale)`)
    assert.deepEqual(
      dockerCalls().filter((c) => c.startsWith("rm")),
      ["rm -f -v stale"],
    )
  })

  test("docker 절이 없으면 docker 를 부르지 않는다", async () => {
    await runSweep(["--apply"])
    assert.deepEqual(dockerCalls(), [])
  })

  test("REQ8: docker 절이 없어도 워크트리가 사라진 끝난 dispatch 의 라벨 컨테이너를 회수한다", async () => {
    const st = JSON.parse(readFileSync(dockerState, "utf8"))
    st.containers.push({ Id: "labeled", Name: "/job", Image: "sha256:m", State: { Running: false }, Config: { Labels: { "orch.dispatch": "done-1", "orch.created": "done-1" } } })
    writeFileSync(dockerState, JSON.stringify(st))
    const machine = join(fx.tmp, "machine")
    mkdirSync(join(machine, "docker-created"), { recursive: true })
    const index = { dispatch: "done-1", repo: realpathSync(fx.repo), worktree: join(fx.tmp, "gone-worktree"), daemon: "daemon-1", resources: { containers: [], images: [], volumes: [] } }
    writeFileSync(join(machine, "docker-created", "done-1.json"), JSON.stringify(index))
    fx.env.ORCH_MACHINE_CONFIG = join(machine, "config.json")
    const out = await runSweep(["--apply"])
    has(out, "Docker 컨테이너 삭제 job (labeled)")
    assert.deepEqual(
      dockerCalls().filter((c) => c.startsWith("rm")),
      ["rm -f -v labeled"],
    )
  })

  test("설정에 적은 공용 프로젝트의 볼륨은 워크트리가 사라진 끝난 작업의 것이어도 남고, 다른 프로젝트의 볼륨만 지워진다", async () => {
    config({ docker: { shared_projects: ["fos-local"] } })
    const volume = (project: string) => ({ Name: `${project}_db`, Size: "1.5MB", Labels: { "orch.dispatch": "done-1", "com.docker.compose.project": project } })
    writeFileSync(dockerState, JSON.stringify({ containers: [], volumes: [volume("fos-local"), volume("solo")], calls: [] }))
    const machine = join(fx.tmp, "machine")
    mkdirSync(join(machine, "docker-created"), { recursive: true })
    const index = {
      dispatch: "done-1",
      repo: realpathSync(fx.repo),
      worktree: join(fx.tmp, "gone-worktree"),
      daemon: "daemon-1",
      resources: { containers: [], images: [], volumes: ["fos-local_db", "solo_db"] },
    }
    writeFileSync(join(machine, "docker-created", "done-1.json"), JSON.stringify(index))
    fx.env.ORCH_MACHINE_CONFIG = join(machine, "config.json")
    const out = await runSweep(["--apply"])
    has(out, "Docker 볼륨 남김 fos-local_db: compose 프로젝트 fos-local 는 config.json 의 docker.shared_projects 에 있다 (1.5MB)")
    has(out, "Docker 볼륨 삭제 solo_db: ")
    assert.deepEqual(
      dockerCalls().filter((c) => c.startsWith("volume rm")),
      ["volume rm solo_db"],
    )
  })

  test("docker 절이 틀리면 다른 정리는 하고 2 로 끝난다", async () => {
    config({ docker: { containers: [{ volume: true }] } })
    const { stdout, stderr } = await runSweepFull(["--apply"], { code: 2 })
    has(stdout, "cleanup-sweep apply")
    has(stderr, "Docker 정리를 하지 않는다")
    assert.deepEqual(dockerCalls(), [])
  })
})

// worker 행 없이 띄우기 기록만 남은 머지된 워크트리. 정리가 지우기 전에 컨테이너를 보는 것은 이 경우뿐이다
function launchedOnly(name: string, compose?: string): string {
  const path = worktree(name)
  if (compose) {
    mkdirSync(dirname(join(path, compose)), { recursive: true })
    writeFileSync(join(path, compose), "services: {}\n")
    git("-C", path, "add", "-A")
    git("-C", path, "commit", "-q", "-m", "compose")
    git("-C", path, "push", "-q", "origin", name)
  }
  recordLaunch(fx.repo, { dispatch: `dispatch-${name}`, branch: name, worktree: path, run: "old", terminal: null })
  squashMerge(name, path)
  fx.runs = { current: [] }
  return path
}

describe("컨테이너 목록을 읽지 못한 워크트리", () => {
  const APPLY = ["--run", "current", "--apply"]
  const UNREAD = "compose 파일이 있는데 Docker 컨테이너 목록을 읽지 못했다"
  const CHECK_DOCKER = "Docker 가 켜져 있는지 확인하고 다시 실행한다"

  // 공통 도우미는 없는 실행 파일에 실제와 다른 문구를 내므로 실제 답을 직접 준다
  function dockerFails(code: number, stderr: string): void {
    fx.env.DOCKER = join(fx.bin, "no-docker")
    fx.answers.set(fx.env.DOCKER, (args) =>
      code !== 127 && args[0] === "context" ? { code: 0, stdout: DEFAULT_DOCKER_CONTEXT, stderr: "", timedOut: false } : { code, stdout: "", stderr, timedOut: false },
    )
  }

  for (const [scenario, code, stderr] of [
    ["실행 파일이 없으면", 127, "spawn docker ENOENT"],
    ["데몬이 꺼졌으면", 1, "dial unix /var/run/docker.sock: connect: connection refused"],
  ] as const) {
    test(`Docker ${scenario} compose 파일이 있는 워크트리만 남기고 까닭을 알린다`, async () => {
      dockerFails(code, stderr)
      const top = launchedOnly("with-compose", "compose.yaml")
      const nested = launchedOnly("with-nested", "배포/docker-compose.dev.yml")
      const named = launchedOnly("with-names", "docker-compose-dev.yml")
      const prefixed = launchedOnly("with-prefix", "infra/dev-compose.yml")
      const plain = launchedOnly("without-compose", "decompose.yml")
      lacks(await runSweep(["--run", "current"]), "지울 것 with-")
      const out = await runSweep(APPLY)
      for (const path of [top, nested, named, prefixed]) {
        exists(path, out)
        has(out, `남김 ${path}: ${UNREAD} (`)
        has(out, "다음: Docker 를 켜고 현재 context 또는 DOCKER_HOST 의 소켓을 확인한다")
      }
      gone(plain, out)
      // 컨테이너가 없다고 봤다는 줄은 지우는 워크트리의 정리 바로 앞에만 있다
      const before = out.slice(0, out.indexOf(`정리 ${plain}`))
      assert.equal(before.split("컨테이너 0개로 본다").length, 2, before)
    })
  }

  test("추적 파일 목록도 읽지 못하면 그 워크트리만 남기고 다음 워크트리를 정리한다", async () => {
    dockerFails(127, "spawn docker ENOENT")
    const unread = launchedOnly("a-unread")
    const next = launchedOnly("b-next")
    const run = fx.git.run.bind(fx.git)
    fx.git.run = (args, call) => (args.join(" ") === `-C ${unread} ls-files -z` ? { code: 128, stdout: "", stderr: "fatal: index file corrupt\n", timedOut: false } : run(args, call))
    const out = await runSweep(APPLY)
    exists(unread, out)
    has(out, `남김 ${unread}: Docker 컨테이너 목록을 읽지 못했고 compose 파일이 있는지도 확인하지 못했다 (추적 파일 목록을 읽지 못했다).`)
    gone(next, out)
  })

  test("Docker 목록을 읽었으면 compose 파일이 있어도 정리한다", async () => {
    const path = launchedOnly("readable", "compose.yaml")
    gone(path, await runSweep(APPLY))
  })

  for (const [scenario, current, existsOnDisk] of [
    ["기본 소켓 파일이 있는데 데몬이 응답하지 않으면", "default", true],
    ["사용하던 다른 context 의 소켓이 사라지면", "desktop", false],
  ] as const) {
    test(`Docker ${scenario} 다른 엔진의 빈 목록을 근거로 compose 워크트리를 지우지 않는다`, async () => {
      const path = launchedOnly("offline-compose", "compose.yaml")
      const socket = join(fx.tmp, `${current}.sock`)
      if (existsOnDisk) writeFileSync(socket, "")
      fx.env.DOCKER = join(fx.tmp, "docker-configured")
      const rows = [
        { Name: current, Current: true, DockerEndpoint: `unix://${socket}` },
        { Name: "colima", Current: false, DockerEndpoint: `unix://${join(fx.tmp, "colima.sock")}` },
      ]
      const calls: string[][] = []
      fx.answers.set(fx.env.DOCKER, (args) => {
        calls.push(args)
        if (args[0] === "context") return { code: 0, stdout: rows.map((row) => JSON.stringify(row)).join("\n"), stderr: "", timedOut: false }
        if (args[1] === current) {
          return { code: 1, stdout: "", stderr: `dial unix ${socket}: connect: ${existsOnDisk ? "connection refused" : "no such file or directory"}`, timedOut: false }
        }
        return { code: 0, stdout: "", stderr: "", timedOut: false }
      })
      const out = await runSweep(APPLY)
      exists(path, out)
      has(out, `남김 ${path}: ${UNREAD}`)
      has(out, socket)
      assert.ok(calls.every((args) => args[1] !== "colima"))
    })
  }

  test("Docker 를 읽지 못해 남긴 줄은 짧은 출력에서도 Docker 를, Orca 나 GitHub 를 읽지 못한 줄은 그 조회를 확인하라고 안내한다", () => {
    const next = (line: string) => nextAction(line, CLEANUP_NEXT)
    for (const line of [
      `남김 /w/a: ${UNREAD}`,
      "남김 /w/a: Docker 컨테이너 목록을 읽지 못했다 (Error response from daemon: permission denied)",
      "남김 /w/a: Docker 컨테이너 정보를 읽지 못했다 (종료 코드 1)",
      "남김 /w/a: Docker /usr/local/bin/docker 를 실행하지 못했다 (spawn docker EACCES)",
    ]) {
      assert.equal(next(line), CHECK_DOCKER, line)
      assert.equal(next(sweepLine(line, { path: null }) ?? ""), CHECK_DOCKER, line)
    }
    // 짧은 출력에서는 Docker 라는 낱말이 대상 자리로 옮겨 간다
    for (const line of [
      "Docker 정리 건너뜀: 컨테이너 목록을 읽지 못했다 (permission denied)",
      "Docker 정리 건너뜀: 이미지 정보를 읽지 못했다 (종료 코드 1)",
      "Docker 정리 건너뜀: 볼륨 목록을 읽지 못했다 (종료 코드 1)",
      "Docker 정리 건너뜀: docker 를 실행하지 못했다 (spawn docker EACCES)",
      "Docker 네트워크 남김 web: 목록을 읽지 못했다 (종료 코드 1)",
      "Docker 인덱스 남김 d1: 지금 Docker 데몬의 ID 를 읽지 못했다",
    ]) {
      assert.equal(next(sweepLine(line, { path: null }) ?? ""), CHECK_DOCKER, line)
    }
    // Docker 정리를 건너뛰었어도 까닭이 Docker 가 아닌 줄의 안내는 바꾸지 않는다
    for (const line of [
      "남김 /w/docker: 터미널 목록 조회 실패",
      "Docker 정리 건너뜀: worker 목록을 읽지 못해 라벨 회수를 하지 않는다 (orca)",
      "Docker 정리 건너뜀: 설정 파일을 읽지 못했다: /w/.orch/config.json: Unexpected token",
    ]) {
      assert.equal(next(sweepLine(line, { path: null }) ?? ""), "Orca 와 GitHub 조회가 되는지 확인하고 다시 실행한다", line)
    }
    assert.equal(next("남김 /w/a: Docker 컨테이너 web 가 경로를 쓴다"), null)
  })
})

test("현재 Docker 가 꺼진 정리는 Colima 에서 끝난 임시 워크트리만 지우고 변경 파일과 컨테이너가 쓰는 경로를 남긴다", async () => {
  orphanGit(fx.git)
  fx.wts = dedicatedFolder(fx.repo)
  answerNotPushed()
  writeFileSync(join(fx.repo, "compose.yaml"), "services: {}\n")
  git("-C", fx.repo, "add", "compose.yaml")
  git("-C", fx.repo, "commit", "-m", "compose")
  git("-C", fx.repo, "push", "origin", "main")
  const clean = recordTemp(plainTemp())
  const dirty = plainTemp(join(fx.wts, "dirty-temp"))
  const mounted = plainTemp(join(fx.wts, "mounted-temp"))
  writeFileSync(join(dirty, "compose.yaml"), "services: {local: {}}\n")
  fx.prViews["7"] = { state: "MERGED" }
  config({ docker: { containers: [{ label: "test.reclaim", name: "disposable" }] } })

  const calls: string[][] = []
  fx.env.DOCKER = join(fx.tmp, "docker-contexts")
  const missingSocket = join(fx.tmp, "default.sock")
  const contexts = [
    JSON.stringify({ Name: "default", Current: true, DockerEndpoint: `unix://${missingSocket}` }),
    JSON.stringify({ Name: "colima", Current: false, DockerEndpoint: "unix:///tmp/colima.sock" }),
    JSON.stringify({ Name: "other", Current: false, DockerEndpoint: "ssh://remote" }),
  ].join("\n")
  const containers = [
    { Id: "hold", Name: "/holder", State: { Running: true }, Mounts: [{ Type: "bind", Source: mounted }] },
    { Id: "old", Name: "/disposable", State: { Running: false }, Config: { Labels: { "test.reclaim": "yes" } } },
  ]
  fx.answers.set(fx.env.DOCKER, (args) => {
    calls.push(args)
    if (args[0] === "context" && args[1] === "ls") return { code: 0, stdout: contexts, stderr: "", timedOut: false }
    if (args[1] === "default") return { code: 1, stdout: "", stderr: `dial unix ${missingSocket}: connect: no such file or directory`, timedOut: false }
    assert.deepEqual(args.slice(0, 2), ["--context", "colima"])
    const stdout = args[2] === "ps" ? "hold\nold\n" : args[3] === "inspect" ? JSON.stringify(containers) : ""
    return { code: 0, stdout, stderr: "", timedOut: false }
  })
  const preview = await runSweep(["--orphans"])
  has(preview, `주인 없음 지울 예정 ${clean}`)
  has(preview, `주인 없음 알림 대상 ${dirty}: 커밋 안 된 변경`)
  has(preview, `주인 없음 남김 ${mounted}: Docker 컨테이너 holder 가 경로를 쓴다`)
  await runSweep(["--orphans", "--apply"])
  const out = await runSweep(["--orphans", "--apply"])
  gone(clean, out)
  exists(dirty, out)
  exists(mounted, out)
  assert.ok(calls.some((args) => args.join(" ") === "--context colima rm -v old"))
  assert.ok(calls.filter((args) => args[1] === "default").every((args) => args[2] === "ps"))
})
