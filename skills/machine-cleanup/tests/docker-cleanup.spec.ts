// docker_cleanup 의 명령 경계 테스트(REQ2, REQ4). docker 는 가짜 실행 파일이라 실제 이미지와 빌드 캐시를 지우지 않는다.

import assert from "node:assert/strict"
import { rmSync } from "node:fs"
import { join } from "node:path"
import { describe, test } from "node:test"
import type { FakeRule } from "../../../modules/testkit/fake-bin.ts"
import { Sandbox, write } from "./helpers.ts"
import { buildCacheBytes, settleBuilderPrune } from "../scripts/docker_cleanup.ts"
import { makeRow, type Row } from "./runtimes-helpers.ts"

const LOCAL = "unix:///Users/x/.docker/run/docker.sock"

const D = "d".repeat(12)

const sha = (c: string) => `sha256:${c.repeat(64)}`

// ref 로 이미지를 조회한 답. 태그까지 물었을 때만 tags(docker 가 낸 글자 그대로)를 붙인다
const inspected = (ref: string, c: string, tags = "[]"): FakeRule[] => [
  { args: ["image", "inspect", "{{.Id}}", ref], stdout: `${sha(c)}\n` },
  { args: ["image", "inspect", ref], stdout: `${sha(c)} ${tags}\n` },
]

const ROWS: Row[] = [
  makeRow("docker-desktop", "docker-desktop", "Docker Desktop", { context: "desktop-linux" }),
  makeRow("orbstack", "orbstack", "OrbStack", { context: "orbstack" }),
  makeRow("remote:prod", "remote", "이 맥 밖의 엔진", { local: false, context: "prod" }),
  makeRow("docker-desktop-x", "docker-desktop", "Docker Desktop", { context: null }),
]

const IDS: Record<string, string> = {
  "alpine:3": "1",
  abc123def456: "2",
  "bad:1": "3",
  "good:1": "4",
  "a:1": "5",
  "alpine:latest": "a",
  "old:1.0": "b",
  "mine:dev": "c",
  [D]: "d",
  "app:1": "e",
  "app:latest": "e",
  "other:1": "f",
}

function setup(endpoints: Record<string, string> = { "desktop-linux": LOCAL, orbstack: LOCAL, prod: "ssh://deploy@prod.example.com" }, extra: FakeRule[] = []) {
  const box = new Sandbox()
  // 이미지 ID 조회. 짧은 ID 는 그 ID 로, 태그는 IDS 표로 답한다
  const rules: FakeRule[] = [
    ...extra,
    ...Object.entries(IDS).flatMap(([ref, c]) => inspected(ref, c)),
    ...Object.entries(endpoints).map(([name, host]) => ({ args: ["context", "inspect", name], stdout: `${host}\n` })),
    { args: ["builder", "prune"], stdout: "Total: 1GB\n" },
    { args: ["rmi"] },
  ]
  const docker = box.fake("docker", rules)
  const file = write(join(box.root, "r.json"), JSON.stringify({ runtimes: ROWS }))
  // 런타임마다 context 가 다르므로 조사 파일도 런타임에 맞춘다
  const survey = (id: string) => {
    const context = ROWS.find((r) => r.id === id)?.context ?? undefined
    return write(join(box.root, "all.json"), JSON.stringify({ context, images: Object.entries(IDS).map(([ref, c]) => ({ class: "미사용", rmi: ref, size_bytes: 1, id: c.repeat(12) })) }))
  }
  // 옵션은 위치 인자 앞에 둔다. rest 의 `--apply` 는 앞으로 옮긴다
  const run = (id: string, rest: string[]) =>
    box.run("docker_cleanup", ["--runtime", id, ...(rest.includes("rmi") ? ["--images-json", survey(id)] : []), ...rest.filter((a) => a === "--apply"), file, ...rest.filter((a) => a !== "--apply")])
  // 이미지 ID 조회는 읽기라 뺀다
  const sent = () =>
    docker
      .calls()
      .map((c) => c.argv)
      .filter((a) => a[0] === "--context" && a[2] !== "image")
  return { box, docker, file, run, sent }
}

