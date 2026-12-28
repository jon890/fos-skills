import assert from "node:assert/strict"
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, test } from "node:test"
import { ConfigError } from "../config.ts"
import {
  builtHere,
  dockerBin,
  dockerCleanup,
  dockerRules,
  dockerShortLine,
  dockerWorktreeBlocker,
  finishedReclaims,
  formatSize,
  labeledContainers,
  orphanContainers,
  parseSize,
  reclaimCandidates,
  ruleContainers,
  ruleImages,
  sizeText,
  worktreeContainers,
} from "./docker.ts"
import type { Container, Image, Reclaim, Runner } from "./docker.ts"
import { readIndex, updateIndex } from "./docker-index.ts"
import type { DockerIndex, DockerResources } from "./docker-index.schema.ts"
import { recordLaunch } from "../launch/launched.ts"
import { withRun } from "../proc.ts"
import type { RunResult } from "../proc.ts"
import { dockerSession } from "./docker-endpoint.ts"

const WT = "/repo/worktrees/feat-a"
const DAEMON = "daemon-1"

function box(id: string, name: string, extra: Partial<Container> = {}): Container {
  return { id, name, running: true, image: `sha256:img-${id}`, labels: {}, ...extra }
}

function compose(id: string, project: string, dir: string, extra: Partial<Container> = {}): Container {
  return box(id, `${project}-${id}`, {
    labels: { "com.docker.compose.project": project, "com.docker.compose.project.working_dir": dir },
    ...extra,
  })
}

const ok = (stdout = ""): RunResult => ({ code: 0, stdout, stderr: "", timedOut: false })
const fail = (stderr: string, code = 1): RunResult => ({ code, stdout: "", stderr, timedOut: false })

describe("정리할 Docker 엔진", () => {
  const local = (name: string, current = false) => ({ Name: name, Current: current, DockerEndpoint: `unix:///tmp/${name}.sock` })
  const stopped = "dial unix /tmp/default.sock: connect: connection refused"

  function engine(rows = [local("default", true), local("colima")], replies: Record<string, RunResult> = {}, env: NodeJS.ProcessEnv = {}) {
    const calls: string[][] = []
    const { runner } = dockerSession((args) => {
      calls.push(args)
      if (args[0] === "context" && args[1] === "ls") return ok(rows.map((row) => JSON.stringify(row)).join("\n"))
      if (args[1] === "default") return fail(stopped)
      return replies[args[1]] ?? ok()
    }, env)
    return { runner, calls }
  }

  test("현재 로컬 context 가 응답하면 다른 context 에 접속하지 않는다", () => {
    const { runner, calls } = engine([local("desktop", true), local("colima")])
    assert.equal(runner(["ps"]).code, 0)
    assert.deepEqual(
      calls.slice(1).map((args) => args.slice(0, 2)),
      [
        ["--context", "desktop"],
        ["--context", "desktop"],
      ],
    )
  })

  test("현재 소켓이 꺼져 있으면 로컬에서 응답한 Colima 를 읽기와 삭제에 함께 쓰고 현재 context 는 바꾸지 않는다", () => {
    const { runner, calls } = engine()
    assert.equal(runner(["container", "inspect", "a"]).code, 0)
    assert.equal(runner(["rm", "a"]).code, 0)
    assert.deepEqual(calls.slice(-2), [
      ["--context", "colima", "container", "inspect", "a"],
      ["--context", "colima", "rm", "a"],
    ])
    assert.equal(calls.filter((args) => args[0] === "context").length, 1)
    assert.deepEqual(calls[0]?.slice(0, 2), ["context", "ls"])
  })

  for (const [variable, value, flag] of [
    ["DOCKER_CONTEXT", "default", "--context"],
    ["DOCKER_HOST", "unix:///tmp/custom.sock", "--host"],
  ] as const) {
    test(`${variable} 로 고른 엔진이 꺼져 있으면 주소를 알리고 다른 엔진을 찾지 않는다`, () => {
      const { runner, calls } = engine(undefined, { [value]: fail(stopped) }, { [variable]: value })
      const reason = runner(["ps"]).unavailable?.reason ?? ""
      assert.match(reason, /unix:\/\/\/tmp\/(?:default|custom)\.sock/)
      assert.match(reason, /다음: Docker 를 켜고/)
      assert.deepEqual(
        calls.filter((args) => args[0] !== "context").map((args) => args.slice(0, 2)),
        [[flag, value]],
      )
    })
  }

  test("후보 목록의 SSH 주소와 TCP 주소를 건너뛰고 로컬 소켓만 확인한다", () => {
    const { runner, calls } = engine([local("default", true), { ...local("ssh"), DockerEndpoint: "ssh://remote" }, { ...local("tcp"), DockerEndpoint: "tcp://remote:2376" }, local("colima")])
    assert.equal(runner(["ps"]).code, 0)
    assert.deepEqual(
      calls.slice(1).map((args) => args[1]),
      ["default", "colima", "colima"],
    )
  })

  test("명시한 주소가 로컬 소켓을 쓰지 않으면 접속 없이 남긴다", () => {
    const { runner, calls } = engine(undefined, {}, { DOCKER_HOST: "ssh://remote" })
    assert.match(runner(["ps"]).unavailable?.reason ?? "", /ssh:\/\/remote/)
    assert.deepEqual(calls, [])
  })

  for (const [description, hostReply] of [
    ["응답하면 그 소켓에서만 읽는다", ok("live-db\n")],
    ["꺼져 있으면 context 로 바꾸지 않는다", fail("dial unix /tmp/explicit.sock: connect: connection refused")],
  ] as const) {
    test(`DOCKER_HOST 와 DOCKER_CONTEXT 를 모두 주고 DOCKER_HOST 가 ${description}`, () => {
      const host = "unix:///tmp/explicit.sock"
      const { runner, calls } = engine(undefined, { [host]: hostReply }, { DOCKER_HOST: host, DOCKER_CONTEXT: "colima" })
      const result = runner(["ps"])
      assert.equal(result.code, hostReply.code)
      assert.equal(result.stdout, hostReply.stdout)
      assert.ok(
        calls.every((args) => args[0] === "--host" && args[1] === host),
        JSON.stringify(calls),
      )
    })
  }

  test("응답하는 로컬 엔진이 여럿이면 둘의 이름을 알리고 삭제 명령을 보내지 않는다", () => {
    const { runner, calls } = engine([local("default", true), local("colima"), local("desktop")])
    const reason = runner(["rm", "a"]).unavailable?.reason ?? ""
    assert.match(reason, /colima.*desktop/)
    assert.match(reason, /다음: .* DOCKER_CONTEXT/)
    assert.ok(calls.every((args) => !args.includes("rm")))
  })

  test("접속 권한을 확인할 수 없는 로컬 데몬이 있으면 다른 소켓에 연결돼도 컨테이너가 없다고 판단하지 않는다", () => {
    const { runner, calls } = engine([local("default", true), local("locked"), local("colima")], { locked: fail("permission denied") })
    const result = runner(["rm", "a"]).unavailable
    assert.equal(result?.stopped, false)
    assert.match(result.reason, /locked.*permission denied/)
    assert.ok(calls.every((args) => !args.includes("rm")))
  })

  test("모든 로컬 소켓이 꺼져 있으면 확인한 주소를 함께 알린다", () => {
    const { runner } = engine(undefined, { colima: fail("dial unix /tmp/colima.sock: connect: connection refused") })
    const result = runner(["ps"]).unavailable
    assert.equal(result?.stopped, true)
    assert.match(result.reason, /unix:\/\/\/tmp\/default.sock.*unix:\/\/\/tmp\/colima.sock/)
  })
})

type Info = { id: string; tags?: string[]; labels?: Record<string, string>; size?: number; digests?: string[]; identity?: unknown }
type Vol = { name: string; labels: Record<string, string>; size?: string }
type State = { containers: Container[]; images?: Image[]; networks?: { id: string; name: string; project: string }[]; infos?: Info[]; volumes?: Vol[]; sizes?: Record<string, number>; daemon?: string }

// docker 를 부르지 않고 상태 객체로 답하는 runner. 부른 인자를 calls 에 남긴다
function fakeDocker(state: State) {
  const calls: string[][] = []
  // 실제 docker 는 대상 없이 inspect 를 부르면 실패한다
  const noTarget = (kind: string) => fail(`"docker ${kind} inspect" requires at least 1 argument.`)
  const missing = (kind: string, ids: string[]) => ids.map((id) => `Error response from daemon: No such ${kind}: ${id}`).join("\n")
  const runner: Runner = (args) => {
    calls.push(args)
    // 실제 docker 는 빈 이름을 받으면 실패한다
    assert.ok(
      args.every((arg) => typeof arg === "string" && arg !== ""),
      `실제 docker 에 넘기지 못하는 인자: ${JSON.stringify(args)}`,
    )
    const [cmd, sub] = args
    if (cmd === "info") return ok(state.daemon ?? DAEMON)
    if (cmd === "ps") return ok(state.containers.map((c) => `${c.id}\n`).join(""))
    if (cmd === "container" && sub === "inspect") {
      if (args.length === (args.includes("--size") ? 3 : 2)) return noTarget("container")
      const rows = state.containers
        .filter((c) => args.includes(c.id))
        .map((c) => ({
          Id: c.id,
          Name: `/${c.name}`,
          Image: c.image,
          State: { Running: c.running },
          Config: { Labels: c.labels },
          Mounts: [...(c.volumes ?? []).map((name) => ({ Type: "volume", Name: name })), ...((c as { mounts?: string[] }).mounts ?? []).map((source) => ({ Type: "bind", Source: source }))],
          ...(args.includes("--size") && state.sizes?.[c.id] !== undefined ? { SizeRw: state.sizes[c.id] } : {}),
        }))
      return ok(JSON.stringify(rows))
    }
    if (cmd === "rm") {
      state.containers = state.containers.filter((c) => c.id !== args.at(-1))
      return ok()
    }
    if (cmd === "network" && sub === "ls") {
      const filter = args[args.indexOf("--filter") + 1]
      const project = filter.split("=").at(-1)
      return ok(
        (state.networks ?? [])
          .filter((n) => n.project === project)
          .map((n) => `${n.id}\t${n.name}`)
          .join("\n"),
      )
    }
    if (cmd === "network" && sub === "rm") return ok()
    if (cmd === "image" && sub === "ls") return ok((state.images ?? []).map((i) => `${i.repository}\t${i.tag}\t${i.id}`).join("\n"))
    if (cmd === "image" && sub === "inspect" && args.includes("--format")) return ok((state.images ?? []).flatMap((i) => (args.includes(i.id) ? [`${i.id}\t${i.created}`] : [])).join("\n"))
    if (cmd === "image" && sub === "inspect") {
      const ids = args.slice(2)
      if (!ids.length) return noTarget("image")
      const found = (state.infos ?? []).filter((i) => ids.includes(i.id))
      const rows = found.map((i) => ({
        Id: i.id,
        RepoTags: i.tags ?? [],
        RepoDigests: i.digests ?? [],
        Size: i.size,
        Config: { Labels: i.labels ?? null },
        ...(i.identity ? { Identity: i.identity } : {}),
      }))
      const absent = ids.filter((id) => !found.some((i) => i.id === id))
      return { code: absent.length ? 1 : 0, stdout: JSON.stringify(rows), stderr: missing("image", absent), timedOut: false }
    }
    if (cmd === "image" && sub === "rm") {
      state.infos = (state.infos ?? []).filter((i) => i.id !== args.at(-1))
      return ok()
    }
    if (cmd === "volume" && sub === "ls") {
      const key = args[args.indexOf("--filter") + 1].replace(/^label=/, "")
      return ok(
        (state.volumes ?? [])
          .filter((v) => Object.hasOwn(v.labels, key))
          .map((v) => `${v.name}\n`)
          .join(""),
      )
    }
    if (cmd === "volume" && sub === "inspect" && args.length === 2) return noTarget("volume")
    if (cmd === "volume" && sub === "inspect") return ok(JSON.stringify((state.volumes ?? []).filter((v) => args.includes(v.name)).map((v) => ({ Name: v.name, Labels: v.labels }))))
    if (cmd === "volume" && sub === "rm") {
      state.volumes = (state.volumes ?? []).filter((v) => v.name !== args.at(-1))
      return ok()
    }
    if (cmd === "system" && sub === "df") return ok(JSON.stringify((state.volumes ?? []).map((v) => ({ Name: v.name, Size: v.size ?? "N/A" }))))
    return fail(`모르는 호출 ${args.join(" ")}`)
  }
  return { runner, calls }
}

// 앞 인자가 head 와 같은 호출만 다른 답으로 바꾼다
function answering(runner: Runner, head: string, reply: RunResult | ((args: string[]) => RunResult)): Runner {
  return (args) => (args.join(" ").startsWith(head) ? (typeof reply === "function" ? reply(args) : reply) : runner(args))
}

const removals = (calls: string[][]) => calls.filter((c) => c[0] === "rm" || c[1] === "rm").map((c) => c.join(" "))

const GONE = "/repo/worktrees/gone"

// 끝난 dispatch 의 회수 대상. resources 를 주면 생성 인덱스가 있다
function reclaimOf(dispatch: string, resources?: Partial<DockerResources>, worktree = `${GONE}-${dispatch}`): Reclaim {
  const index: DockerIndex | null = resources ? { dispatch, repo: "/repo", worktree, daemon: DAEMON, resources: { containers: [], images: [], volumes: [], ...resources } } : null
  return { dispatch, repo: "/repo", worktree, index }
}

// 메모리에 두는 생성 인덱스. 회수가 고친 결과를 store 에 남긴다
function fakeIndex(initial: Reclaim[]) {
  const store = new Map<string, DockerIndex | null>(initial.map((r) => [r.dispatch, r.index]))
  const update = (dispatch: string, change: (current: DockerIndex | null) => DockerIndex | null) => {
    const next = change(store.get(dispatch) ?? null)
    store.set(dispatch, next)
    return next
  }
  return { store, update }
}

function collect(): { lines: string[]; log: (line: string) => void } {
  const lines: string[] = []
  return { lines, log: (line) => lines.push(line) }
}

