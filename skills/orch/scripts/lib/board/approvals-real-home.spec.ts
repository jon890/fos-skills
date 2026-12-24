// 승인 파일도 보드처럼 테스트가 실제 홈에 쓰지 못하는지 본다. 보호의 판별 조건은 modules/kit/tests/real-home-guard.spec.ts 가 본다.
// 실제 홈 대신 임시 폴더를 withRealHome 으로 넣는다. 저장소 위치를 묻는 git 은 repo-path-test.ts 가 답한다.
import assert from "node:assert/strict"
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { withRealHome } from "../../../../../modules/kit/real-home-guard.ts"
import { tempDir } from "../../../../../modules/testkit/temp.ts"
import { test } from "../../../tests/helpers/repo-path-test.ts"
import { applyAdd, type AddInput } from "../../core/approvals.ts"
import { approvalsFile, moveBroken, updateApprovals } from "./approvals.ts"

const NORMAL = { argv: ["node", "/repo/bin/orch.ts"], execArgv: [], env: {} }
const DIRECT = { argv: ["node", "/tmp/b.spec.ts"], execArgv: [], env: {} }
const card: AddInput = {
  id: "demo",
  title: "제목",
  kind: "post",
  run: "R",
  terminal: "term_c",
  preview: { path: "/p.html", sha256: "x" },
  item: null,
  step: null,
  then: "등록",
  real: null,
  command: null,
}

// 홈 보드를 함께 쓰도록 설정한 저장소. 승인 파일도 홈의 .orch 로 정해진다
function setup() {
  delete process.env.ORCH_DIR
  const home = tempDir("approval-home-")
  const repo = tempDir("approval-repo-")
  mkdirSync(join(repo, ".git"))
  mkdirSync(join(repo, ".orch"))
  writeFileSync(join(repo, ".orch/config.json"), JSON.stringify({ finish: { board: join(home, ".orch/board.json") } }))
  const add = () => updateApprovals(repo, (file, now) => ({ file: applyAdd(file, card, now).file, result: null }))
  return { home, repo, add }
}

test("테스트가 실제 홈의 승인 파일을 쓰거나 옮기려 하면 폴더도 만들지 않고 막는다", () => {
  const { home, repo, add } = setup()
  assert.throws(() => withRealHome(home, DIRECT, add), /테스트가 실제 홈의 .*막았다/)
  assert.throws(() => withRealHome(home, DIRECT, () => moveBroken(repo, new Date())), /테스트가 실제 홈의 .*막았다/)
  assert.equal(existsSync(join(home, ".orch")), false)
})

test("평소 실행은 홈의 승인 파일에 그대로 쓴다", () => {
  const { home, repo, add } = setup()
  withRealHome(home, NORMAL, add)
  const file = String(approvalsFile(repo))
  assert.ok(file.startsWith(join(home, ".orch")), file)
  assert.equal(JSON.parse(readFileSync(file, "utf8")).entries[0].id, "demo")
})