describe("이미지와 빌드 캐시 삭제", () => {
  test("dry-run 은 보낼 명령만 보이고 docker 삭제 명령을 부르지 않는다", () => {
    const { run, sent } = setup()
    const done = run("docker-desktop", ["rmi", "alpine:3", "abc123def456"])
    assert.equal(done.code, 0, done.stderr)
    assert.equal(
      done.stdout,
      "## dry-run (변경 없음, 실제 삭제는 --apply)\n런타임: Docker Desktop(docker-desktop), context: desktop-linux\n[삭제 예정] docker --context desktop-linux rmi alpine:3\n[삭제 예정] docker --context desktop-linux rmi abc123def456\n",
    )
    assert.deepEqual(sent(), [])
  })

  test("--apply 는 REF 마다 따로, 승인한 런타임의 context 로만 rmi 를 보낸다", () => {
    const { run, sent } = setup()
    const done = run("orbstack", ["--apply", "rmi", "alpine:3", "abc123def456"])
    assert.equal(done.code, 0, done.stderr)
    assert.deepEqual(sent(), [
      ["--context", "orbstack", "rmi", "alpine:3"],
      ["--context", "orbstack", "rmi", "abc123def456"],
    ])
    assert.ok(done.stdout.startsWith("## 실행\n"))
  })

  test("builder-prune 은 -af 로 그 context 에 한 번 보낸다", () => {
    const { run, sent } = setup()
    const done = run("docker-desktop", ["--apply", "builder-prune"])
    assert.equal(done.code, 0, done.stderr)
    assert.deepEqual(sent(), [["--context", "desktop-linux", "builder", "prune", "-af"]])
    assert.ok(done.stdout.includes("[삭제] docker --context desktop-linux builder prune -af\nTotal: 1GB\n"))
  })

  test("명령이 실패하면 그 줄을 실패로 보이고 나머지를 계속하며 종료 코드 1 이다", () => {
    const { run, sent } = setup(undefined, [{ args: ["rmi", "bad:1"], stderr: "Error: No such image: bad:1", code: 1 }])
    const done = run("docker-desktop", ["--apply", "rmi", "bad:1", "good:1"])
    assert.equal(done.code, 1)
    assert.ok(done.stdout.includes("[실패] docker --context desktop-linux rmi bad:1  Error: No such image: bad:1\n"), done.stdout)
    assert.equal(sent().length, 2)
  })
})

describe("이 맥 밖의 엔진은 거부한다", () => {
  test("맥 안이라는 표시와 종류 가운데 하나만 원격이어도 5 이고 docker 를 부르지 않는다", () => {
    const { box, docker, file } = setup()
    for (const change of [{ local: false }, { kind: "remote" }]) {
      write(file, JSON.stringify({ runtimes: [{ ...ROWS[0], ...change }] }))
      assert.equal(box.run("docker_cleanup", ["--runtime", "docker-desktop", "--apply", file, "builder-prune"]).code, 5, JSON.stringify(change))
    }
    assert.deepEqual(docker.calls(), [])
  })

  test("조사 파일에서 원격인 런타임은 dry-run 도 --apply 도 5 이고 docker 를 부르지 않는다", () => {
    const { run, docker } = setup()
    for (const rest of [
      ["rmi", "a:1"],
      ["--apply", "rmi", "a:1"],
      ["--apply", "builder-prune"],
    ]) {
      const done = run("remote:prod", rest)
      assert.equal(done.code, 5, done.stderr)
      assert.ok(done.stderr.includes("이 맥 밖의 엔진이다"))
    }
    assert.deepEqual(docker.calls(), [])
  })

  test("조사 뒤 context 가 ssh 나 tcp 엔진을 가리키게 바뀌었으면 5 이고 삭제 명령을 보내지 않는다", () => {
    for (const host of ["ssh://deploy@prod.example.com", "tcp://10.0.0.5:2376", ""]) {
      const { run, docker } = setup({ "desktop-linux": host })
      const done = run("docker-desktop", ["--apply", "rmi", "a:1"])
      assert.equal(done.code, 5, `${host}: ${done.stderr}`)
      assert.ok(done.stderr.includes("이 맥의 unix 소켓이 아니다"))
      assert.ok(
        docker.calls().every((c) => c.argv[0] === "context"),
        "엔드포인트를 읽는 호출 말고는 부르지 않는다",
      )
    }
  })

  test("엔드포인트를 읽지 못하면 4 로 닫는다", () => {
    const { docker, run } = setup()
    docker.setRules([{ args: ["context", "inspect"], stderr: "context not found", code: 1 }, { args: ["rmi"] }])
    const done = run("docker-desktop", ["--apply", "rmi", "a:1"])
    assert.equal(done.code, 4)
    assert.ok(done.stderr.startsWith("docker 를 쓸 수 없다: context not found"))
    assert.ok(docker.calls().every((c) => c.argv[0] === "context"))
  })
})