test("DOCKER 로 실행 파일을 바꾸고, 없으면 docker 를 부른다", (t) => {
  const before = process.env.DOCKER
  t.after(() => {
    if (before === undefined) delete process.env.DOCKER
    else process.env.DOCKER = before
  })
  process.env.DOCKER = "/opt/other-docker"
  assert.equal(dockerBin(), "/opt/other-docker")
  delete process.env.DOCKER
  assert.equal(dockerBin(), "docker")
})

describe("dockerRules", () => {
  test("절이 없으면 빈 규칙이다", () => {
    assert.deepEqual(dockerRules({}), { containers: [], images: [] })
  })

  test("컨테이너 규칙과 이미지 규칙을 읽고 keep 기본값은 1 이다", () => {
    const rules = dockerRules({
      docker: {
        containers: [{ label: "fos-assistant.temp", name: "mysql-migration-check-(?<pid>\\d+)" }],
        images: [{ repository: "fos-synthetic-.*-test" }, { repository: "runner-test", keep: 0 }],
      },
    })
    assert.equal(rules.containers[0].label, "fos-assistant.temp")
    assert.ok(rules.containers[0].name?.test("mysql-migration-check-80925"))
    // 정규식은 이름 전체에 맞춘다
    assert.ok(!rules.containers[0].name?.test("x-mysql-migration-check-80925"))
    assert.deepEqual(
      rules.images.map((r) => r.keep),
      [1, 0],
    )
  })

  for (const [what, body] of [
    ["모르는 절 키", { other: [] }],
    ["목록이 아닌 containers", { containers: {} }],
    ["label 도 name 도 없는 규칙", { containers: [{}] }],
    ["모르는 규칙 키", { containers: [{ label: "a", volume: true }] }],
    ["틀린 정규식", { containers: [{ name: "(" }] }],
    ["repository 가 없는 이미지 규칙", { images: [{ keep: 1 }] }],
    ["음수 keep", { images: [{ repository: "a", keep: -1 }] }],
    ["정수가 아닌 keep", { images: [{ repository: "a", keep: 1.5 }] }],
  ] as const) {
    test(`${what}는 ConfigError 다`, () => {
      assert.throws(() => dockerRules({ docker: body as Record<string, unknown> }), ConfigError)
    })
  }
})

describe("worktreeContainers", () => {
  test("working_dir 이 워크트리이거나 그 아래인 compose 컨테이너만 고른다", () => {
    const picked = worktreeContainers(
      [compose("a", "feat-a", WT), compose("b", "feat-a", `${WT}/infra`), compose("c", "feat-ab", `${WT}b`), compose("d", "company", "/work/company"), box("e", "testcontainers-ryuk")],
      [WT],
    )
    assert.deepEqual(
      picked.map((v) => [v.container.id, v.remove]),
      [
        ["a", true],
        ["b", true],
      ],
    )
  })
})

test("다른 폴더로 복사한 저장소의 컨테이너는 경로 뒷부분이 지운 워크트리와 같아도 고르지 않는다", () => {
  assert.deepEqual(worktreeContainers([compose("a", "feat-a", `/backup${WT}/infra`)], [WT]), [])
})

test("링크로 이은 경로에서 띄운 compose 컨테이너도 지운 워크트리의 것이다", () => {
  const top = realpathSync(mkdtempSync(join(tmpdir(), "docker-link-")))
  try {
    mkdirSync(join(top, "real"))
    symlinkSync(join(top, "real"), join(top, "link"))
    const picked = worktreeContainers([compose("a", "feat-a", join(top, "link/feat-a/infra")), compose("b", "feat-b", join(top, "link/feat-b"))], [join(top, "real/feat-a")])
    assert.deepEqual(
      picked.map((v) => v.container.id),
      ["a"],
    )
  } finally {
    rmSync(top, { recursive: true, force: true })
  }
})

describe("ruleContainers", () => {
  const rules = dockerRules({
    docker: { containers: [{ label: "fos-assistant.temp", name: "mysql-migration-check-(?<pid>\\d+)" }, { label: "fos-assistant.temp" }] },
  }).containers
  const alive = (pid: number) => pid === 111

  test("이름의 PID 가 죽었으면 지우고 살아 있으면 남긴다", () => {
    const verdicts = ruleContainers(
      [box("a", "mysql-migration-check-80925", { labels: { "fos-assistant.temp": "true" } }), box("b", "mysql-migration-check-111", { labels: { "fos-assistant.temp": "true" } })],
      rules,
      alive,
    )
    assert.deepEqual(
      verdicts.map((v) => [v.container.id, v.remove]),
      [
        ["a", true],
        ["b", false],
      ],
    )
    assert.match(verdicts[1].reason, /111 가 살아 있다/)
  })

  test("표식이 없으면 이름이 맞아도 고르지 않는다", () => {
    assert.deepEqual(ruleContainers([box("a", "mysql-migration-check-80925")], rules, alive), [])
  })

  test("PID 묶음이 없는 규칙은 멈춘 컨테이너만 지운다", () => {
    const verdicts = ruleContainers(
      [box("a", "other-temp", { labels: { "fos-assistant.temp": "1" }, running: true }), box("b", "other-stopped", { labels: { "fos-assistant.temp": "1" }, running: false })],
      rules,
      alive,
    )
    assert.deepEqual(
      verdicts.map((v) => [v.container.id, v.remove]),
      [
        ["a", false],
        ["b", true],
      ],
    )
  })

  test("표식이 같아도 이름이 규칙과 다르면 고르지 않고, 이름만 적은 규칙은 표식 없이 고른다", () => {
    const both = dockerRules({ docker: { containers: [{ label: "temp", name: "check-.*" }] } }).containers
    assert.deepEqual(ruleContainers([box("a", "company-db", { labels: { temp: "1" }, running: false })], both, alive), [])
    const named = dockerRules({ docker: { containers: [{ name: "check-.*" }] } }).containers
    assert.deepEqual(
      ruleContainers([box("a", "check-1", { running: false })], named, alive).map((v) => v.remove),
      [true],
    )
  })

  test("이름에서 PID 를 읽지 못하면 띄운 프로세스가 없다고 보지 않고 남긴다", () => {
    const loose = dockerRules({ docker: { containers: [{ name: "check-(?<pid>\\w+)" }] } }).containers
    const verdicts = ruleContainers([box("a", "check-abc"), box("b", "check-0"), box("c", "check-12x")], loose, () => false)
    assert.deepEqual(
      verdicts.map((v) => v.remove),
      [false, false, false],
    )
  })

  test("이름의 PID 자리에서 숫자 앞에 글자가 붙어 있으면 뒤의 숫자만 보고 지우지 않고 남긴다", () => {
    const loose = dockerRules({ docker: { containers: [{ name: "check-(?<pid>\\w+)" }] } }).containers
    assert.deepEqual(
      ruleContainers([box("a", "check-x12")], loose, () => false).map((v) => v.remove),
      [false],
    )
  })

  test("label 의 키=값 꼴은 값까지 맞춘다", () => {
    const exact = dockerRules({ docker: { containers: [{ label: "role=temp" }] } }).containers
    const verdicts = ruleContainers([box("a", "x", { labels: { role: "temp" }, running: false }), box("b", "y", { labels: { role: "db" }, running: false })], exact, alive)
    assert.deepEqual(
      verdicts.map((v) => v.container.id),
      ["a"],
    )
  })
})

describe("ruleImages", () => {
  const rules = dockerRules({ docker: { images: [{ repository: "fos-synthetic-.*-test", keep: 1 }] } }).images
  const image = (tag: string, created: string, repository = "fos-synthetic-chrome-test"): Image => ({
    repository,
    tag,
    id: `sha256:${tag}`,
    created,
  })

  test("저장소마다 최근 keep 개와 컨테이너가 쓰는 것을 남기고 나머지를 지운다", () => {
    const verdicts = ruleImages(
      [
        image("old", "2026-11-01T00:00:00Z"),
        image("new", "2026-11-02T00:00:00Z"),
        image("used", "2026-10-30T00:00:00Z"),
        image("loop", "2026-10-01T00:00:00Z", "fos-synthetic-loopback-test"),
        image("x", "2026-10-01T00:00:00Z", "company-app"),
        image("<none>", "2026-10-01T00:00:00Z"),
      ],
      [box("c", "runner", { image: "sha256:used" })],
      rules,
    )
    assert.deepEqual(
      verdicts.map((v) => [v.image.tag, v.remove]),
      [
        ["new", false],
        ["old", true],
        ["used", false],
        ["loop", false],
      ],
    )
  })
})

test("이미지가 여러 규칙에 맞으면 먼저 적은 규칙의 개수만큼 남긴다", () => {
  const rules = dockerRules({
    docker: {
      images: [
        { repository: "app-db", keep: 2 },
        { repository: "app-.*", keep: 0 },
      ],
    },
  }).images
  const image = (repository: string, day: number): Image => ({ repository, tag: `d${day}`, id: `sha256:${repository}-${day}`, created: `2026-11-0${day}T00:00:00Z` })
  const verdicts = ruleImages([image("app-db", 2), image("app-db", 1), image("app-web", 1)], [], rules)
  assert.deepEqual(
    verdicts.map((v) => [v.image.repository, v.image.tag, v.remove]),
    [
      ["app-db", "d2", false],
      ["app-db", "d1", false],
      ["app-web", "d1", true],
    ],
  )
})

test("이미지의 최근 순서는 시간대가 달라도 시각으로 정하고, 만든 시각을 모르는 이미지는 남긴다", () => {
  const rules = dockerRules({ docker: { images: [{ repository: "app" }] } }).images
  const image = (tag: string, created: string): Image => ({ repository: "app", tag, id: `sha256:${tag}`, created })
  const verdicts = ruleImages(
    [image("seoul", "2026-12-24T09:00:00.1+09:00"), image("utc", "2026-12-24T02:00:00Z"), image("unknown", ""), image("zero", "0001-01-01T00:00:00Z"), image("epoch", "1970-01-01T00:00:00Z")],
    [],
    rules,
  )
  assert.deepEqual(Object.fromEntries(verdicts.map((v) => [v.image.tag, v.remove])), { utc: false, seoul: true, unknown: false, zero: false, epoch: false })
})

