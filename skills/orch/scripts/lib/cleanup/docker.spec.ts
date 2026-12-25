import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, test } from "node:test"
import { ConfigError } from "../config.ts"
import {
  dockerCleanup,
  dockerRules,
  dockerShortLine,
  dockerWorktreeBlocker,
  finishedReclaims,
  formatSize,
  labeledContainers,
  parseSize,
  reclaimCandidates,
  ruleContainers,
  ruleImages,
  sizeText,
  worktreeContainers,
} from "./docker.ts"
import type { Container, Image, Reclaim, Runner } from "./docker.ts"
import type { DockerIndex, DockerResources } from "./docker-index.schema.ts"
import type { RunResult } from "../proc.ts"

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

type Info = { id: string; tags?: string[]; labels?: Record<string, string>; size?: number; digests?: string[]; identity?: unknown }
type Vol = { name: string; labels: Record<string, string>; size?: string }
type State = { containers: Container[]; images?: Image[]; networks?: { id: string; name: string; project: string }[]; infos?: Info[]; volumes?: Vol[]; sizes?: Record<string, number>; daemon?: string }

// docker 를 부르지 않고 상태 객체로 답하는 runner. 부른 인자를 calls 에 남긴다
function fakeDocker(state: State) {
  const calls: string[][] = []
  const missing = (kind: string, ids: string[]) => ids.map((id) => `Error response from daemon: No such ${kind}: ${id}`).join("\n")
  const runner: Runner = (args) => {
    calls.push(args)
    const [cmd, sub] = args
    if (cmd === "info") return ok(state.daemon ?? DAEMON)
    if (cmd === "ps") return ok(state.containers.map((c) => c.id).join("\n"))
    if (cmd === "container" && sub === "inspect") {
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
    if (cmd === "image" && sub === "inspect" && args.includes("--format")) return ok((state.images ?? []).map((i) => `${i.id}\t${i.created}`).join("\n"))
    if (cmd === "image" && sub === "inspect") {
      const ids = args.slice(2)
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
          .map((v) => v.name)
          .join("\n"),
      )
    }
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

test("이미지의 최근 순서는 시간대가 달라도 시각으로 정하고, 만든 시각을 모르는 이미지는 남긴다", () => {
  const rules = dockerRules({ docker: { images: [{ repository: "app" }] } }).images
  const image = (tag: string, created: string): Image => ({ repository: "app", tag, id: `sha256:${tag}`, created })
  const verdicts = ruleImages([image("seoul", "2026-12-24T09:00:00.1+09:00"), image("utc", "2026-12-24T02:00:00Z"), image("unknown", ""), image("zero", "0001-01-01T00:00:00Z")], [], rules)
  assert.deepEqual(Object.fromEntries(verdicts.map((v) => [v.image.tag, v.remove])), { utc: false, seoul: true, unknown: false, zero: false })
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

  test("워크트리도 규칙도 없으면 docker 를 부르지 않는다", () => {
    const { runner, calls } = fakeDocker({ containers: [] })
    dockerCleanup({ apply: true, log: () => {}, runner })
    assert.deepEqual(calls, [])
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

  test("인덱스 없는 dispatch 의 볼륨을 남기면 인덱스를 만들어 다음 정리가 다시 본다", () => {
    const state: State = { containers: [box("k", "keeper", { image: "x", volumes: ["v1"] })], volumes: [{ name: "v1", labels: { "orch.dispatch": "d1" } }] }
    const { runner } = fakeDocker(state)
    const index = fakeIndex([])
    dockerCleanup({ apply: true, log: () => {}, runner, reclaim: [reclaimOf("d1")], updateIndex: index.update, gone: () => true })
    assert.deepEqual(index.store.get("d1")?.resources.volumes, ["v1"])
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
    const only = reclaimCandidates("/repo", { worktree: "/repo/worktrees/b", indexes: [], launches: [{ dispatch: "d2", worktree: "/repo/worktrees/b" }] })
    assert.deepEqual(
      only.map((r) => r.dispatch),
      ["d2"],
    )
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
  })

  test("크기를 Docker 의 10진 단위로 읽고 쓰며 모르는 크기를 밝힌다", () => {
    assert.equal(parseSize("4.553kB"), 4553)
    assert.equal(parseSize("1.2GB"), 1_200_000_000)
    assert.equal(parseSize("N/A"), null)
    assert.equal(formatSize(999), "999B")
    assert.equal(formatSize(1_500_000), "1.5MB")
    assert.equal(sizeText([1000, null]), "1.0kB(일부 크기를 알 수 없음)")
    assert.equal(sizeText([null]), "크기를 알 수 없음")
    assert.equal(sizeText([]), "0B")
  })
})