describe("입력 오류는 docker 를 부르기 전에 2 다", () => {
  test("없는 런타임, context 없는 런타임, 모르는 동작, REF 개수, -로 시작하는 REF", () => {
    const { run, docker } = setup()
    const cases: [string, string[], string][] = [
      ["nope", ["builder-prune"], "런타임 nope 가 조사 파일에 없다"],
      ["nope", ["rmi", "a:1"], "런타임 nope 가 조사 파일에 없다"],
      ["docker-desktop-x", ["builder-prune"], "context 가 없어 대상 엔진을 정할 수 없다"],
      ["orbstack", ["prune"], "동작은 builder-prune, rmi 중 하나다"],
      ["orbstack", ["rmi"], "rmi 는 --class 와 REF 가운데 하나만 준다"],
      ["orbstack", ["builder-prune", "a:1"], "builder-prune 은 REF, --images-json, --class 를 받지 않는다"],
      ["orbstack", ["rmi", "--", "-f", "a:1"], "REF 가 -로 시작한다(-f)"],
    ]
    for (const [id, rest, message] of cases) {
      const done = run(id, rest)
      assert.equal(done.code, 2, `${id} ${rest.join(" ")}: ${done.stderr}`)
      assert.ok(done.stderr.includes(message), done.stderr)
    }
    assert.deepEqual(docker.calls(), [])
  })
})

