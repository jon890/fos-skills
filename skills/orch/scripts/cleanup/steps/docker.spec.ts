// 미리 보기의 Docker 단계가 지울 예정인 워크트리의 자원까지 내는지 본다. 실제로 지우는 쪽은 cleanup-sweep-docker.spec.ts 와 remove-worktree 테스트가 본다.
// docker 는 상태를 가진 가짜로 바꾼다. 실제 데몬은 부르지 않는다.

import assert from "node:assert/strict"
import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { beforeEach, describe } from "node:test"
import { linkBin } from "../../../../../modules/testkit/fake-bin.ts"
import { DEFAULT_DOCKER_CONTEXT, exists, finishedVerify, fx, git, has, lacks, runSweep, squashMerge, worktree } from "../../../tests/fixtures/cleanup-sweep.ts"
import { test } from "../../../tests/helpers/repo-path-test.ts"

let stateFile: string

type Labels = Record<string, string>

function docker(containers: { id: string; labels: Labels }[]): void {
  const rows = containers.map(({ id, labels }) => ({ Id: id, Name: `/${id}`, Image: "sha256:base", State: { Running: false }, Config: { Labels: labels } }))
  writeFileSync(stateFile, JSON.stringify({ containers: rows, calls: [] }))
}

const composeIn = (path: string): Labels => ({ "com.docker.compose.project": "app", "com.docker.compose.project.working_dir": path })
const createdBy = (dispatch: string): Labels => ({ "orch.dispatch": dispatch, "orch.created": dispatch })

function index(dispatch: string, path: string): void {
  const dir = join(fx.tmp, "machine", "docker-created")
  mkdirSync(dir, { recursive: true })
  const body = { dispatch, repo: fx.repo, worktree: path, daemon: "daemon-1", resources: { containers: [], images: [], volumes: [] } }
  writeFileSync(join(dir, `${dispatch}.json`), JSON.stringify(body))
}

beforeEach(() => {
  stateFile = join(fx.tmp, "docker.json")
  fx.env.DOCKER_STATE = stateFile
  fx.env.ORCH_MACHINE_CONFIG = join(fx.tmp, "machine", "config.json")
  fx.env.DOCKER = linkBin(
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
`,
  )
})

const deletes = () => (JSON.parse(readFileSync(stateFile, "utf8")).calls as string[]).filter((call) => /\brm\b/.test(call))

describe("미리 보기의 Docker 자원", () => {
  test("REQ7: 지울 예정인 워크트리의 compose 컨테이너와 라벨 컨테이너를 지울 것으로 내고 지우지 않는다", async () => {
    const path = worktree("done")
    squashMerge("done", path)
    index("ctx_done", path)
    docker([
      { id: "web", labels: composeIn(path) },
      { id: "job", labels: createdBy("ctx_done") },
    ])
    const out = await runSweep()
    has(out, "worktree 와 로컬 브랜치를 지울 것 done")
    has(out, "Docker 컨테이너 지울 것 web (web)")
    has(out, "Docker 컨테이너 지울 것 job (job)")
    has(out, "Docker 회수 요약(지울 것): 컨테이너 2")
    exists(path, out)
    assert.deepEqual(deletes(), [])
  })

  test("남기는 워크트리의 자원은 내지 않는다", async () => {
    const path = worktree("open")
    fx.prs.open = ["OPEN", git("-C", path, "rev-parse", "HEAD")]
    index("ctx_open", path)
    docker([
      { id: "web", labels: composeIn(path) },
      { id: "job", labels: createdBy("ctx_open") },
    ])
    lacks(await runSweep(), "Docker 컨테이너")
  })

  test("검증 워크트리는 실제 정리처럼 라벨 자원만 내고 기록 없는 compose 컨테이너는 내지 않는다", async () => {
    const [labeled, bare] = ["verify-a", "verify-b"].map((name) => finishedVerify(join(fx.wts, name)))
    index("ctx_a", labeled)
    docker([
      { id: "job", labels: createdBy("ctx_a") },
      { id: "web", labels: composeIn(bare) },
    ])
    const out = await runSweep()
    has(out, `검증 워크트리를 지울 것 ${labeled}`)
    has(out, `검증 워크트리를 지울 것 ${bare}`)
    has(out, "Docker 컨테이너 지울 것 job (job)")
    lacks(out, "web")
  })
})