describe("dockerCleanup", () => {
  test("멈춰서 지우려던 규칙 컨테이너가 그사이 다시 켜졌으면 강제로 지우지 않고 남긴다", () => {
    const { runner, calls } = fakeDocker({ containers: [box("a", "dev", { labels: { app: "dev" }, running: false })] })
    const restarted: Runner = (args) => {
      const done = runner(args)
      return args[0] === "rm" && !args.includes("-f") ? fail("Error response from daemon: cannot remove container: container is running") : done
    }
    const { lines, log } = collect()
    dockerCleanup({ rules: dockerRules({ docker: { containers: [{ label: "app=dev" }] } }), apply: true, log, runner: restarted })
    assert.deepEqual(
      calls.filter(([cmd]) => cmd === "rm"),
      [["rm", "-v", "a"]],
    )
    assert.match(lines[0], /^Docker 컨테이너 남김 dev \(a\): 삭제 실패/)
  })

  test("워크트리 귀속 컨테이너를 익명 볼륨과 함께 지우고 프로젝트 네트워크를 지운다", () => {
    const { runner, calls } = fakeDocker({
      containers: [compose("a", "feat-a", WT), compose("d", "company", "/work/company")],
      networks: [{ id: "n1", name: "feat-a_default", project: "feat-a" }],
    })
    const { lines, log } = collect()
    dockerCleanup({ worktrees: [WT], apply: true, log, runner })
    assert.ok(calls.some((c) => c.join(" ") === "rm -f -v a"))
    assert.ok(!calls.some((c) => c[0] === "rm" && c.includes("d")))
    assert.ok(calls.some((c) => c.join(" ") === "network rm n1"))
    // 라벨 회수가 없으면 볼륨 명령은 부르지 않는다
    assert.ok(!calls.some((c) => c[0] === "volume"))
    assert.deepEqual(lines, [
      `Docker 컨테이너 삭제 feat-a-a (a): compose working_dir 이 지운 워크트리 ${WT} 아래다`,
      "Docker 네트워크 삭제 feat-a_default: compose 프로젝트 feat-a",
      "Docker 회수 요약: 컨테이너 1 크기를 알 수 없음, 이미지 0 0B, 볼륨 0 0B. VM 디스크 파일은 줄지 않는다",
    ])
  })

  test("같은 프로젝트 이름을 다른 체크아웃이 쓰면 네트워크를 남긴다", () => {
    const { runner, calls } = fakeDocker({
      containers: [compose("a", "shared", WT), compose("b", "shared", "/repo")],
      networks: [{ id: "n1", name: "shared_default", project: "shared" }],
    })
    const { lines, log } = collect()
    dockerCleanup({ worktrees: [WT], apply: true, log, runner })
    assert.ok(!calls.some((c) => c[0] === "network"))
    assert.match(lines[1], /^Docker 네트워크 남김 shared: .*shared-b/)
  })

  test("dry-run 은 지우지 않고 지울 것만 낸다", () => {
    const { runner, calls } = fakeDocker({
      containers: [box("a", "mysql-migration-check-80925", { labels: { "fos-assistant.temp": "true" } })],
      images: [
        { repository: "runner-test", tag: "a", id: "sha256:a", created: "2026-11-02T00:00:00Z" },
        { repository: "runner-test", tag: "b", id: "sha256:b", created: "2026-11-01T00:00:00Z" },
      ],
    })
    const rules = dockerRules({ docker: { containers: [{ label: "fos-assistant.temp", name: "mysql-migration-check-(?<pid>\\d+)" }], images: [{ repository: "runner-test" }] } })
    const { lines, log } = collect()
    dockerCleanup({ rules, apply: false, log, runner, alive: () => false })
    assert.ok(!calls.some((c) => c[0] === "rm" || c.includes("rm")))
    assert.deepEqual(lines, [
      "Docker 컨테이너 지울 것 mysql-migration-check-80925 (a): 표식 fos-assistant.temp, 이름 mysql-migration-check-(?<pid>\\d+): 띄운 프로세스 80925 가 없다",
      "Docker 이미지 남김 runner-test:a: 저장소 runner-test 의 최근 1 개 안이다",
      "Docker 이미지 지울 것 runner-test:b: 규칙 runner-test: 최근 1 개 밖이고 쓰는 컨테이너가 없다",
    ])
  })

  test("지운 컨테이너가 쓰던 이미지는 쓰는 것으로 세지 않는다", () => {
    const { runner, calls } = fakeDocker({
      containers: [box("a", "tmp", { labels: { temp: "1" }, running: false, image: "sha256:b" })],
      images: [
        { repository: "runner-test", tag: "a", id: "sha256:a", created: "2026-11-02T00:00:00Z" },
        { repository: "runner-test", tag: "b", id: "sha256:b", created: "2026-11-01T00:00:00Z" },
      ],
    })
    const rules = dockerRules({ docker: { containers: [{ label: "temp" }], images: [{ repository: "runner-test" }] } })
    dockerCleanup({ rules, apply: true, log: () => {}, runner })
    assert.ok(calls.some((c) => c.join(" ") === "image rm runner-test:b"))
  })

  test("멈춰서 지우려던 규칙 컨테이너가 이미 없으면 지운 것으로 보아 쓰던 이미지까지 지운다", () => {
    for (const reply of [fail("Error response from daemon: No such container: a"), fail("Error: No such container: a")]) {
      const { runner, calls } = fakeDocker({
        containers: [box("a", "tmp", { labels: { temp: "1" }, running: false, image: "sha256:b" })],
        images: [
          { repository: "runner-test", tag: "a", id: "sha256:a", created: "2026-11-02T00:00:00Z" },
          { repository: "runner-test", tag: "b", id: "sha256:b", created: "2026-11-01T00:00:00Z" },
        ],
      })
      const rules = dockerRules({ docker: { containers: [{ label: "temp" }], images: [{ repository: "runner-test" }] } })
      const { lines, log } = collect()
      dockerCleanup({ rules, apply: true, log, runner: answering(runner, "rm -v a", reply) })
      assert.equal(lines[0], "Docker 컨테이너 삭제 tmp (a): 표식 temp: 멈춘 컨테이너", reply.stderr)
      // `rm -f` 로 불렀으면 위 답을 받지 않고 여기에 남는다
      assert.deepEqual(removals(calls), ["image rm runner-test:b"], reply.stderr)
    }
  })

  test("삭제가 실패하면 남김 줄을 내고 이어 간다", () => {
    const state = { containers: [box("a", "x", { labels: { temp: "1" }, running: false }), box("b", "y", { labels: { temp: "1" }, running: false })] }
    const { runner } = fakeDocker(state)
    const failing: Runner = (args) => (args[0] === "rm" && args.at(-1) === "a" ? fail("Error: conflict") : runner(args))
    const { lines, log } = collect()
    dockerCleanup({ rules: dockerRules({ docker: { containers: [{ label: "temp" }] } }), apply: true, log, runner: failing })
    assert.deepEqual(lines, ["Docker 컨테이너 남김 x (a): 삭제 실패 (Error: conflict)", "Docker 컨테이너 삭제 y (b): 표식 temp: 멈춘 컨테이너"])
  })

  test("docker 가 없거나 데몬이 꺼져 있으면 경고 한 줄로 넘어간다", () => {
    for (const result of [fail("spawn docker ENOENT", 127), fail("Cannot connect to the Docker daemon at unix:///var/run/docker.sock")]) {
      const { lines, log } = collect()
      dockerCleanup({ worktrees: [WT], apply: true, log, runner: () => result, reclaim: [reclaimOf("d1", { images: ["sha256:i1"] })], updateIndex: () => assert.fail("인덱스를 고치면 안 된다") })
      assert.equal(lines.length, 1)
      assert.match(lines[0], /^Docker 정리 건너뜀: /)
    }
  })

  test("컨테이너 목록을 읽지 못한 직후 Docker 가 켜져도, 쓰는 컨테이너가 없다고 보고 이미지와 볼륨을 지우지 않는다", () => {
    const { runner, calls } = fakeDocker({
      containers: [box("k", "keeper", { running: false, image: "sha256:i1" })],
      infos: [{ id: "sha256:i1", tags: ["app:d1"], labels: { "orch.dispatch": "d1" } }],
      volumes: [{ name: "v1", labels: { "orch.dispatch": "d1", "com.docker.compose.project": "app" } }],
    })
    const d1 = reclaimOf("d1", { images: ["sha256:i1"], volumes: ["v1"] })
    const index = fakeIndex([d1])
    const { lines, log } = collect()
    const starting = answering(runner, "ps", fail("dial unix /run/docker.sock: connect: connection refused"))
    dockerCleanup({ apply: true, log, runner: starting, reclaim: [d1], updateIndex: index.update, gone: () => true })
    assert.deepEqual(removals(calls), [])
    assert.equal(lines.length, 1, lines.join("\n"))
    assert.match(lines[0], /^Docker 정리 건너뜀: /)
    assert.deepEqual(index.store.get("d1"), d1.index)
  })

  test("같은 프로젝트의 컨테이너 하나라도 지우지 못했으면 그 컨테이너가 쓰는 네트워크를 남긴다", () => {
    const { runner, calls } = fakeDocker({
      containers: [compose("a", "feat-a", WT), compose("b", "feat-a", WT, { running: false })],
      networks: [{ id: "n1", name: "feat-a_default", project: "feat-a" }],
    })
    const { lines, log } = collect()
    dockerCleanup({ worktrees: [WT], apply: true, log, runner: answering(runner, "rm -f -v b", fail("Error: device or resource busy")) })
    assert.deepEqual(removals(calls), ["rm -f -v a"])
    assert.ok(lines.includes("Docker 네트워크 남김 feat-a: 같은 compose 프로젝트의 다른 컨테이너 feat-a-b 가 있다"), lines.join("\n"))
  })

  test("워크트리도 규칙도 없으면 docker 를 부르지 않는다", () => {
    const { runner, calls } = fakeDocker({ containers: [] })
    dockerCleanup({ apply: true, log: () => {}, runner })
    assert.deepEqual(calls, [])
  })

  test("이미지 삭제가 실패하면 지웠다고 하지 않고, 지운 것만 삭제로 알린다", () => {
    const image = (tag: string, day: number): Image => ({ repository: "app", tag, id: `sha256:${tag}`, created: `2026-11-0${day}T00:00:00Z` })
    const { runner } = fakeDocker({ containers: [], images: [image("new", 3), image("busy", 2), image("old", 1)] })
    const { lines, log } = collect()
    const rules = dockerRules({ docker: { images: [{ repository: "app" }] } })
    dockerCleanup({ rules, apply: true, log, runner: answering(runner, "image rm app:busy", fail("Error: conflict")) })
    assert.deepEqual(lines.slice(1), ["Docker 이미지 남김 app:busy: 삭제 실패 (Error: conflict)", "Docker 이미지 삭제 app:old: 규칙 app: 최근 1 개 밖이고 쓰는 컨테이너가 없다"])
  })

  test("이미지 목록을 끝까지 읽지 못하면 읽은 만큼으로 판정하지 않고, 목록 끝의 빈 줄은 이미지로 보지 않는다", () => {
    const image = (tag: string, day: number): Image => ({ repository: "app", tag, id: `sha256:${tag}`, created: `2026-11-0${day}T00:00:00Z` })
    const { runner, calls } = fakeDocker({ containers: [], images: [image("new", 2), image("old", 1)] })
    const rules = dockerRules({ docker: { images: [{ repository: ".*" }] } })
    const listed = runner(["image", "ls"]).stdout
    const { lines, log } = collect()
    dockerCleanup({ rules, apply: true, log, runner: answering(runner, "image ls", { ...fail("unexpected EOF"), stdout: listed }) })
    assert.deepEqual([removals(calls), lines], [[], ["Docker 정리 건너뜀: 이미지 목록을 읽지 못했다 (unexpected EOF)"]])
    lines.length = 0
    dockerCleanup({ rules, apply: true, log, runner: answering(runner, "image ls", ok(`${listed}\n`)) })
    assert.equal(lines.length, 2, lines.join("\n"))
  })

  test("미리 보기는 워크트리의 네트워크를 지우지 않고 지울 것으로만 낸다", () => {
    const { runner, calls } = fakeDocker({ containers: [compose("a", "feat-a", WT)], networks: [{ id: "n1", name: "feat-a_default", project: "feat-a" }] })
    const { lines, log } = collect()
    dockerCleanup({ worktrees: [WT], apply: false, log, runner })
    assert.deepEqual(removals(calls), [])
    assert.ok(lines.includes("Docker 네트워크 지울 것 feat-a_default: compose 프로젝트 feat-a"), lines.join("\n"))
  })

  test("네트워크 목록을 읽지 못하거나 삭제가 실패하면 지웠다고 하지 않고 남김으로 알린다", () => {
    const state = (): State => ({ containers: [compose("a", "feat-a", WT)], networks: [{ id: "n1", name: "feat-a_default", project: "feat-a" }] })
    for (const [head, reply, line] of [
      ["network ls", { ...fail("Error: timeout"), stdout: "n1\tfeat-a_default" }, "Docker 네트워크 남김 feat-a: 목록을 읽지 못했다 (Error: timeout)"],
      ["network rm", fail("Error: has active endpoints"), "Docker 네트워크 남김 feat-a_default: 삭제 실패 (Error: has active endpoints)"],
    ] as const) {
      const { runner, calls } = fakeDocker(state())
      const { lines, log } = collect()
      dockerCleanup({ worktrees: [WT], apply: true, log, runner: answering(runner, head, reply) })
      assert.ok(lines.includes(line), lines.join("\n"))
      assert.ok(!lines.some((l) => l.startsWith("Docker 네트워크 삭제")), lines.join("\n"))
      assert.deepEqual(removals(calls), ["rm -f -v a"])
    }
  })

  test("Docker 문제가 아닌 예외는 건너뜀으로 바꾸지 않고 그대로 던진다", () => {
    const boom = (head: string): Runner =>
      answering(fakeDocker({ containers: [compose("a", "feat-a", WT)] }).runner, head, () => {
        throw new TypeError("boom")
      })
    for (const head of ["ps", "container inspect --size"]) assert.throws(() => dockerCleanup({ worktrees: [WT], apply: true, log: () => {}, runner: boom(head) }), TypeError, head)
    assert.throws(() => dockerWorktreeBlocker(WT, () => {}, [], boom("ps")), TypeError)
    // 첫 확인은 통과하고 둘째 확인에서 나는 예외다
    let reads = 0
    const later = answering(fakeDocker({ containers: [] }).runner, "ps", () => {
      if (reads++) throw new TypeError("boom")
      return ok()
    })
    assert.throws(() => orphanContainers(WT, false, [], later), TypeError)
  })
})

