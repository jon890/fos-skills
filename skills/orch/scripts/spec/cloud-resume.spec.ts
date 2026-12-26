// 클라우드에서 멈춘 구현 단계를 맥에서 이어받는 길을 실제 명령으로 본다. 가짜 orca 와 메모리 git 을 쓰고 클라우드 세션은 시작하지 않는다.
// 설계: docs/features/orch/cloud-session-launch/design.md 의 「멈춘 구현을 이어받기」.
import assert from "node:assert/strict"
import { mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { CLOUD_ACCOUNT } from "../../tests/fixtures/cloud-accounts.ts"
import { FAKE_LINT_ENV } from "../../tests/fixtures/fake-spec-lint.ts"
import { cloudRow, cloudSpec } from "../../tests/helpers/cloud-world.ts"
import { inProcess } from "../../tests/helpers/in-process.ts"
import { both, env, gitCommand, launch, lines, shown, spec, state, tmp, useLaunchWorld, withWorldGit } from "../../tests/helpers/launch-worker-world.ts"
import { test } from "../../tests/helpers/lock-test.ts"
import { cloudRecords, editCloudRecords, type CloudState } from "../lib/cloud/records.ts"
import { main as cloud } from "../worker/cloud.ts"

useLaunchWorld()

const made = () => [lines("make").length, lines("orca orchestration worker-start").length]

// 구현 단계의 세션이 origin/feat/a 에 push 한 뒤 멈춘 저장소
function stopped(at: CloudState, mark = "cloud: true"): string {
  const [origin, proj] = [join(tmp, "origin.git"), join(tmp, "proj")]
  gitCommand(["init", "-q", "--bare", origin])
  gitCommand(["init", "-q", "-b", "main", proj])
  mkdirSync(join(proj, "docs/features/pay"), { recursive: true })
  mkdirSync(join(proj, "src/spec"), { recursive: true })
  writeFileSync(join(proj, "docs/features/pay/spec.md"), "# 결제\n\n확인: 2026-12-24\n")
  writeFileSync(join(proj, "docs/features/pay/design.md"), "# 설계\n")
  writeFileSync(join(proj, "src/spec/a.ts"), "")
  gitCommand(["-C", proj, "add", "-A"])
  gitCommand(["-C", proj, "commit", "-q", "-m", "i"])
  gitCommand(["-C", proj, "remote", "add", "origin", origin])
  for (const branch of ["main", "feat/a"]) assert.equal(gitCommand(["-C", proj, "push", "-q", "origin", `HEAD:refs/heads/${branch}`]).code, 0)
  mkdirSync(join(proj, ".orch"), { recursive: true })
  writeFileSync(join(proj, ".orch/config.json"), JSON.stringify({ cloud: { enabled: true } }))
  cloudSpec(tmp, "spec", { lines: ["branch: feat/a", mark, "loop: { spec: docs/features/pay/spec.md, stages: implementation 2/3 }", "permissions: [ push, pr-create, review-comment ]"] })
  withWorldGit(() => editCloudRecords(proj, (rows) => void rows.push(cloudRow("x", proj, { spec, branch: "feat/a", state: at }))))
  // 이어받는 띄우기도 진짜 지시서 검사를 거친다
  delete env[FAKE_LINT_ENV]
  writeFileSync(env.ORCH_MACHINE_CONFIG!, JSON.stringify({ cloud: { account: CLOUD_ACCOUNT } }))
  state({ next_ids: ["ctx_1"], dispatches: { ctx_1: shown("input_accepted") } })
  return proj
}

const resume = (proj: string) => launch(["--repo", proj, "--name", "a", "--resume-remote", "--"], false)
const cloudDone = (proj: string) => inProcess(() => withWorldGit(() => cloud(["done", "--id", "x", "--repo", proj, "--not-main", "테스트"])), { cwd: proj })

for (const at of ["running", "overdue", "pr-open"] as const) {
  test(`${at} 인 구현은 cloud-done 전에는 맥에서 뜨지 않고, 끝낸 뒤 --resume-remote 로 같은 브랜치를 이어 띄운다`, async () => {
    const proj = stopped(at)
    const early = await resume(proj)
    assert.equal(early.code, 1, both(early))
    assert.match(early.stderr, /같은 지시서가 클라우드에서 도는 중이다.*cloud-done --id x/)
    assert.deepEqual(made(), [0, 0])

    const done = await cloudDone(proj)
    assert.match(done.stdout, /^CLOUD-DONE x /, done.stderr)
    const resumed = await resume(proj)
    assert.equal(resumed.code, 0, both(resumed))
    assert.match(resumed.stderr, /클라우드에서 시작하지 않는다\. --resume-remote/)
    assert.deepEqual(made(), [1, 1])
    assert.ok(lines("make")[0].includes("--resume-remote"))
    assert.deepEqual(
      withWorldGit(() => cloudRecords(proj)).map((row) => row.state),
      ["ended"],
    )
  })
}

test("cloud: only 인 구현은 cloud 줄을 지운 뒤에만 맥에서 이어 띄운다", async () => {
  const proj = stopped("overdue", "cloud: only")
  await cloudDone(proj)
  const refused = await resume(proj)
  assert.equal(refused.code, 1, both(refused))
  assert.match(refused.stderr, /cloud: only.*--resume-remote.*`cloud` 줄을 지운다/)
  assert.deepEqual(made(), [0, 0])
  cloudSpec(tmp, "spec", { lines: ["branch: feat/a", "loop: { spec: docs/features/pay/spec.md, stages: implementation 2/3 }", "permissions: [ push, pr-create, review-comment ]"] })
  const resumed = await resume(proj)
  assert.equal(resumed.code, 0, both(resumed))
  assert.deepEqual(made(), [1, 1])
})
