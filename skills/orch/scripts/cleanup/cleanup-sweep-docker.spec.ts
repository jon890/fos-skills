// cleanup/steps/docker.ts 의 Docker 자원 정리를 본다. 판정의 세부는 docker.spec.ts 가 본다.
// 가짜 실행 파일, 상태와 공통 도우미는 fixtures/cleanup-sweep.ts 가 소유한다. 여기서는 docker 만 상태를 가진 가짜로 바꾼다.

import assert from "node:assert/strict"
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { beforeEach, describe, test } from "node:test"
import { linkBin } from "../../../../modules/testkit/fake-bin.ts"
import { fx, has, runSweep, runSweepFull } from "../../tests/fixtures/cleanup-sweep.ts"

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