describe("여러 작업이 돌려 쓰는 compose 프로젝트", () => {
  const OTHER = "/repo/worktrees/feat-b"
  // 지운 WT 만 없는 폴더다
  const gone = (path: string) => path === WT
  const run = (state: State, extra: Partial<Parameters<typeof dockerCleanup>[0]> = {}) => {
    const { runner, calls } = fakeDocker(state)
    const lines: string[] = []
    dockerCleanup({ worktrees: [WT], apply: true, log: (l) => lines.push(l), runner, gone, ...extra })
    return { lines, removed: calls.filter((c) => c[0] === "rm").map((c) => c.at(-1)), calls }
  }

  test("살아 있는 다른 워크트리가 실행 중으로 쓰는 프로젝트의 컨테이너는 지우지 않고 이유를 낸다", () => {
    const { lines, removed, calls } = run({
      containers: [compose("hermes", "fos-local", WT), compose("mysql", "fos-local", OTHER)],
      networks: [{ id: "n1", name: "fos-local_default", project: "fos-local" }],
    })
    assert.deepEqual(removed, [])
    assert.ok(!calls.some((c) => c[0] === "network" && c[1] === "rm"))
    assert.match(lines.join("\n"), /Docker 컨테이너 남김 fos-local-hermes .*다른 체크아웃 \/repo\/worktrees\/feat-b .*fos-local-mysql/)
  })

  test("한 워크트리만 쓰는 프로젝트는 모두 지운다", () => {
    const { removed } = run({ containers: [compose("a", "solo", WT), compose("b", "solo", `${WT}/infra`)] })
    assert.deepEqual(removed, ["a", "b"])
  })

  test("다른 체크아웃이 다른 프로젝트만 쓰면 지우고, 같은 작업이 만든 컨테이너끼리는 서로를 남길 이유가 아니다", () => {
    assert.deepEqual(run({ containers: [compose("a", "solo", WT), compose("m", "other", OTHER)] }).removed, ["a"])
    const made = (id: string) => box(id, id, { labels: { "com.docker.compose.project": "p", "com.docker.compose.project.working_dir": OTHER, "orch.created": "d1" } })
    // 프로젝트 라벨이 없는 컨테이너는 같은 프로젝트로 묶이지 않는다
    const plain = box("c", "c", { labels: { "orch.created": "d1" } })
    const stranger = box("s", "s", { labels: { "com.docker.compose.project.working_dir": OTHER } })
    const { removed } = run({ containers: [made("a"), made("b"), plain, stranger] }, { worktrees: [], reclaim: [reclaimOf("d1", undefined, WT)] })
    assert.deepEqual(removed, ["a", "b", "c"])
  })

  test("돌려 써서 남긴 컨테이너는 멈춘 컨테이너를 지우는 규칙에 맞아도 지우지 않는다", () => {
    const { removed, lines } = run(
      { containers: [compose("db", "fos-local", WT, { running: false })] },
      { sharedProjects: ["fos-local"], rules: dockerRules({ docker: { containers: [{ name: "fos-local-.*" }] } }) },
    )
    assert.deepEqual(removed, [])
    assert.equal(lines.length, 1, lines.join("\n"))
    // 워크트리가 아니라 래퍼의 라벨로 이 작업의 것이 된 컨테이너도 같다
    const made = box("db", "fos-local-db", { running: false, labels: { "com.docker.compose.project": "fos-local", "orch.created": "d1" } })
    const labeled = run(
      { containers: [made] },
      { worktrees: [], reclaim: [reclaimOf("d1")], sharedProjects: ["fos-local"], rules: dockerRules({ docker: { containers: [{ name: "fos-local-.*" }] } }) },
    )
    assert.deepEqual(labeled.removed, [])
  })

  test("프로젝트 이름이 없는 컨테이너를 지워도 다른 네트워크를 찾아 지우지 않는다", () => {
    const { removed, calls } = run({ containers: [box("a", "a", { labels: { "com.docker.compose.project.working_dir": WT } })] })
    assert.deepEqual(removed, ["a"])
    assert.ok(!calls.some((c) => c[0] === "network"))
  })

  test("다른 체크아웃의 컨테이너가 멈췄거나 그 폴더가 없으면 지운다", () => {
    const { removed } = run({ containers: [compose("a", "p", WT), compose("b", "p", OTHER, { running: false }), compose("c", "q", WT), compose("d", "q", WT)] })
    assert.deepEqual(removed, ["a", "c", "d"])
  })

  test("선언한 프로젝트는 지우지 않고, 이름이 비슷한 프로젝트는 지운다", () => {
    const { lines, removed, calls } = run(
      {
        containers: [compose("a", "fos-local", WT), compose("b", "fos-local-slot1", WT), compose("c", "fos-loca", WT)],
        networks: [{ id: "n1", name: "fos-local_default", project: "fos-local" }],
      },
      { sharedProjects: ["fos-local"] },
    )
    assert.deepEqual(removed, ["b", "c"])
    assert.ok(!calls.some((c) => c[0] === "network" && c[1] === "rm"))
    assert.match(lines.join("\n"), /Docker 컨테이너 남김 fos-local-a .*docker\.shared_projects/)
  })

  test("라벨 회수도 돌려 쓰는 프로젝트의 컨테이너를 남기고, 지워진 워크트리를 가리키는 컨테이너는 다음 회수에도 남는다", () => {
    const labels = (project: string, dir: string) => ({ "com.docker.compose.project": project, "com.docker.compose.project.working_dir": dir, "orch.dispatch": "d1" })
    const state: State = {
      containers: [box("h", "fos-local-h", { labels: labels("fos-local", WT) }), compose("m", "fos-local", OTHER), box("s", "shared-s", { labels: labels("kept", WT) })],
    }
    const index: DockerIndex = { dispatch: "d1", repo: "/repo", worktree: WT, daemon: DAEMON, resources: { containers: ["h", "s"], images: [], volumes: [] } }
    const reclaim: Reclaim[] = [{ dispatch: "d1", repo: "/repo", worktree: WT, index }]
    for (let i = 0; i < 2; i++) {
      let saved: DockerIndex | null = index
      const { removed } = run(state, { worktrees: [], reclaim, sharedProjects: ["kept"], updateIndex: (_d, fn) => void (saved = fn(saved)) })
      assert.deepEqual(removed, [])
      assert.deepEqual(saved?.resources.containers, ["h", "s"])
    }
  })

  test("남길 라벨 컨테이너는 워크트리 파일을 마운트할 때만 워크트리 삭제를 막는다", () => {
    const labeled = (mounts: string[]) =>
      box("h", "fos-local-h", { labels: { "com.docker.compose.project": "fos-local", "com.docker.compose.project.working_dir": WT, "orch.created": "d1" }, mounts } as Partial<Container>)
    const own: Reclaim[] = [{ dispatch: "d1", repo: "/repo", worktree: WT, index: null }]
    const blocker = (mounts: string[]) => dockerWorktreeBlocker(WT, () => {}, own, fakeDocker({ containers: [labeled(mounts), compose("m", "fos-local", OTHER)] }).runner, { gone })
    assert.equal(blocker([]), null)
    assert.match(String(blocker([`${WT}/conf`])), /fos-local-h/)
  })

  // 라벨은 d1 이고 붙은 컨테이너가 없는 볼륨. project 는 compose 가 붙인 프로젝트 라벨이다
  const volume = (name: string, project?: string, size?: string): Vol => ({ name, labels: { "orch.dispatch": "d1", ...(project ? { "com.docker.compose.project": project } : {}) }, size })
  const volumeRemoved = (calls: string[][]) => calls.filter((c) => c[0] === "volume" && c[1] === "rm").map((c) => c[2])

  test("선언한 프로젝트의 볼륨은 붙은 컨테이너가 없어도 남겨 이름과 크기를 내고, 선언하지 않은 프로젝트의 볼륨은 지운다", () => {
    // worktrees 를 주면 워크트리 삭제 직후, 비우면 매번 도는 정리의 회수다
    for (const worktrees of [[WT], []]) {
      const d1 = reclaimOf("d1", { volumes: ["fos-local_db", "fos-local_new", "fos-local-slot1_db"] }, WT)
      const index = fakeIndex([d1])
      const state: State = {
        containers: [],
        volumes: [volume("fos-local_db", "fos-local", "1.5MB"), volume("fos-local_new", "fos-local"), volume("fos-local-slot1_db", "fos-local-slot1", "1kB")],
      }
      const { lines, calls } = run(state, { worktrees, reclaim: [d1], sharedProjects: ["fos-local"], updateIndex: index.update })
      assert.deepEqual(volumeRemoved(calls), ["fos-local-slot1_db"])
      assert.deepEqual(lines, [
        "Docker 볼륨 남김 fos-local_db: compose 프로젝트 fos-local 는 config.json 의 docker.shared_projects 에 있다 (1.5MB)",
        "Docker 볼륨 남김 fos-local_new: compose 프로젝트 fos-local 는 config.json 의 docker.shared_projects 에 있다 (크기를 알 수 없음)",
        "Docker 볼륨 삭제 fos-local-slot1_db: 라벨 orch.dispatch=d1 가 붙었다",
        "Docker 회수 요약: 컨테이너 0 0B, 이미지 0 0B, 볼륨 1 1.0kB. VM 디스크 파일은 줄지 않는다",
      ])
    }
  })

  test("선언한 프로젝트의 볼륨은 미리 보기에서도 지울 것으로 내지 않는다", () => {
    const { lines } = run({ containers: [], volumes: [volume("fos-local_db", "fos-local", "1.5MB")] }, { apply: false, reclaim: [reclaimOf("d1", undefined, WT)], sharedProjects: ["fos-local"] })
    assert.deepEqual(lines, ["Docker 볼륨 남김 fos-local_db: compose 프로젝트 fos-local 는 config.json 의 docker.shared_projects 에 있다 (1.5MB)"])
  })

  test("프로젝트 라벨이 없거나 빈 이름 있는 볼륨은 공용 프로젝트를 적지 않았어도 남기고 이름과 크기를 낸다", () => {
    const state = (): State => ({ containers: [], volumes: [volume("plain", undefined, "3MB"), { name: "blank", labels: { "orch.dispatch": "d1", "com.docker.compose.project": "" } }] })
    const kept = ["Docker 볼륨 남김 plain: compose 프로젝트 라벨이 없어 주인을 알 수 없다 (3.0MB)", "Docker 볼륨 남김 blank: compose 프로젝트 라벨이 없어 주인을 알 수 없다 (크기를 알 수 없음)"]
    for (const worktrees of [[WT], []]) {
      for (const apply of [true, false]) {
        const d1 = reclaimOf("d1", { volumes: ["plain", "blank"] }, WT)
        const { lines, calls } = run(state(), { worktrees, apply, reclaim: [d1], updateIndex: fakeIndex([d1]).update })
        assert.deepEqual(volumeRemoved(calls), [])
        assert.deepEqual(lines, kept)
      }
    }
  })

  test("Docker 가 익명으로 표시한 볼륨은 전처럼 지우고, 그 표시 없이 이름만 익명처럼 생긴 볼륨은 남긴다", () => {
    const [marked, unmarked] = ["a".repeat(64), "b".repeat(64)]
    const state: State = { containers: [], volumes: [{ name: marked, labels: { "orch.dispatch": "d1", "com.docker.volume.anonymous": "" } }, volume(unmarked)] }
    const { lines, calls } = run(state, { reclaim: [reclaimOf("d1", undefined, WT)], updateIndex: fakeIndex([]).update })
    assert.deepEqual(volumeRemoved(calls), [marked])
    assert.ok(lines.includes(`Docker 볼륨 남김 ${unmarked}: compose 프로젝트 라벨이 없어 주인을 알 수 없다 (크기를 알 수 없음)`), lines.join("\n"))
  })

  test("지우지 않기로 해 남긴 볼륨은 인덱스에서 빼, 다음 정리가 같은 볼륨을 다시 알리지 않는다", () => {
    const cases = [volume("fos-local_db", "fos-local", "1.5MB"), volume("plain", undefined, "3MB")].flatMap((vol) => [
      { vol, first: reclaimOf("d1", { volumes: [vol.name] }, WT) },
      { vol, first: reclaimOf("d1", undefined, WT) },
    ])
    for (const { vol, first } of cases) {
      const state: State = { containers: [], volumes: [vol] }
      const index = fakeIndex([first])
      const kept = run(state, { worktrees: [], reclaim: [first], sharedProjects: ["fos-local"], updateIndex: index.update })
      assert.equal(kept.lines.length, 1)
      // 띄우기 기록까지 옮겨진 뒤의 정리다
      const saved = index.store.get("d1") ?? null
      assert.equal(saved, null)
      const next = run(state, { worktrees: [], reclaim: reclaimCandidates("/repo", { indexes: saved ? [saved] : [], launches: [] }), sharedProjects: ["fos-local"], updateIndex: index.update })
      assert.deepEqual([next.lines, next.calls], [[], []])
    }
  })
})