describe("이미지 조사 파일로 rmi", () => {
  const IMAGES = [
    { class: "사용 중", size: "8MB", size_bytes: 8_000_000, ref: "alpine:latest", rmi: "alpine:latest", id: "a".repeat(12), created: "", created_since: "" },
    { class: "미사용", size: "300MB", size_bytes: 300_000_000, ref: "old:1.0", rmi: "old:1.0", id: "b".repeat(12), created: "", created_since: "" },
    { class: "확인 필요(최근 생성)", size: "1GB", size_bytes: 1_000_000_000, ref: "mine:dev", rmi: "mine:dev", id: "c".repeat(12), created: "", created_since: "" },
    { class: "미사용", size: "1.2GB", size_bytes: 1_200_000_000, ref: "<none>", rmi: "d".repeat(12), id: "d".repeat(12), created: "", created_since: "" },
  ]

  function withFile(context: string | null = "desktop-linux", images: unknown[] = IMAGES) {
    const s = setup()
    const imagesFile = write(join(s.box.root, "images.json"), JSON.stringify({ ...(context ? { context } : {}), recent_hours: 24, images }))
    // 옵션은 위치 인자(RUNTIMES_JSON, 동작) 앞에 둔다
    const runOpts = (id: string, opts: string[], rest: string[]) => s.box.run("docker_cleanup", ["--runtime", id, ...opts, s.file, ...rest])
    const runFile = (id: string, cls: string, opts: string[] = []) => runOpts(id, ["--images-json", imagesFile, "--class", cls, ...opts], ["rmi"])
    return { ...s, imagesFile, runFile, runOpts }
  }

  test("dry-run 은 그 분류의 rmi 값만 명령으로 보이고 개수와 합계를 적는다", () => {
    const { runFile, sent } = withFile()
    const done = runFile("docker-desktop", "미사용")
    assert.equal(done.code, 0, done.stderr)
    assert.equal(
      done.stdout,
      "## dry-run (변경 없음, 실제 삭제는 --apply)\n런타임: Docker Desktop(docker-desktop), context: desktop-linux\n" +
        "대상: 이미지 조사 파일의 미사용 2개, 합계 최대 1.5GB\n" +
        `[삭제 예정] docker --context desktop-linux rmi old:1.0\n[삭제 예정] docker --context desktop-linux rmi ${"d".repeat(12)}\n`,
    )
    assert.deepEqual(sent(), [])
  })

  test("태그가 둘인 이미지는 dry-run 합계에서 한 번만 센다", () => {
    const shared = "e".repeat(12)
    const images = [
      { class: "미사용", size: "300MB", size_bytes: 300_000_000, ref: "app:1", rmi: "app:1", id: shared, created: "", created_since: "" },
      { class: "미사용", size: "300MB", size_bytes: 300_000_000, ref: "app:latest", rmi: "app:latest", id: shared, created: "", created_since: "" },
      { class: "미사용", size: "1.2GB", size_bytes: 1_200_000_000, ref: "other:1", rmi: "other:1", id: "f".repeat(12), created: "", created_since: "" },
      { class: "미사용", size: "10MB", size_bytes: 10_000_000, ref: "no-id:1", rmi: "no-id:1", created: "", created_since: "" },
      { class: "미사용", size: "10MB", size_bytes: 10_000_000, ref: "no-id:2", rmi: "no-id:2", created: "", created_since: "" },
    ]
    const { runFile } = withFile("desktop-linux", images)
    const done = runFile("docker-desktop", "미사용")
    assert.equal(done.code, 0, done.stderr)
    // 같은 id 300MB 는 한 번, 다른 이미지 1.2GB, id 없는 두 행은 각각 10MB. 300+1200+10+10 = 1520MB → 1.5GB
    assert.ok(done.stdout.includes("대상: 이미지 조사 파일의 미사용 5개, 합계 최대 1.5GB\n"), done.stdout)
    assert.ok(done.stdout.includes("[건너뜀] docker --context desktop-linux rmi no-id:1  조사 파일에 이미지 ID 가 없다\n"), done.stdout)
    assert.ok(done.stdout.includes("rmi app:1\n") && done.stdout.includes("rmi app:latest\n"), done.stdout)
  })

  test("--apply 는 그 분류의 이미지마다 rmi 를 따로 보낸다", () => {
    const { runFile, sent } = withFile()
    const done = runFile("docker-desktop", "확인 필요(최근 생성)", ["--apply"])
    assert.equal(done.code, 0, done.stderr)
    assert.deepEqual(sent(), [["--context", "desktop-linux", "rmi", "mine:dev"]])
  })

  test("조사 뒤 태그가 다른 이미지로 옮겨 갔거나 ID 를 확인하지 못하면 건너뛰고 알린다", () => {
    for (const [rule, reason] of [
      [{ stdout: `sha256:${"9".repeat(64)}\n` }, `조사 뒤 다른 이미지를 가리킨다(조사 ${"b".repeat(12)}, 지금 ${"9".repeat(12)})`],
      [{ stderr: "daemon gone", code: 1 }, "지금 이미지 ID 를 확인하지 못함: daemon gone"],
      [{ stdout: "" }, "지금 이미지 ID 를 확인하지 못함"],
      [{ stdout: `sha256:${"b".repeat(65)}\n` }, "지금 이미지 ID 를 확인하지 못함"],
      [{ stdout: `x sha256:${"b".repeat(64)}\n` }, "지금 이미지 ID 를 확인하지 못함"],
    ] as const) {
      const s = setup(undefined, [{ args: ["image", "inspect", "old:1.0"], ...rule }])
      const file = write(join(s.box.root, "images.json"), JSON.stringify({ context: "desktop-linux", images: IMAGES }))
      for (const pick of [
        ["--class", "미사용", s.file, "rmi"],
        [s.file, "rmi", "old:1.0"],
      ]) {
        const done = s.box.run("docker_cleanup", ["--runtime", "docker-desktop", "--apply", "--images-json", file, ...pick])
        assert.equal(done.code, 0, done.stderr)
        assert.ok(done.stdout.includes(`[건너뜀] docker --context desktop-linux rmi old:1.0  ${reason}\n`), done.stdout)
      }
      assert.deepEqual(s.sent(), [["--context", "desktop-linux", "rmi", D]])
    }
  })

  describe("이미지 ID 로 고른 이미지의 태그", () => {
    // 조사 때 ref 로 보인 이미지 하나를 ID 로 지운다. tags 는 지금의 태그다
    const removeById = (ref: string | undefined, tags: string, opts: string[] = ["--apply"], byRef = false) => {
      const s = setup(undefined, inspected(D, "d", tags))
      const file = write(join(s.box.root, "images.json"), JSON.stringify({ context: "desktop-linux", images: [{ class: "미사용", ref, rmi: D, id: D, size_bytes: 1 }] }))
      const pick = byRef ? [s.file, "rmi", D] : ["--class", "미사용", s.file, "rmi"]
      const done = s.box.run("docker_cleanup", ["--runtime", "docker-desktop", ...opts, "--images-json", file, ...pick])
      assert.equal(done.code, 0, done.stderr)
      return { done, sent: s.sent() }
    }
    const RMI = ["--context", "desktop-linux", "rmi", D]

    test("조사 때 이름이 없던 이미지에 태그가 붙었으면 지우지 않고 이유를 알린다", () => {
      for (const byRef of [false, true]) {
        for (const opts of [[], ["--apply"]]) {
          const { done, sent } = removeById("<none>", '["keep:1"]', opts, byRef)
          assert.deepEqual(sent, [])
          assert.ok(done.stdout.includes(`[건너뜀] docker ${RMI.join(" ")}  조사 뒤 태그가 붙었다(keep:1)\n`), done.stdout)
        }
      }
      // 조사 때부터 있던 태그 말고 새 태그가 더 붙은 이미지와, 그때의 태그를 모르는 조사 파일도 같다
      for (const [ref, tags] of [
        ["app:1", '["app:1","keep:1"]'],
        ["alpine:<none>", '["localhost:5000/keep:1"]'],
        [undefined, '["keep:1"]'],
      ] as const) {
        const { done, sent } = removeById(ref, tags)
        assert.deepEqual(sent, [], `${ref}: ${done.stdout}`)
        assert.ok(done.stdout.includes("조사 뒤 태그가 붙었다("), done.stdout)
      }
    })

    test("앞 이미지를 지우는 사이에 붙은 태그도 본다", () => {
      const s = setup()
      const other = "e".repeat(12)
      let tagged = false
      const removed: string[] = []
      // 가짜 실행 파일은 여러 테스트가 원본 하나를 하드 링크로 나눠 쓴다. 덮어쓰지 않게 링크를 먼저 지운다
      rmSync(s.docker.path)
      s.box.builtin("docker", ({ args }) => {
        const ref = args.at(-1)!
        if (args[0] === "context") return { stdout: `${LOCAL}\n` }
        if (args.includes("inspect")) return { stdout: args.includes("{{.Id}}") ? `${sha(ref[0])}\n` : `${sha(ref[0])} ${tagged && ref === other ? '["keep:1"]' : "[]"}\n` }
        removed.push(ref)
        tagged = true
        return {}
      })
      const images = [D, other].map((id) => ({ class: "미사용", ref: "<none>", rmi: id, id, size_bytes: 1 }))
      const file = write(join(s.box.root, "images.json"), JSON.stringify({ context: "desktop-linux", images }))
      const done = s.box.run("docker_cleanup", ["--runtime", "docker-desktop", "--apply", "--images-json", file, "--class", "미사용", s.file, "rmi"])
      assert.equal(done.code, 0, done.stderr)
      assert.deepEqual(removed, [D], done.stdout)
    })

    test("태그가 조사 때와 같으면 지운다. 태그가 아닌 digest 이름은 새 태그로 보지 않는다", () => {
      const digest = `@${sha("9")}`
      for (const [ref, tags] of [
        ["<none>", "[]"],
        ["<none>", "null"],
        ["<none>", '["<none>:<none>"]'],
        ["alpine:<none>", `["alpine${digest}"]`],
        ["app:1", '["app:1"]'],
        ["app:1", `["app:1${digest}"]`],
        ["app:1", "[]"],
        [undefined, "[]"],
      ] as const) {
        const { done, sent } = removeById(ref, tags)
        assert.deepEqual(sent, [RMI], `${ref} ${tags}: ${done.stdout}`)
      }
    })

    test("태그를 읽지 못하면 지우지 않는다", () => {
      for (const tags of ["", "<no value>", "{}", '"keep:1"', "[1]", '["keep:1"']) {
        const { done, sent } = removeById("<none>", tags)
        assert.deepEqual(sent, [], tags)
        assert.ok(done.stdout.includes("지금 태그를 확인하지 못함\n"), `${tags}: ${done.stdout}`)
      }
    })
  })

  test("태그로 고른 이미지는 다른 태그가 더 붙었어도 그 태그를 지운다", () => {
    const s = setup(undefined, inspected("old:1.0", "b", '["old:1.0","keep:1"]'))
    const file = write(join(s.box.root, "images.json"), JSON.stringify({ context: "desktop-linux", images: [IMAGES[1]] }))
    const done = s.box.run("docker_cleanup", ["--runtime", "docker-desktop", "--apply", "--images-json", file, s.file, "rmi", "old:1.0"])
    assert.equal(done.code, 0, done.stderr)
    assert.deepEqual(s.sent(), [["--context", "desktop-linux", "rmi", "old:1.0"]])
  })

  test("조사 파일에 이미지 ID 가 비었으면 지우지 않고, 합계에는 행마다 더한다", () => {
    const row = { class: "미사용", size_bytes: 10_000_000 }
    const { runFile, docker, sent } = withFile("desktop-linux", [
      { ...row, rmi: "a:1", id: null },
      { ...row, rmi: "good:1", id: "" },
      { ...row, rmi: "bad:1" },
      { class: "미사용", rmi: "old:1.0", id: "b".repeat(12), size_bytes: null },
      { class: "미사용", rmi: "mine:dev", id: "c".repeat(12) },
    ])
    const done = runFile("docker-desktop", "미사용", ["--apply"])
    assert.equal(done.code, 0, done.stderr)
    assert.ok(done.stdout.includes("미사용 5개, 합계 최대 30.0MB\n"), done.stdout)
    assert.equal(done.stdout.split("조사 파일에 이미지 ID 가 없다\n").length, 4, done.stdout)
    assert.deepEqual(sent(), [
      ["--context", "desktop-linux", "rmi", "old:1.0"],
      ["--context", "desktop-linux", "rmi", "mine:dev"],
    ])
    assert.deepEqual(docker.calls().find((c) => c.argv[2] === "image")?.argv, ["--context", "desktop-linux", "image", "inspect", "--format", "{{.Id}}", "old:1.0"])
  })

  test("--class 를 거듭 주면 두 분류를 한 번에 지운다", () => {
    const { runOpts, imagesFile, sent } = withFile()
    const opts = ["--images-json", imagesFile, "--class", "미사용", "--class", "확인 필요(최근 생성)"]
    const dry = runOpts("docker-desktop", opts, ["rmi"])
    assert.equal(dry.code, 0, dry.stderr)
    assert.ok(dry.stdout.includes("대상: 이미지 조사 파일의 미사용, 확인 필요(최근 생성) 3개, 합계 최대 2.5GB"), dry.stdout)
    assert.deepEqual(sent(), [])
    const done = runOpts("docker-desktop", ["--apply", ...opts], ["rmi"])
    assert.equal(done.code, 0, done.stderr)
    assert.deepEqual(sent(), [
      ["--context", "desktop-linux", "rmi", "old:1.0"],
      ["--context", "desktop-linux", "rmi", "mine:dev"],
      ["--context", "desktop-linux", "rmi", "d".repeat(12)],
    ])
  })

  test("--class 를 거듭 줄 때 `사용 중` 이 하나라도 섞이면 2 이고 docker 를 부르지 않는다", () => {
    const { runOpts, imagesFile, docker } = withFile()
    const done = runOpts("docker-desktop", ["--apply", "--images-json", imagesFile, "--class", "미사용", "--class", "사용 중"], ["rmi"])
    assert.equal(done.code, 2, done.stderr)
    assert.ok(done.stderr.includes("invalid choice"), done.stderr)
    assert.deepEqual(docker.calls(), [])
  })

  test("그 분류의 이미지가 없으면 docker 를 부르지 않고 0 이다", () => {
    const { runFile, docker } = withFile("desktop-linux", [IMAGES[0]])
    const done = runFile("docker-desktop", "미사용", ["--apply"])
    assert.equal(done.code, 0, done.stderr)
    assert.equal(done.stdout, "이미지 조사 파일에 미사용 이미지가 없다. 보낼 명령이 없다\n")
    assert.deepEqual(docker.calls(), [])
  })

  test("파일의 context 가 런타임의 context 와 다르면 2 이고 docker 를 부르지 않는다", () => {
    for (const context of ["orbstack", null]) {
      const { runFile, docker } = withFile(context)
      const done = runFile("docker-desktop", "미사용", ["--apply"])
      assert.equal(done.code, 2, done.stderr)
      assert.ok(done.stderr.includes("이미지 조사 파일의 context"), done.stderr)
      assert.deepEqual(docker.calls(), [])
    }
  })

  test("조합이 맞지 않거나 형식이 틀리면 2 이고 docker 를 부르지 않는다", () => {
    const { runOpts, imagesFile, box, docker } = withFile()
    const broken = write(join(box.root, "broken.json"), JSON.stringify({ images: [{ class: "미사용" }] }))
    const cases: [string[], string[], string][] = [
      [["--images-json", imagesFile], ["rmi"], "--class 와 REF 가운데 하나만 준다"],
      [["--class", "미사용"], ["rmi"], "--images-json 이 필요하다"],
      [[], ["rmi", "old:1.0"], "--images-json 이 필요하다"],
      [["--images-json", imagesFile], ["rmi", "unseen:1"], "이미지 조사 파일에 없는 REF 다(unseen:1)"],
      [["--images-json", imagesFile, "--class", "미사용"], ["rmi", "old:1.0"], "--class 와 REF 가운데 하나만 준다"],
      [["--images-json", imagesFile, "--class", "미사용"], ["builder-prune"], "builder-prune 은 REF"],
      [["--images-json", imagesFile, "--class", "사용 중"], ["rmi"], "invalid choice"],
      [["--images-json", broken, "--class", "미사용"], ["rmi"], "docker_images.ts --json-out 형식이 아니다"],
      [["--images-json", join(box.root, "none.json"), "--class", "미사용"], ["rmi"], "입력을 읽을 수 없다"],
      [["--images-json", imagesFile], ["builder-prune"], "builder-prune 은 REF"],
      [["--class", "미사용"], ["builder-prune"], "builder-prune 은 REF"],
    ]
    // 값 하나만 꼴이 틀린 파일. 나머지 이미지까지 지우지 않는다
    for (const [i, change] of [{ class: 1 }, { rmi: 1 }, { size_bytes: "1" }, { id: 1 }, { ref: 1 }].entries()) {
      const wrong = write(join(box.root, `wrong${i}.json`), JSON.stringify({ context: "desktop-linux", images: [IMAGES[1], { ...IMAGES[3], ...change }] }))
      cases.push([["--apply", "--images-json", wrong, "--class", "미사용"], ["rmi"], "docker_images.ts --json-out 형식이 아니다"])
    }
    const context = write(join(box.root, "context.json"), JSON.stringify({ context: 1, images: IMAGES }))
    cases.push([["--images-json", context, "--class", "미사용"], ["rmi"], "docker_images.ts --json-out 형식이 아니다"])
    for (const [opts, rest, message] of cases) {
      const done = runOpts("docker-desktop", opts, rest)
      const label = [...opts, ...rest].join(" ")
      assert.equal(done.code, 2, `${label}: ${done.stderr}`)
      assert.ok(done.stderr.includes(message), `${label}: ${done.stderr}`)
    }
    const none = box.run("docker_cleanup", ["--runtime", "docker-desktop", join(box.root, "none.json"), "builder-prune"])
    assert.equal(none.code, 2, none.stderr)
    assert.deepEqual(docker.calls(), [])
  })
})