describe("라벨 회수", () => {
  const created = (d: string) => ({ "orch.dispatch": d, "orch.created": d })

  test("REQ3: 회수할 dispatch 의 라벨 자원만 지우고 다른 dispatch 의 자원은 남긴다", () => {
    const state: State = {
      containers: [box("c1", "job-d1", { labels: created("d1"), running: false, image: "sha256:base" }), box("c2", "job-d2", { labels: created("d2"), image: "sha256:base" })],
      infos: [
        { id: "sha256:i1", tags: ["app:d1"], labels: { "orch.dispatch": "d1" }, size: 2_000_000_000 },
        { id: "sha256:i2", tags: ["app:d2"], labels: { "orch.dispatch": "d2" }, size: 1_000 },
        { id: "sha256:base", tags: ["node:24"], digests: ["node@sha256:x"] },
      ],
      volumes: [
        { name: "v1", labels: { "orch.dispatch": "d1", "com.docker.compose.project": "app" }, size: "1.5MB" },
        { name: "v2", labels: { "orch.dispatch": "d2", "com.docker.compose.project": "app" }, size: "1kB" },
      ],
      sizes: { c1: 500 },
    }
    const { runner, calls } = fakeDocker(state)
    const d1 = reclaimOf("d1", { containers: ["c1"], images: ["sha256:i1"], volumes: ["v1"] })
    const index = fakeIndex([d1])
    const { lines, log } = collect()
    dockerCleanup({ apply: true, log, runner, reclaim: [d1], updateIndex: index.update, gone: () => true })
    const removed = calls.filter((c) => c.includes("rm")).map((c) => c.join(" "))
    assert.deepEqual(removed, ["rm -f -v c1", "image rm -f sha256:i1", "volume rm v1"])
    assert.deepEqual(lines, [
      "Docker 컨테이너 삭제 job-d1 (c1): docker 래퍼가 dispatch d1 에서 만들었다",
      "Docker 이미지 삭제 app:d1 (i1): dispatch d1 의 생성 인덱스와 라벨이 있다",
      "Docker 볼륨 삭제 v1: 라벨 orch.dispatch=d1 가 붙었다",
      "Docker 회수 요약: 컨테이너 1 500B, 이미지 1 2.0GB, 볼륨 1 1.5MB. VM 디스크 파일은 줄지 않는다",
    ])
    // 모두 지웠고 워크트리도 없으니 인덱스 파일을 지운다
    assert.equal(index.store.get("d1"), null)
  })

  test("REQ4: 이미지에서 라벨을 물려받은 바깥 컨테이너와 인덱스에 없는 자식 이미지는 지우지 않는다", () => {
    const state: State = {
      // 사람이 워크트리 밖에서 dispatch 이미지로 띄운 컨테이너. orch.dispatch 만 복사돼 있다
      containers: [box("h1", "human", { labels: { "orch.dispatch": "d1" }, image: "sha256:other" })],
      infos: [
        { id: "sha256:i1", tags: ["app:d1"], labels: { "orch.dispatch": "d1" } },
        { id: "sha256:child", tags: ["mine:latest"], labels: { "orch.dispatch": "d1" } },
      ],
    }
    const { runner, calls } = fakeDocker(state)
    const d1 = reclaimOf("d1", { images: ["sha256:i1"] })
    dockerCleanup({ apply: true, log: () => {}, runner, reclaim: [d1], updateIndex: fakeIndex([d1]).update, gone: () => true })
    assert.ok(!calls.some((c) => c[0] === "rm"), "바깥 컨테이너를 지웠다")
    assert.ok(calls.some((c) => c.join(" ") === "image rm -f sha256:i1"))
    assert.ok(!calls.some((c) => c.includes("sha256:child") && c.includes("rm")), "인덱스에 없는 자식 이미지를 지웠다")
  })

  test("REQ5: 남은 컨테이너가 쓰는 이미지와 마운트한 볼륨은 남기고 이유를 내며 인덱스에 남긴다", () => {
    const state: State = {
      containers: [box("k1", "keeper", { labels: {}, running: false, image: "sha256:i1", volumes: ["v1"] })],
      infos: [{ id: "sha256:i1", tags: ["app:d1"], labels: { "orch.dispatch": "d1" } }],
      volumes: [{ name: "v1", labels: { "orch.dispatch": "d1" } }],
    }
    const { runner, calls } = fakeDocker(state)
    const d1 = reclaimOf("d1", { images: ["sha256:i1"] })
    const index = fakeIndex([d1])
    const { lines, log } = collect()
    dockerCleanup({ apply: true, log, runner, reclaim: [d1], updateIndex: index.update, gone: () => true })
    assert.ok(!calls.some((c) => c.includes("rm")))
    assert.deepEqual(lines, ["Docker 이미지 남김 app:d1 (i1): 컨테이너 keeper 이 쓴다", "Docker 볼륨 남김 v1: 컨테이너 keeper 이 마운트한다"])
    assert.deepEqual(index.store.get("d1")?.resources, { containers: [], images: ["sha256:i1"], volumes: ["v1"] })
  })

  test("REQ6: 지운 워크트리 컨테이너가 쓰던 로컬 빌드 이미지에 라벨이 없으면 남기고 라벨 없어 남김을 낸다. 받아 온 이미지는 내지 않는다", () => {
    const state: State = {
      containers: [compose("a", "feat-a", WT, { image: "sha256:local" }), compose("b", "feat-a", WT, { image: "sha256:pulled" })],
      infos: [
        { id: "sha256:local", tags: ["feat-a-api:latest"], size: 1_234_000 },
        { id: "sha256:pulled", tags: ["postgres:16"], digests: ["postgres@sha256:y"], size: 9 },
      ],
    }
    const { runner, calls } = fakeDocker(state)
    const { lines, log } = collect()
    dockerCleanup({ worktrees: [WT], apply: true, log, runner })
    assert.ok(!calls.some((c) => c[0] === "image" && c[1] === "rm"))
    assert.ok(lines.includes("라벨 없어 남김 feat-a-api:latest (local) 1.2MB"))
    assert.ok(!lines.some((line) => line.includes("postgres")))
  })

  test("REQ6: containerd 저장소처럼 빌드 이미지에도 RepoDigests 가 있으면 Identity 로 빌드와 받아 옴을 구분한다", () => {
    const state: State = {
      containers: [compose("a", "feat-a", WT, { image: "sha256:built" }), compose("b", "feat-a", WT, { image: "sha256:pulled" })],
      infos: [
        { id: "sha256:built", tags: ["feat-a-api:1"], digests: ["feat-a-api@sha256:built"], identity: { Build: [{ Ref: "r1" }] }, size: 5 },
        { id: "sha256:pulled", tags: ["postgres:16"], digests: ["postgres@sha256:pulled"], identity: { Pull: [{ Repository: "docker.io/library/postgres" }] }, size: 9 },
      ],
    }
    const { runner } = fakeDocker(state)
    const { lines, log } = collect()
    const { calls } = { calls: [] as string[][] }
    const counted: Runner = (args) => {
      calls.push(args)
      return runner(args)
    }
    dockerCleanup({ worktrees: [WT], apply: true, log, runner: counted })
    assert.ok(lines.includes("라벨 없어 남김 feat-a-api:1 (built) 5B"), lines.join("\n"))
    // 알림 줄이다. 빌드 여부 판정은 삭제에 쓰지 않는다
    assert.ok(!calls.some((c) => c[0] === "image" && c[1] === "rm"), calls.map((c) => c.join(" ")).join("\n"))
    assert.ok(!lines.some((line) => line.includes("postgres")))
  })

  test("REQ7: dry-run 은 지우지 않고 지울 것과 요약을 내며 인덱스를 고치지 않는다", () => {
    const state: State = {
      containers: [box("c1", "job", { labels: created("d1"), running: false })],
      infos: [{ id: "sha256:i1", tags: ["app:d1"], labels: { "orch.dispatch": "d1" }, size: 10 }],
      volumes: [{ name: "v1", labels: { "orch.dispatch": "d1", "com.docker.compose.project": "app" } }],
    }
    const { runner, calls } = fakeDocker(state)
    const d1 = reclaimOf("d1", { images: ["sha256:i1"] })
    const { lines, log } = collect()
    dockerCleanup({ apply: false, log, runner, reclaim: [d1], updateIndex: () => assert.fail("dry-run 이 인덱스를 고쳤다"), gone: () => true })
    assert.ok(!calls.some((c) => c.includes("rm")))
    assert.deepEqual(lines, [
      "Docker 컨테이너 지울 것 job (c1): docker 래퍼가 dispatch d1 에서 만들었다",
      "Docker 이미지 지울 것 app:d1 (i1): dispatch d1 의 생성 인덱스와 라벨이 있다",
      "Docker 볼륨 지울 것 v1: 라벨 orch.dispatch=d1 가 붙었다",
      "Docker 회수 요약(지울 것): 컨테이너 1 크기를 알 수 없음, 이미지 1 10B, 볼륨 1 크기를 알 수 없음. VM 디스크 파일은 줄지 않는다",
    ])
  })

  test("REQ8: Docker 가 꺼져 회수하지 못한 인덱스는 그대로 두고 다음 정리가 같은 인덱스로 지운다", () => {
    const d1 = reclaimOf("d1", { images: ["sha256:i1"] })
    const index = fakeIndex([d1])
    const { lines, log } = collect()
    dockerCleanup({ apply: true, log, runner: () => fail("Cannot connect to the Docker daemon at unix:///nowhere/docker.sock"), reclaim: [d1], updateIndex: index.update, gone: () => true })
    assert.match(lines[0], /^Docker 정리 건너뜀: /)
    assert.deepEqual(index.store.get("d1"), d1.index)
    const { runner, calls } = fakeDocker({ containers: [], infos: [{ id: "sha256:i1", tags: ["app:d1"], labels: { "orch.dispatch": "d1" } }] })
    dockerCleanup({ apply: true, log: () => {}, runner, reclaim: [d1], updateIndex: index.update, gone: () => true })
    assert.ok(calls.some((c) => c.join(" ") === "image rm -f sha256:i1"))
    assert.equal(index.store.get("d1"), null)
  })

  test("REQ8: 이미지 삭제가 실패하면 인덱스에 남기고, 이미 없는 자원은 인덱스에서 뺀다", () => {
    const state: State = { containers: [], infos: [{ id: "sha256:i1", tags: ["app:d1"], labels: { "orch.dispatch": "d1" } }] }
    const { runner } = fakeDocker(state)
    const failing: Runner = (args) => (args[0] === "image" && args[1] === "rm" ? fail("Error response from daemon: conflict: image has dependent child images") : runner(args))
    const d1 = reclaimOf("d1", { containers: ["gone-c"], images: ["sha256:i1", "sha256:gone"], volumes: ["gone-v"] })
    const index = fakeIndex([d1])
    const { lines, log } = collect()
    dockerCleanup({ apply: true, log, runner: failing, reclaim: [d1], updateIndex: index.update, gone: () => true })
    assert.match(lines[0], /^Docker 이미지 남김 app:d1 \(i1\): 삭제 실패/)
    assert.deepEqual(index.store.get("d1")?.resources, { containers: [], images: ["sha256:i1"], volumes: [] })
  })

  test("REQ8: 다른 Docker 데몬에서 만든 기록은 자원이 안 보여도 인덱스를 지우지 않고, 그 데몬으로 돌아오면 회수한다", () => {
    const d1 = reclaimOf("d1", { images: ["sha256:i1"] })
    const index = fakeIndex([d1])
    for (const daemon of ["daemon-2", ""]) {
      const other = fakeDocker({ containers: [], daemon })
      const { lines, log } = collect()
      dockerCleanup({ apply: true, log, runner: other.runner, reclaim: [d1], updateIndex: index.update, gone: () => true })
      assert.match(lines.join("\n"), /^Docker 인덱스 남김 d1: /)
      assert.ok(!other.calls.some((c) => c.includes("rm")))
      assert.deepEqual(index.store.get("d1"), d1.index)
    }
    const { runner, calls } = fakeDocker({ containers: [], infos: [{ id: "sha256:i1", tags: ["app:d1"], labels: { "orch.dispatch": "d1" } }] })
    dockerCleanup({ apply: true, log: () => {}, runner, reclaim: [d1], updateIndex: index.update, gone: () => true })
    assert.ok(calls.some((c) => c.join(" ") === "image rm -f sha256:i1"))
    assert.equal(index.store.get("d1"), null)
  })

  test("REQ2: 빈 값 라벨 자원은 어느 dispatch 의 회수에도 걸리지 않는다", () => {
    const state: State = {
      containers: [box("e1", "empty", { labels: { "orch.dispatch": "", "orch.created": "" }, running: false })],
      volumes: [{ name: "ev", labels: { "orch.dispatch": "", "com.docker.compose.project": "app" } }],
    }
    const { runner, calls } = fakeDocker(state)
    const d1 = reclaimOf("d1", { containers: ["e1"] })
    dockerCleanup({ apply: true, log: () => {}, runner, reclaim: [d1, reclaimOf("")], updateIndex: fakeIndex([d1]).update, gone: () => true })
    assert.ok(!calls.some((c) => c.includes("rm")))
  })

  test("REQ14: 회수는 빌드 캐시, 전역 prune 을 부르지 않는다", () => {
    const state: State = {
      containers: [box("c1", "job", { labels: created("d1"), running: false })],
      volumes: [{ name: "v1", labels: { "orch.dispatch": "d1", "com.docker.compose.project": "app" } }],
    }
    const { runner, calls } = fakeDocker(state)
    dockerCleanup({ worktrees: [WT], apply: true, log: () => {}, runner, reclaim: [reclaimOf("d1")], updateIndex: fakeIndex([]).update, gone: () => true })
    assert.ok(!calls.some((c) => c.includes("prune") || c[0] === "builder" || c.includes("buildx")))
  })

  test("인덱스의 워크트리가 사라졌을 때만 라벨 없는 compose 컨테이너를 그 작업의 것으로 지운다", () => {
    const worktree = `${GONE}-d1`
    const removed = (reclaim: Reclaim, gone: boolean) => {
      const { runner, calls } = fakeDocker({ containers: [compose("a", "feat-d1", worktree)] })
      dockerCleanup({ apply: true, log: () => {}, runner, reclaim: [reclaim], updateIndex: fakeIndex([reclaim]).update, gone: () => gone })
      return removals(calls)
    }
    assert.deepEqual(removed(reclaimOf("d1", {}), true), ["rm -f -v a"])
    assert.deepEqual(removed(reclaimOf("d1", {}), false), [])
    assert.deepEqual(removed(reclaimOf("d1"), true), [])
  })

  test("워크트리가 먼저 사라져 인덱스로 찾은 compose 컨테이너를 지우면 그 프로젝트의 네트워크도 지운다", () => {
    const d1 = reclaimOf("d1", {})
    const { runner, calls } = fakeDocker({ containers: [compose("a", "feat-d1", d1.worktree)], networks: [{ id: "n1", name: "feat-d1_default", project: "feat-d1" }] })
    dockerCleanup({ apply: true, log: () => {}, runner, reclaim: [d1], updateIndex: fakeIndex([d1]).update, gone: () => true })
    assert.deepEqual(removals(calls), ["rm -f -v a", "network rm n1"])
  })

  test("워크트리가 없어졌는지 넘기지 않으면 실제 폴더로 보아, 남아 있는 워크트리의 컨테이너를 지우지 않는다", () => {
    const top = realpathSync(mkdtempSync(join(tmpdir(), "docker-gone-")))
    try {
      const removed = (worktree: string) => {
        const { runner, calls } = fakeDocker({ containers: [compose("a", "feat-d1", worktree)] })
        const reclaim = [reclaimOf("d1", {}, worktree)]
        dockerCleanup({ apply: true, log: () => {}, runner, reclaim, updateIndex: fakeIndex(reclaim).update })
        return removals(calls)
      }
      assert.deepEqual(removed(top), [])
      assert.deepEqual(removed(join(top, "gone")), ["rm -f -v a"])
    } finally {
      rmSync(top, { recursive: true, force: true })
    }
  })

  test("워크트리와 라벨에 모두 귀속된 컨테이너는 한 번만 지우고, 라벨이 있는 이미지는 라벨 없음으로 알리지 않는다", () => {
    const a = compose("a", "feat-a", WT, { image: "sha256:i9" })
    Object.assign(a.labels, created("d1"))
    const { runner, calls } = fakeDocker({ containers: [a], infos: [{ id: "sha256:i9", tags: ["app:d9"], labels: { "orch.dispatch": "d9" } }] })
    const { lines, log } = collect()
    dockerCleanup({ worktrees: [WT], apply: true, log, runner, reclaim: [reclaimOf("d1")], updateIndex: fakeIndex([]).update, gone: () => true })
    assert.deepEqual(removals(calls), ["rm -f -v a"])
    assert.deepEqual(
      lines.map((line) => line.split(":")[0]),
      ["Docker 컨테이너 삭제 feat-a-a (a)", "Docker 회수 요약"],
    )
  })

  test("인덱스에 있어도 라벨이 다른 작업의 것이거나 없는 이미지는 지우지 않고 인덱스에서만 뺀다", () => {
    const rows = [
      { Id: "sha256:i1", RepoTags: ["app:d2"], Config: { Labels: { "orch.dispatch": "d2" } } },
      { Id: "sha256:i2", RepoTags: ["app:none"] },
      // 이름도 설정도 없는 행
      { Id: "sha256:i3" },
    ]
    const { runner, calls } = fakeDocker({ containers: [] })
    const d1 = reclaimOf("d1", { images: rows.map((row) => row.Id) })
    const index = fakeIndex([d1])
    const { lines, log } = collect()
    dockerCleanup({ apply: true, log, runner: answering(runner, "image inspect", ok(JSON.stringify(rows))), reclaim: [d1], updateIndex: index.update, gone: () => true })
    assert.deepEqual(removals(calls), [])
    assert.deepEqual(
      lines.map((line) => line.split(":").slice(0, 2).join(":")),
      ["Docker 이미지 남김 app:d2 (i1)", "Docker 이미지 남김 app:none (i2)", "Docker 이미지 남김 <none>:<none> (i3)"],
    )
    assert.equal(index.store.get("d1"), null)
  })

  test("생성 인덱스에 있는 컨테이너는 orch.dispatch 만 있어도 지우고, 크기를 읽지 못해도 지운다", () => {
    const { runner, calls } = fakeDocker({ containers: [box("c1", "job", { labels: { "orch.dispatch": "d1" } })] })
    const { lines, log } = collect()
    const d1 = reclaimOf("d1", { containers: ["c1"] })
    dockerCleanup({ apply: true, log, runner: answering(runner, "container inspect --size", fail("Error: timeout")), reclaim: [d1], updateIndex: fakeIndex([d1]).update, gone: () => true })
    assert.deepEqual(removals(calls), ["rm -f -v c1"])
    assert.match(lines.at(-1) ?? "", /컨테이너 1 크기를 알 수 없음/)
  })

  test("이미지나 볼륨을 조회하지 못하면 없다고 보지 않고, 지우지도 인덱스를 고치지도 않는다", () => {
    const state = (): State => ({
      containers: [],
      infos: [{ id: "sha256:i1", tags: ["app:d1"], labels: { "orch.dispatch": "d1" } }],
      volumes: [{ name: "v1", labels: { "orch.dispatch": "d1", "com.docker.compose.project": "app" } }],
    })
    const gone = "Error response from daemon: No such object: x"
    const broken: [string, RunResult][] = [
      ["권한 오류", fail("permission denied")],
      ["까닭 없는 실패", fail("")],
      ["빈 줄만 낸 실패", fail("\n")],
      ["시간 초과", { ...fail(gone), timedOut: true }],
      ["없는 대상과 섞인 다른 오류", fail(`${gone}\nError response from daemon: context deadline exceeded`)],
      ["사라진 볼륨과 섞인 다른 오류", fail("Error response from daemon: get v2: no such volume\nError response from daemon: get v1: context deadline exceeded")],
      ["볼륨을 찾다가 난 다른 오류", fail("Error response from daemon: get v1: plugin lookup failed: no such volume driver")],
      ["깨진 출력", ok("[{")],
    ]
    for (const head of ["image inspect", "volume inspect"]) {
      for (const [why, reply] of broken) {
        const { runner, calls } = fakeDocker(state())
        // 이미지 단계가 먼저 끝나므로 볼륨 조회를 볼 때는 이미지를 두지 않는다
        const d1 = reclaimOf("d1", head === "image inspect" ? { images: ["sha256:i1"], volumes: ["v1"] } : { volumes: ["v1"] })
        const { lines, log } = collect()
        const touched: string[] = []
        const updateIndex = (dispatch: string) => {
          touched.push(dispatch)
          return null
        }
        dockerCleanup({ apply: true, log, runner: answering(runner, head, { ...reply, stdout: reply.stdout || "[]" }), reclaim: [d1], updateIndex, gone: () => true })
        assert.deepEqual([removals(calls), touched], [[], []], `${head} ${why}`)
        assert.match(lines.join("\n"), /^Docker 정리 건너뜀: (?:이미지|볼륨) 정보를 읽지 못했다/, `${head} ${why}`)
      }
    }
    const { runner, calls } = fakeDocker(state())
    const { lines, log } = collect()
    const touched: string[] = []
    dockerCleanup({
      apply: true,
      log,
      runner: answering(runner, "volume ls", { ...fail("unexpected EOF"), stdout: "v1" }),
      reclaim: [reclaimOf("d1", { volumes: ["v1", "v2"] })],
      updateIndex: (dispatch) => {
        touched.push(dispatch)
        return null
      },
      gone: () => true,
    })
    assert.deepEqual([removals(calls), touched, lines], [[], [], ["Docker 정리 건너뜀: 볼륨 목록을 읽지 못했다 (unexpected EOF)"]])
  })

  test("볼륨 삭제가 실패하면 지웠다고 하지 않고 인덱스에 모두 남기며, 그사이 사라진 볼륨과 이미지는 인덱스에서 뺀다", () => {
    const volume = (name: string): Vol => ({ name, labels: { "orch.dispatch": "d1", "com.docker.compose.project": "app" } })
    const run = (reply: RunResult, index: ReturnType<typeof fakeIndex>, d1: Reclaim) => {
      const { runner } = fakeDocker({ containers: [], infos: [{ id: "sha256:i1", labels: { "orch.dispatch": "d1" } }], volumes: [volume("v1"), volume("v2")] })
      const { lines, log } = collect()
      dockerCleanup({
        apply: true,
        log,
        runner: answering(answering(runner, "volume rm", reply), "image rm", fail("Error: No such image: x")),
        reclaim: [d1],
        updateIndex: index.update,
        gone: () => true,
      })
      return lines
    }
    // 인덱스가 있든 없든 실패한 볼륨은 다음 정리가 다시 본다
    for (const d1 of [reclaimOf("d1", { volumes: ["v1"] }), reclaimOf("d1")]) {
      const index = fakeIndex([d1])
      assert.deepEqual(run(fail("Error: volume is in use"), index, d1), ["Docker 볼륨 남김 v1: 삭제 실패 (Error: volume is in use)", "Docker 볼륨 남김 v2: 삭제 실패 (Error: volume is in use)"])
      assert.deepEqual(index.store.get("d1")?.resources.volumes, ["v1", "v2"])
    }
    const d1 = reclaimOf("d1", { images: ["sha256:i1"], volumes: ["v1"] })
    const index = fakeIndex([d1])
    run(fail("Error response from daemon: get v1: no such volume"), index, d1)
    assert.equal(index.store.get("d1"), null)
  })

  // 이미지 i1 과 볼륨 v1 가운데 kind 의 삭제만 reply 로 답하고, 그것만 남김으로 알리고 인덱스에 남기는지 본다
  const keepsAfter = (kind: "image" | "volume", reply: RunResult) => {
    const { runner } = fakeDocker({
      containers: [],
      infos: [{ id: "sha256:i1", tags: ["app:d1"], labels: { "orch.dispatch": "d1" } }],
      volumes: [{ name: "v1", labels: { "orch.dispatch": "d1", "com.docker.compose.project": "app" } }],
    })
    const d1 = reclaimOf("d1", { images: ["sha256:i1"], volumes: ["v1"] })
    const index = fakeIndex([d1])
    const { lines, log } = collect()
    dockerCleanup({ apply: true, log, runner: answering(runner, `${kind} rm`, reply), reclaim: [d1], updateIndex: index.update, gone: () => true })
    const why = `${kind} rm: ${reply.stderr}`
    const name = kind === "image" ? "이미지 남김 app:d1 (i1)" : "볼륨 남김 v1"
    assert.deepEqual(
      lines.filter((line) => line.includes(" 남김 ")),
      [`Docker ${name}: 삭제 실패 (${reply.stderr.split("\n")[0]})`],
      why,
    )
    assert.deepEqual(index.store.get("d1")?.resources, { containers: [], images: kind === "image" ? ["sha256:i1"] : [], volumes: kind === "volume" ? ["v1"] : [] }, why)
  }

  test("이미지와 볼륨 삭제의 응답에 없다는 줄과 다른 오류가 섞였으면 지웠다고 하지 않고 인덱스에 남긴다", () => {
    const other = "Error response from daemon: context deadline exceeded"
    for (const [kind, missing] of [
      ["image", "Error response from daemon: No such image: sha256:i1"],
      ["volume", "Error response from daemon: get v1: no such volume"],
    ] as const) {
      for (const lines of [
        [missing, other],
        [other, missing],
      ])
        keepsAfter(kind, fail(lines.join("\n")))
    }
  })

  test("이미지와 볼륨 삭제가 시간을 초과했으면 없다는 줄이 있어도 지웠다고 하지 않고 인덱스에 남긴다", () => {
    keepsAfter("image", { ...fail("Error response from daemon: No such image: sha256:i1", 124), timedOut: true })
    keepsAfter("volume", { ...fail("Error response from daemon: get v1: no such volume", 124), timedOut: true })
  })

  test("볼륨이 없다는 응답의 끝에 다른 글이 붙었으면 다른 오류로 보아 지웠다고 하지 않고 인덱스에 남긴다", () => {
    keepsAfter("volume", fail("Error response from daemon: get v1: no such volume driver"))
  })

  test("이미지 삭제에 다른 종류의 자원이 없다는 응답이 오면 지웠다고 하지 않고 인덱스에 남긴다", () => {
    for (const reason of ["No such container: c1", "No such volume: v1", "get v1: no such volume"]) keepsAfter("image", fail(`Error response from daemon: ${reason}`))
  })

  test("볼륨을 조회하는 사이 하나가 사라져도 나머지 볼륨을 지우고 인덱스와 요약까지 끝낸다", () => {
    for (const reason of ["get v2: no such volume", "No such volume: v2"]) {
      const { runner, calls } = fakeDocker({ containers: [], volumes: [{ name: "v1", labels: { "orch.dispatch": "d1", "com.docker.compose.project": "app" } }] })
      const d1 = reclaimOf("d1", { volumes: ["v1", "v2"] })
      const index = fakeIndex([d1])
      const { lines, log } = collect()
      const vanishing = answering(answering(runner, "volume ls", ok("v1\nv2\n")), "volume inspect", (args) => ({ ...fail(`Error response from daemon: ${reason}`), stdout: runner(args).stdout }))
      dockerCleanup({ apply: true, log, runner: vanishing, reclaim: [d1], updateIndex: index.update, gone: () => true })
      assert.deepEqual(removals(calls), ["volume rm v1"], `${reason}: ${lines.join("\n")}`)
      assert.match(lines.at(-1) ?? "", /^Docker 회수 요약: .*볼륨 1 /)
      assert.equal(index.store.get("d1"), null)
    }
  })

  // c1 과 c2 는 저마다 이미지, 볼륨, 네트워크를 쓴다. c1 의 삭제만 reply 로 답하고 c2 는 늘 다른 이유로 실패한다
  const removeWith = (reply: RunResult) => {
    const own = (n: number) => compose(`c${n}`, `app${n}`, `${GONE}-d1`, { image: `sha256:i${n}`, volumes: [`v${n}`] })
    const { runner, calls } = fakeDocker({
      containers: [own(1), own(2)],
      infos: [1, 2].map((n) => ({ id: `sha256:i${n}`, tags: [`app${n}:d1`], labels: { "orch.dispatch": "d1" } })),
      volumes: [1, 2].map((n) => ({ name: `v${n}`, labels: { "orch.dispatch": "d1", "com.docker.compose.project": `app${n}` } })),
      networks: [1, 2].map((n) => ({ id: `n${n}`, name: `app${n}_default`, project: `app${n}` })),
    })
    const d1 = reclaimOf("d1", { containers: ["c1", "c2"], images: ["sha256:i1", "sha256:i2"], volumes: ["v1", "v2"] })
    const index = fakeIndex([d1])
    const { lines, log } = collect()
    const failing = answering(answering(runner, "rm -f -v c1", reply), "rm -f -v c2", fail("Error response from daemon: device or resource busy"))
    dockerCleanup({ apply: true, log, runner: failing, reclaim: [d1], updateIndex: index.update, gone: () => true })
    return { lines, removed: removals(calls), left: index.store.get("d1")?.resources }
  }

  test("이미 사라진 컨테이너는 지운 것으로 보아 쓰던 자원까지 지우고, 다른 이유로 지우지 못한 컨테이너의 자원은 남긴다", () => {
    for (const reply of [fail("Error response from daemon: No such container: c1"), fail("Error: No such container: c1")]) {
      const { lines, removed, left } = removeWith(reply)
      assert.deepEqual(removed, ["network rm n1", "image rm -f sha256:i1", "volume rm v1"], lines.join("\n"))
      assert.match(lines.find((line) => line.includes("(c1)")) ?? "", /^Docker 컨테이너 삭제 /)
      assert.match(lines.find((line) => line.includes("(c2)")) ?? "", /^Docker 컨테이너 남김 .*삭제 실패 \(.*busy\)$/)
      assert.deepEqual(left, { containers: ["c2"], images: ["sha256:i2"], volumes: ["v2"] })
    }
  })

  test("컨테이너가 없다는 응답이 아니거나 다른 오류가 섞였으면 지운 것으로 보지 않고 쓰던 자원을 모두 남긴다", () => {
    const missing = "Error response from daemon: No such container: c1"
    const replies = [
      fail(`${missing}\nError response from daemon: device or resource busy`),
      { ...fail(missing), timedOut: true },
      fail("Error response from daemon: get v1: no such volume"),
      fail("Error response from daemon: removal of container c1 is already in progress"),
      fail(""),
    ]
    for (const reply of replies) {
      const { removed, left } = removeWith(reply)
      assert.deepEqual([removed, left], [[], { containers: ["c1", "c2"], images: ["sha256:i1", "sha256:i2"], volumes: ["v1", "v2"] }], reply.stderr)
    }
  })

  test("Docker 데몬이 다르거나 ID 조회가 실패하면 같은 라벨의 자원이 보여도 지우지 않는다", () => {
    for (const info of [ok("daemon-2"), { ...fail("Error: timeout"), stdout: DAEMON }]) {
      const state: State = { containers: [box("c1", "job", { labels: created("d1") })], volumes: [{ name: "v1", labels: { "orch.dispatch": "d1", "com.docker.compose.project": "app" } }] }
      const { runner, calls } = fakeDocker(state)
      const d1 = reclaimOf("d1", { containers: ["c1"], volumes: ["v1"] })
      const { lines, log } = collect()
      const index = fakeIndex([d1])
      dockerCleanup({ apply: true, log, runner: answering(runner, "info", info), reclaim: [d1], updateIndex: index.update, gone: () => true })
      assert.deepEqual(removals(calls), [])
      assert.equal(lines.length, 1, lines.join("\n"))
      assert.deepEqual(index.store.get("d1"), d1.index, "인덱스를 고치지 않는다")
    }
  })

  test("회수하는 사이 인덱스에 더해진 자원과 다른 데몬의 것으로 바뀐 인덱스는 그대로 둔다", () => {
    const state = (): State => ({ containers: [], infos: [{ id: "sha256:i1", tags: ["app:d1"], labels: { "orch.dispatch": "d1" } }] })
    const d1 = reclaimOf("d1", { images: ["sha256:i1"] })
    const later = { containers: ["c9"], images: ["sha256:i1", "sha256:i9"], volumes: ["v9"] }
    const added = fakeIndex([reclaimOf("d1", later)])
    dockerCleanup({ apply: true, log: () => {}, runner: fakeDocker(state()).runner, reclaim: [d1], updateIndex: added.update, gone: () => true })
    assert.deepEqual(added.store.get("d1")?.resources, { ...later, images: ["sha256:i9"] })
    const moved = { ...d1.index!, daemon: "daemon-2" }
    const other = fakeIndex([{ ...d1, index: moved }])
    dockerCleanup({ apply: true, log: () => {}, runner: fakeDocker(state()).runner, reclaim: [d1], updateIndex: other.update, gone: () => true })
    assert.deepEqual(other.store.get("d1"), moved)
  })

  test("모두 지웠어도 워크트리가 남아 있으면 인덱스 파일을 남기고, 이미지만 지워도 요약을 낸다", () => {
    const d1 = reclaimOf("d1", { images: ["sha256:i1"] })
    const index = fakeIndex([d1])
    const { lines, log } = collect()
    const { runner } = fakeDocker({ containers: [], infos: [{ id: "sha256:i1", tags: ["app:d1"], labels: { "orch.dispatch": "d1" }, size: 10 }] })
    dockerCleanup({ apply: true, log, runner, reclaim: [d1], updateIndex: index.update, gone: () => false })
    assert.deepEqual(index.store.get("d1")?.resources, { containers: [], images: [], volumes: [] })
    assert.match(lines.at(-1) ?? "", /^Docker 회수 요약: .*이미지 1 10B/)
  })

  test("인덱스가 없던 dispatch 는 남긴 볼륨이 없거나 데몬을 모르면 인덱스를 새로 만들지 않는다", () => {
    // 제품 코드가 고치는 함수의 예외를 로그로 바꾸므로, 부른 작업을 모아서 본다
    const touched: string[] = []
    const untouched = (dispatch: string) => {
      touched.push(dispatch)
      return null
    }
    const reclaim = [reclaimOf("d1")]
    dockerCleanup({ apply: true, log: () => {}, runner: fakeDocker({ containers: [box("c1", "job", { labels: created("d1") })] }).runner, reclaim, updateIndex: untouched, gone: () => true })
    const mounted: State = { containers: [box("k", "keeper", { volumes: ["v1"] })], volumes: [{ name: "v1", labels: { "orch.dispatch": "d1" } }], daemon: "" }
    const { lines, log } = collect()
    dockerCleanup({ apply: true, log, runner: fakeDocker(mounted).runner, reclaim, updateIndex: untouched, gone: () => true })
    assert.deepEqual(lines, ["Docker 볼륨 남김 v1: 컨테이너 keeper 이 마운트한다"])
    assert.deepEqual(touched, [])
  })

  test("고칠 곳을 주지 않으면 머신 폴더의 생성 인덱스를 고친다", (t) => {
    const before = process.env.ORCH_MACHINE_CONFIG
    const machine = mkdtempSync(join(tmpdir(), "docker-machine-"))
    process.env.ORCH_MACHINE_CONFIG = join(machine, "config.json")
    t.after(() => {
      rmSync(machine, { recursive: true, force: true })
      if (before === undefined) delete process.env.ORCH_MACHINE_CONFIG
      else process.env.ORCH_MACHINE_CONFIG = before
    })
    const { index } = reclaimOf("d1", { containers: ["a"], images: ["sha256:used"] })
    updateIndex("d1", () => index)
    assert.equal(existsSync(join(machine, "docker-created/d1.json")), true, "임시 머신 폴더에 쓴다")
    const { runner } = fakeDocker({
      containers: [box("a", "a", { labels: created("d1") }), box("u", "u", { image: "sha256:used" })],
      infos: [{ id: "sha256:used", labels: { "orch.dispatch": "d1" } }],
    })
    dockerCleanup({ apply: true, log: () => {}, runner, reclaim: [reclaimOf("d1", index!.resources)], gone: () => true })
    assert.deepEqual(readIndex("d1")?.resources, { containers: [], images: ["sha256:used"], volumes: [] })
  })

  test("한 작업의 인덱스를 고치지 못해도 알리고 다음 작업의 인덱스를 고친다", () => {
    const [d1, d2] = ["d1", "d2"].map((d) => reclaimOf(d, { volumes: ["gone-v"] }))
    const index = fakeIndex([d1, d2])
    const { lines, log } = collect()
    const update: typeof index.update = (dispatch, change) => {
      if (dispatch === "d1") throw new Error("잠금 시간 초과")
      return index.update(dispatch, change)
    }
    dockerCleanup({ apply: true, log, runner: fakeDocker({ containers: [] }).runner, reclaim: [d1, d2], updateIndex: update, gone: () => true })
    assert.deepEqual(lines, ["Docker 회수 인덱스를 고치지 못했다 d1: 잠금 시간 초과"])
    assert.deepEqual([index.store.get("d1"), index.store.get("d2")], [d1.index, null])
  })

  test("인덱스 없는 dispatch 의 볼륨을 남기면 인덱스를 만들어 다음 정리가 다시 본다", () => {
    const volumes = ["v1", "v2"]
    const state: State = { containers: [box("k", "keeper", { image: "x", volumes })], volumes: volumes.map((name) => ({ name, labels: { "orch.dispatch": "d1" } })) }
    const { runner } = fakeDocker(state)
    const index = fakeIndex([])
    dockerCleanup({ apply: true, log: () => {}, runner, reclaim: [reclaimOf("d1")], updateIndex: index.update, gone: () => true })
    assert.deepEqual(index.store.get("d1")?.resources.volumes, volumes)
  })
})

describe("회수 대상 고르기", () => {
  const index = (dispatch: string, repo: string, worktree: string): DockerIndex => ({ dispatch, repo, worktree, daemon: DAEMON, resources: { containers: [], images: [], volumes: [] } })

  test("같은 저장소의 인덱스와 띄우기 기록을 모으고, worktree 를 주면 그 워크트리 것만 낸다", () => {
    const got = reclaimCandidates("/repo", {
      indexes: [index("d1", "/repo", "/repo/worktrees/a"), index("d9", "/other", "/other/worktrees/z")],
      launches: [
        { dispatch: "d1", worktree: "/repo/worktrees/old" },
        { dispatch: "d2", worktree: "/repo/worktrees/b" },
      ],
    })
    assert.deepEqual(
      got.map((r) => [r.dispatch, r.worktree, r.index !== null]),
      [
        ["d1", "/repo/worktrees/a", true],
        ["d2", "/repo/worktrees/b", false],
      ],
    )
    const launches = ["a", "b"].map((name, i) => ({ dispatch: `d${i + 1}`, worktree: `/repo/worktrees/${name}` }))
    const only = reclaimCandidates("/repo", { worktree: "/repo/worktrees/b", indexes: [], launches })
    assert.deepEqual(
      only.map((r) => r.dispatch),
      ["d2"],
    )
  })

  test("저장소나 워크트리를 링크로 이은 경로로 적어도 같은 저장소와 워크트리의 dispatch 를 찾는다", () => {
    const top = realpathSync(mkdtempSync(join(tmpdir(), "docker-link-")))
    try {
      mkdirSync(join(top, "real"))
      symlinkSync(join(top, "real"), join(top, "link"))
      const [real, link] = ["real", "link"].map((name) => ({ repo: join(top, name, "repo"), worktree: join(top, name, "repo/worktrees/a") }))
      const found = (repo: string, worktree: string) =>
        reclaimCandidates(repo, { worktree, indexes: [index("d1", real.repo, real.worktree)], launches: [{ dispatch: "d2", worktree: link.worktree }] })
          .map((r) => r.dispatch)
          .sort()
      assert.deepEqual(found(link.repo, real.worktree), ["d1", "d2"])
      assert.deepEqual(found(real.repo, link.worktree), ["d1", "d2"])
    } finally {
      rmSync(top, { recursive: true, force: true })
    }
  })

  test("후보를 넘기지 않으면 저장소의 띄우기 기록에서 생성 인덱스가 없는 dispatch 도 찾는다", () => {
    const repo = realpathSync(mkdtempSync(join(tmpdir(), "docker-launches-")))
    try {
      const worktree = join(repo, "worktrees/a")
      // git 을 띄우지 않고, git 저장소가 아닌 폴더로 답한다
      const got = withRun(
        () => fail("fatal: not a git repository", 128),
        () => {
          recordLaunch(repo, { dispatch: "d1", terminal: null, worktree, run: "r1" })
          return reclaimCandidates(repo, { indexes: [] })
        },
      )
      assert.deepEqual(got, [{ dispatch: "d1", repo, worktree, index: null }])
    } finally {
      rmSync(repo, { recursive: true, force: true })
    }
  })

  test("REQ8: 살아 있는 dispatch 와 워크트리가 남은 dispatch 는 회수하지 않는다", () => {
    const all = [reclaimOf("live"), reclaimOf("kept", undefined, "/repo/worktrees/kept"), reclaimOf("done")]
    const workers = [
      { dispatchId: "live", dispatchStatus: "dispatched", workerState: "working" },
      { dispatchId: "done", dispatchStatus: "completed", workerState: "done" },
    ]
    const got = finishedReclaims(all, workers, (path) => path !== "/repo/worktrees/kept")
    assert.deepEqual(
      got.map((r) => r.dispatch),
      ["done"],
    )
    // 따로 주지 않으면 실제 폴더가 있는지로 본다
    const here = [reclaimOf("here", undefined, tmpdir()), reclaimOf("away", undefined, join(tmpdir(), "docker-spec-없는-폴더"))]
    assert.deepEqual(
      finishedReclaims(here, []).map((r) => r.dispatch),
      ["away"],
    )
  })
})