describe("builder prune 의 시간 제한", () => {
  const SHOWN = "docker --context desktop-linux builder prune -af"
  const timeout = { code: -9, stdout: "", stderr: "", failure: "timeout" as const, message: "timed out after 1800 seconds" }
  const df = (size: string) => () => [JSON.stringify({ Type: "Images", Size: "5GB" }), JSON.stringify({ Type: "Build Cache", Size: size })].join("\n") + "\n"

  test("시간 제한에 걸려도 다시 읽은 빌드 캐시가 0B 면 성공이다", () => {
    const [ok, text] = settleBuilderPrune(SHOWN, timeout, df("0B"))
    assert.equal(ok, true)
    assert.ok(text.startsWith(`[삭제] ${SHOWN}\n`) && text.includes("0B 라 정리된 것으로 본다"), text)
  })

  test("남은 빌드 캐시가 있거나 다시 읽지 못하면 실패이고 이유를 적는다", () => {
    const left = settleBuilderPrune(SHOWN, timeout, df("1.2GB"))
    assert.equal(left[0], false)
    assert.ok(left[1].startsWith(`[실패] ${SHOWN}  timed out after 1800 seconds. 남은 빌드 캐시: 1.2GB`), left[1])
    const unread = settleBuilderPrune(SHOWN, timeout, () => {
      throw new Error("daemon gone")
    })
    assert.equal(unread[0], false)
    assert.ok(unread[1].includes("남은 빌드 캐시를 다시 읽지 못했다: daemon gone"), unread[1])
    const noRow = settleBuilderPrune(SHOWN, timeout, () => "")
    assert.ok(!noRow[0] && noRow[1].includes("남은 빌드 캐시: 읽지 못함"), noRow[1])
  })

  test("성공과 시간 초과가 아닌 실패는 다시 읽지 않는다", () => {
    const never = () => {
      throw new Error("부르면 안 된다")
    }
    assert.deepEqual(settleBuilderPrune(SHOWN, { ...timeout, code: 0, failure: null, stdout: "Total: 1GB\n" }, never), [true, `[삭제] ${SHOWN}\nTotal: 1GB\n`])
    assert.deepEqual(settleBuilderPrune(SHOWN, { ...timeout, code: 1, failure: null, stderr: "boom\n" }, never), [false, `[실패] ${SHOWN}  boom\n`])
  })

  test("명령이 시간 제한에 걸리면 같은 context 의 빌드 캐시를 다시 읽어, 0B 일 때만 0 으로 끝난다", () => {
    for (const [prune, size, code, shown] of [
      [{ timeout: true }, "0B", 0, "[삭제]"],
      [{ timeout: true }, "1.2GB", 1, "[실패]"],
      [{ code: 1, stderr: "boom" }, "0B", 1, "[실패]"],
    ] as const) {
      const s = setup()
      const calls: string[][] = []
      s.box.builtin("docker", ({ args }) => {
        calls.push(args)
        if (args.includes("prune")) return prune
        return { stdout: args.includes("df") ? `\n${df(size)()}` : `${LOCAL}\n` }
      })
      const done = s.run("docker-desktop", ["--apply", "builder-prune"])
      assert.equal(done.code, code, done.stdout + done.stderr)
      assert.ok(done.stdout.includes(`${shown} ${SHOWN}`), done.stdout)
      assert.deepEqual(calls.slice(2), "timeout" in prune ? [["--context", "desktop-linux", "system", "df", "--format", "{{json .}}"]] : [])
    }
  })

  test("buildCacheBytes 는 Build Cache 줄의 크기를 바이트로 읽는다", () => {
    assert.equal(buildCacheBytes(df("38.7GB")()), 38_700_000_000)
    assert.equal(buildCacheBytes(""), null)
  })
})