describe("워크트리를 막는 컨테이너", () => {
  const holder = (labels: Record<string, string>) => box("r1", "runner", { labels: { "com.docker.compose.project.working_dir": WT, ...labels } })

  test("REQ3: 회수가 지울 실행 중 라벨 컨테이너는 워크트리 삭제를 막지 않고, 라벨 없는 컨테이너는 막는다", () => {
    const own = [reclaimOf("d1", undefined, WT)]
    assert.equal(
      dockerWorktreeBlocker(WT, () => {}, own, fakeDocker({ containers: [holder({ "orch.dispatch": "d1", "orch.created": "d1" })] }).runner),
      null,
    )
    assert.match(dockerWorktreeBlocker(WT, () => {}, own, fakeDocker({ containers: [holder({})] }).runner) ?? "", /runner 가 경로를 쓴다/)
    // 이미지에서 복사된 orch.dispatch 만 있으면 지우지 않으므로 막는다
    assert.match(dockerWorktreeBlocker(WT, () => {}, own, fakeDocker({ containers: [holder({ "orch.dispatch": "d1" })] }).runner) ?? "", /runner 가 경로를 쓴다/)
  })

  const blocked = (containers: Container[], own: Reclaim[] = [], opts: Parameters<typeof dockerWorktreeBlocker>[4] = {}) =>
    dockerWorktreeBlocker(WT, () => {}, own, fakeDocker({ containers }).runner, opts)
  const mounting = (source: string, extra: Partial<Container> = {}) => box("m", "mounter", { ...extra, mounts: [source] } as Partial<Container>)

  test("실행 중이면서 워크트리의 파일이나 그 위 폴더를 마운트한 컨테이너만 막는다", () => {
    for (const source of [`${WT}/conf`, "/repo"]) assert.match(blocked([mounting(source)]) ?? "", /mounter 가 경로를 쓴다/, source)
    assert.equal(blocked([mounting(`${WT}-other/conf`)]), null)
    assert.equal(blocked([mounting(`${WT}/conf`, { running: false }), compose("s", "feat-a", WT, { running: false })]), null)
  })

  // 실제 폴더 real/a 와, 그 폴더를 링크로 가리키는 경로 link/a 를 넘긴다
  const linked = (look: (real: string, link: string) => void) => {
    const top = realpathSync(mkdtempSync(join(tmpdir(), "docker-link-")))
    try {
      mkdirSync(join(top, "real/a"), { recursive: true })
      symlinkSync(join(top, "real"), join(top, "link"))
      look(join(top, "real/a"), join(top, "link/a"))
    } finally {
      rmSync(top, { recursive: true, force: true })
    }
  }

  test("실행 중인 컨테이너가 링크로 이은 경로로 워크트리를 써도 막는다", () => {
    linked((real, link) => {
      const held = (container: Container) => dockerWorktreeBlocker(real, () => {}, [], fakeDocker({ containers: [container] }).runner) ?? ""
      assert.match(held(compose("c", "feat-a", `${link}/infra`)), /feat-a-c 가 경로를 쓴다/)
      assert.match(held(mounting(`${link}/conf`)), /mounter 가 경로를 쓴다/)
    })
  })

  test("볼륨이 붙은 멈춘 컨테이너가 링크로 이은 경로로 주인 없는 워크트리를 써도 막는다", () => {
    linked((real, link) => {
      const stopped = { running: false, volumes: ["v1"] }
      const state = (container: Container) => orphanContainers(real, false, [], fakeDocker({ containers: [container] }).runner).state
      assert.equal(state(compose("c", "feat-a", `${link}/infra`, stopped)), "block")
      assert.equal(state(mounting(`${link}/conf`, stopped)), "block")
    })
  })

  test("이 작업이 만들어 지울 컨테이너의 마운트는 막지 않고, 돌려 써서 남길 것이면 막는다", () => {
    const own = [reclaimOf("d1", undefined, WT)]
    const mine = (dir: string) => mounting(`${WT}/conf`, { labels: { "orch.created": "d1", "com.docker.compose.project": "shared", "com.docker.compose.project.working_dir": dir } })
    assert.equal(blocked([mine("/elsewhere")], own), null)
    assert.match(blocked([mine("/elsewhere")], own, { sharedProjects: ["shared"] }) ?? "", /mounter 가 경로를 쓴다/)
    // 같은 프로젝트를 쓰는 다른 체크아웃은 그 폴더가 실제로 있을 때만 센다
    assert.match(blocked([mine(WT), compose("o", "shared", tmpdir())], own) ?? "", /mounter 가 경로를 쓴다/)
    assert.equal(blocked([mine(WT), compose("o", "shared", join(tmpdir(), "docker-spec-없는-폴더"))], own), null)
  })

  test("Docker 가 없거나 꺼진 것이 확실할 때만 컨테이너가 없다고 보고, 그 밖의 조회 실패는 막는다", () => {
    const top = realpathSync(mkdtempSync(join(tmpdir(), "docker-sock-")))
    try {
      writeFileSync(join(top, "live.sock"), "")
      const cannot = (name: string) => `Cannot connect to the Docker daemon at unix://${join(top, name)}. Is the docker daemon running?`
      const refused = "error during connect: dial unix /run/docker.sock: connect: connection refused"
      const cases: [string, RunResult, boolean][] = [
        ["실행 파일이 없다", fail("spawn docker ENOENT", 127), false],
        ["셸이 명령을 찾지 못했다", fail("docker: command not found", 127), false],
        ["실행 파일을 띄우지 못했다", fail("cannot execute binary file", 127), true],
        ["다른 실패의 글에 ENOENT 가 들었다", fail("open config: ENOENT"), true],
        ["소켓이 없다", fail("dial unix /run/docker.sock: connect: no such file or directory"), false],
        ["소켓이 연결을 거절했다", fail(refused), false],
        ["까닭을 표준 출력에 냈다", { ...fail(""), stdout: refused }, false],
        ["원격 데몬이 연결을 거절했다", fail("dial tcp 10.0.0.1:2375: connect: connection refused"), true],
        ["안내가 가리키는 소켓이 없다", fail(cannot("none.sock")), false],
        ["안내가 가리키는 소켓이 있다", fail(cannot("live.sock")), true],
        ["거절 글을 냈어도 시간을 넘겼다", { ...fail(refused), timedOut: true }, true],
        ["권한이 없다", fail("permission denied while trying to connect"), true],
      ]
      for (const [why, reply, blocks] of cases) {
        const held = dockerWorktreeBlocker(
          WT,
          () => {},
          [],
          () => reply,
        )
        assert.equal(held !== null, blocks, why)
        if (held) assert.match(held, /^Docker 컨테이너 목록을 읽지 못했다/)
        assert.equal(orphanContainers(WT, false, [], () => reply).state, blocks ? "unknown" : "pass", why)
        assert.equal(orphanContainers(WT, true, [], () => reply).state, "unknown", `compose 파일이 있다: ${why}`)
      }
      // 목록을 읽었으면 경고가 함께 나와도 꺼진 것이 아니다
      const { runner } = fakeDocker({ containers: [holder({})] })
      assert.match(dockerWorktreeBlocker(WT, () => {}, [], answering(runner, "ps", { ...ok("r1"), stderr: refused })) ?? "", /runner 가 경로를 쓴다/)
    } finally {
      rmSync(top, { recursive: true, force: true })
    }
  })

  test("목록을 읽는 사이 사라진 컨테이너만 빼고 보고, 그 밖의 정보 조회 실패는 막는다", () => {
    const { runner } = fakeDocker({ containers: [holder({})] })
    const rows = runner(["container", "inspect", "r1"]).stdout
    const look = (reply: RunResult) => dockerWorktreeBlocker(WT, () => {}, [], answering(runner, "container inspect", reply)) ?? ""
    const missing = ["Error: No such object: x", "Error response from daemon: No such container: y"]
    assert.match(look({ ...fail(`${missing.join("\n")}\n`), stdout: rows }), /runner 가 경로를 쓴다/)
    assert.match(look({ ...ok(rows), stderr: "WARNING: something" }), /runner 가 경로를 쓴다/)
    // 모두 사라졌으면 출력이 비어도 막는 것이 없다
    assert.equal(look(fail(missing[0])), "")
    const failures: RunResult[] = [
      { ...fail(missing[0]), stdout: "[]", timedOut: true },
      { ...fail(""), stdout: "[]" },
      { ...fail("\n"), stdout: "[]" },
      { ...fail(`${missing[0]}\nError: context deadline exceeded`), stdout: "[]" },
      ok("[{"),
      ok("{}"),
    ]
    for (const reply of failures) assert.match(look(reply), /^Docker 컨테이너 정보/, JSON.stringify(reply))
    // 비어 있는 목록은 inspect 를 부르지 않는다
    assert.equal(blocked([]), null)
  })

  test("칸이 빠진 컨테이너 행이 섞여 있어도 나머지 컨테이너를 본다", () => {
    const { runner } = fakeDocker({ containers: [box("r1", "runner")] })
    const mounts = [null, { Type: "bind" }, { Type: "volume" }, { Type: "bind", Source: `${WT}/conf` }]
    const rows = [null, {}, { Id: "x", Config: {}, State: { Running: true } }, { Id: "r1", Name: "/runner", State: { Running: true }, Mounts: mounts }]
    assert.match(dockerWorktreeBlocker(WT, () => {}, [], answering(runner, "container inspect", ok(JSON.stringify(rows)))) ?? "", /runner 가 경로를 쓴다/)
  })

  test("주인 없는 워크트리는 볼륨이 붙은 멈춘 컨테이너가 있어도 막고, 이 작업이 지울 것이나 다른 경로의 것이면 막지 않는다", () => {
    const orphan = (containers: Container[], own: Reclaim[] = [], compose = false) => orphanContainers(WT, compose, own, fakeDocker({ containers }).runner)
    const stopped = { running: false, volumes: ["v1"] }
    assert.equal(orphan([holder({})]).state, "block")
    assert.equal(orphanContainers(`${WT}/`, false, [], fakeDocker({ containers: [compose("s", "feat-a", `${WT}/infra`, stopped)] }).runner).state, "block", "경로 끝에 빗금이 있다")
    assert.equal(orphan([compose("s", "feat-a", `${WT}/infra`, stopped)]).state, "block")
    assert.equal(orphan([box("s", "s", { ...stopped, mounts: ["/elsewhere", `${WT}/conf`] } as Partial<Container>)]).state, "block")
    const pass: [string, Container, Reclaim[]][] = [
      ["볼륨이 없다", compose("s", "feat-a", WT, { running: false }), []],
      ["다른 경로다", compose("s", "feat-b", `${WT}b`, { ...stopped, mounts: ["/elsewhere"] } as Partial<Container>), []],
      ["이 작업이 지운다", box("s", "s", { ...stopped, labels: { "orch.created": "d1", "com.docker.compose.project.working_dir": WT } }), [reclaimOf("d1")]],
    ]
    for (const [why, container, own] of pass) for (const file of [true, false]) assert.deepEqual(orphan([container], own, file), { state: "pass" }, why)
  })

  test("함께 쓴다고 적은 프로젝트의 컨테이너가 주인 없는 워크트리의 파일을 마운트하면 그 작업이 만들었어도 막는다", () => {
    const own = [reclaimOf("d1", undefined, WT)]
    const container = mounting(`${WT}/conf`, { labels: { "orch.created": "d1", "com.docker.compose.project": "shared" } })
    const state = (sharedProjects: string[]) => orphanContainers(WT, false, own, fakeDocker({ containers: [container] }).runner, { sharedProjects }).state
    assert.equal(state(["shared"]), "block")
    assert.equal(state([]), "pass")
  })

  test("볼륨 없이 주인 없는 워크트리의 파일만 마운트한 멈춘 컨테이너는 볼륨이 붙은 것으로 보지 않는다", () => {
    const { runner } = fakeDocker({ containers: [mounting(`${WT}/conf`, { running: false })] })
    assert.deepEqual(orphanContainers(WT, false, [], runner), { state: "pass" })
  })

  test("주인 없는 워크트리의 둘째 조회가 실패하면 컨테이너가 없다고 보지 않는다", () => {
    let reads = 0
    const { runner } = fakeDocker({ containers: [] })
    const later = answering(runner, "ps", () => (reads++ ? fail("permission denied") : ok()))
    assert.deepEqual(orphanContainers(WT, false, [], later), { state: "unknown", reason: "Docker 컨테이너 목록을 읽지 못했다 (permission denied)" })
  })

  test("compose 파일이 있으면 두 조회 가운데 하나만 목록을 읽지 못해도 컨테이너가 없다고 보지 않는다", () => {
    const stopped = compose("s", "feat-a", WT, { running: false, volumes: ["v1"] })
    const look = (file: boolean, containers: Container[], replies: (RunResult | null)[]) => {
      const { runner } = fakeDocker({ containers })
      let reads = 0
      return orphanContainers(WT, file, [], (args) => (args.join(" ").startsWith("ps -aq") ? replies[reads++] : null) ?? runner(args))
    }
    for (const lost of [fail("spawn docker ENOENT", 127), fail("dial unix /run/docker.sock: connect: connection refused")]) {
      for (const replies of [
        [lost, null],
        [null, lost],
      ]) {
        const why = `${lost.stderr} ${replies.indexOf(lost)}`
        const held = look(true, [], replies)
        assert.equal(held.state, "unknown", why)
        assert.ok("reason" in held && held.reason.includes(lost.stderr), why)
        assert.deepEqual(look(false, [], replies), { state: "pass" }, why)
      }
      // 첫 조회만 실패하면 도는 컨테이너는 둘째 목록에 있어도 막는 이유로 보지 않으므로, 모름이 아니면 통과한다
      assert.equal(look(true, [holder({})], [lost, null]).state, "unknown", lost.stderr)
      assert.equal(look(true, [stopped], [lost, null]).state, "block", lost.stderr)
    }
  })

  test("labeledContainers 는 orch.created 나 인덱스에 든 ID 만 고른다", () => {
    const containers = [box("a", "a", { labels: { "orch.created": "d1" } }), box("b", "b", { labels: { "orch.dispatch": "d1" } }), box("c", "c", { labels: { "orch.dispatch": "d1" } })]
    const got = labeledContainers(containers, [reclaimOf("d1", { containers: ["c"] })])
    assert.deepEqual(
      got.map((v) => v.container.id),
      ["a", "c"],
    )
  })
})

describe("짧은 출력과 크기", () => {
  test("라벨 회수 줄을 판정 줄로 바꾸고 요약은 그대로 둔다", () => {
    assert.equal(dockerShortLine("Docker 컨테이너 삭제 job (0123456789ab): 근거"), "REMOVED docker:job")
    assert.equal(dockerShortLine("Docker 이미지 지울 것 app:d1 (0123456789ab): 근거"), "WOULD-REMOVE docker:app:d1")
    assert.equal(dockerShortLine("Docker 이미지 삭제 runner-test:b: 규칙"), "REMOVED docker:runner-test:b")
    assert.equal(dockerShortLine("Docker 볼륨 남김 v1: 컨테이너 k 이 마운트한다"), "KEPT docker:v1 컨테이너 k 이 마운트한다")
    assert.equal(dockerShortLine("Docker 이미지 남김 app:d1 (0123456789ab): 컨테이너 k 이 쓴다"), "KEPT docker:app:d1 컨테이너 k 이 쓴다")
    assert.equal(dockerShortLine("라벨 없어 남김 api:latest (0123456789ab) 1.2MB"), "KEPT docker:api:latest 라벨 없어 남김 1.2MB")
    const summary = "Docker 회수 요약: 컨테이너 1 0B, 이미지 0 0B, 볼륨 0 0B. VM 디스크 파일은 줄지 않는다"
    assert.equal(dockerShortLine(summary), summary)
    assert.equal(dockerShortLine("Docker 회수 인덱스를 고치지 못했다 d1: 잠금 시간 초과"), "KEPT docker-index:d1 잠금 시간 초과")
    assert.equal(dockerShortLine("  Docker 정리 건너뜀: 데몬이 답하지 않는다"), "KEPT docker 데몬이 답하지 않는다")
    assert.equal(dockerShortLine("옮김 .orch/queue/q.out"), undefined)
  })

  test("크기를 Docker 의 10진 단위로 읽고 쓰며 모르는 크기를 밝힌다", () => {
    assert.equal(parseSize("4.553kB"), 4553)
    assert.equal(parseSize("1.2GB"), 1_200_000_000)
    assert.deepEqual(["N/A", "1.2.3GB", undefined, -1, Number.NaN, 0, 5].map(parseSize), [null, null, null, null, null, 0, 5])
    assert.equal(formatSize(999), "999B")
    assert.equal(formatSize(1_500_000), "1.5MB")
    assert.equal(sizeText([1000, null]), "1.0kB(일부 크기를 알 수 없음)")
    assert.equal(sizeText([null]), "크기를 알 수 없음")
    assert.equal(sizeText([]), "0B")
  })
  test("볼륨 크기는 Docker 가 준 수를 먼저 쓰고, 알 수 없다는 -1 이나 조회 실패는 모르는 크기로 요약한다", () => {
    const volumes = ["v1", "v2"].map((name) => ({ name, labels: { "orch.dispatch": "d1", "com.docker.compose.project": "app" } }))
    const summary = (reply: RunResult) => {
      const { lines, log } = collect()
      dockerCleanup({ apply: false, log, runner: answering(fakeDocker({ containers: [], volumes }).runner, "system df", reply), reclaim: [reclaimOf("d1")], gone: () => true })
      return lines.at(-1) ?? ""
    }
    const rows = [null, { Size: "9kB" }, { Name: "v1", Size: "1kB", UsageData: { Size: 2000 } }, { Name: "v2", UsageData: { Size: -1 } }]
    assert.match(summary(ok(JSON.stringify(rows))), /볼륨 2 2\.0kB\(일부 크기를 알 수 없음\)/)
    assert.match(summary({ ...fail("Error: timeout"), stdout: JSON.stringify(rows) }), /볼륨 2 크기를 알 수 없음/)
  })

  test("이미지를 이 머신에서 빌드했는지는 Identity 로 보고, Identity 가 없을 때만 RepoDigests 로 본다", () => {
    const [Build, Pull] = [[{ Ref: "r" }], [{ Repository: "x" }]]
    const cases: [Record<string, unknown>, boolean][] = [
      [{ Identity: { Build }, RepoDigests: ["x@y"] }, true],
      [{ Identity: { Build, Pull: [] } }, true],
      [{ Identity: { Build, Pull } }, false],
      [{ Identity: { Build: [], Pull } }, false],
      [{ Identity: { Build: [] } }, false],
      [{ Identity: { Pull } }, false],
      [{ Identity: { Pull: [] } }, false],
      [{ Identity: {} }, true],
      [{ Identity: {}, RepoDigests: ["x@y"] }, false],
      [{}, true],
    ]
    for (const [row, built] of cases) assert.equal(builtHere(row), built, JSON.stringify(row))
  })
})
