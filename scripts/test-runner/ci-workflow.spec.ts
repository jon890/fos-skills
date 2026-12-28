// CI workflow 가 테스트 결과 폴더를 고정 경로로 두고, 실패하면 그 폴더의 node.log 를 artifact 로 올리는지 본다.
// 실패한 테스트의 상세 로그가 임시 경로에만 남아 사라지던 일을 막는다.

import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { test } from "node:test"
import { logArtifact } from "./ci-failure-log.ts"

const workflow = readFileSync(new URL("../../.github/workflows/ci.yml", import.meta.url), "utf8")

// `- name:` 으로 시작하는 단계 하나의 본문
function step(name: string): string {
  const parts = workflow.split(/^ {6}- /m)
  const found = parts.find((part) => part.startsWith(`name: ${name}`))
  assert.ok(found, `${name} 단계가 있다`)
  return found
}

test("전체 테스트는 결과 폴더를 runner 임시 폴더 아래 고정 경로로 둔다", () => {
  assert.match(step("Run repository test runner"), /run: node scripts\/run-tests\.ts .*--out "\$RUNNER_TEMP\/run-tests"/)
})

test("전체 테스트는 matrix 의 shard 마다 자기 몫을 돌고, 갈래 하나가 실패해도 나머지는 끝까지 돈다", () => {
  // shard 인자는 matrix 길이에서 만든다. 목록만 늘리면 shard 수가 바뀐다
  assert.match(step("Run repository test runner"), /--shard "\$\(\(\$\{\{ strategy\.job-index \}\} \+ 1\)\)\/\$\{\{ strategy\.job-total \}\}"/)
  assert.match(workflow, /^ {6}fail-fast: false$/m)
})

test("job 은 서로 기다리지 않고, 머지 게이트의 필수 검사(queue.required)가 보는 이름을 그대로 낸다", () => {
  // 앞 job 을 기다리는 job 은 runner 를 한 번 더 기다린다
  assert.doesNotMatch(workflow, /^ {4}needs:/m)
  // 이름이 바뀌거나 job 이 늘면 queue.required 도 함께 바꿔야 한다. 빠진 job 은 실패해도 머지를 막지 못한다
  const jobs = workflow.slice(workflow.indexOf("\njobs:"))
  assert.deepEqual(
    [...jobs.matchAll(/^ {4}name: (.+)$/gm)].map(([, name]) => name),
    ["Tests shard ${{ matrix.shard }}", "Checks"],
  )
  assert.deepEqual(
    [...jobs.matchAll(/^ {2}([\w-]+):$/gm)].map(([, id]) => id),
    ["shard", "checks"],
  )
})

// checks job 의 본문. 마지막 job 이다
function checksJob(): string {
  const start = workflow.indexOf("\n  checks:")
  assert.ok(start >= 0, "checks job 이 있다")
  return workflow.slice(start)
}

test("플러그인 테스트와 tsc 와 lint 는 갈래가 아니라 checks job 이 돌고, 갈래는 tsc 도 플러그인 테스트도 돌지 않는다", () => {
  const checks = checksJob()
  assert.match(checks, /run: claude plugin test \.$/m)
  assert.match(checks, /run: node scripts\/run-tests\.ts --tsc-only /)
  const shard = workflow.slice(workflow.indexOf("\n  shard:"), workflow.indexOf("\n  checks:"))
  assert.doesNotMatch(shard, /claude plugin test|--tsc-only|oxlint|oxfmt/)
  // test-times-* 는 몫 표시가 있는 갈래 요약만이어야 상주 루프가 실행을 온전한 기록으로 받는다
  assert.doesNotMatch(checks, /test-times-/)
})

test("실패해도 결과 폴더의 node.log 를 짧은 보존 기간으로 artifact 에 올린다", () => {
  const upload = step("Upload test logs")
  assert.match(upload, /if: \$\{\{ (failure\(\)|always\(\)) \}\}/)
  assert.match(upload, /uses: actions\/upload-artifact@v\d+/)
  assert.match(upload, /name: run-tests-logs-\$\{\{ matrix\.shard \}\}/)
  assert.match(upload, /path: \$\{\{ runner\.temp \}\}\/run-tests\/node\.log/)
  const days = Number(/retention-days: (\d+)/.exec(upload)?.[1])
  assert.ok(days >= 1 && days <= 14, `보존 기간이 짧다: ${days}`)
})

test("실행기가 job 로그에 알리는 산출물 이름이 workflow 가 올리는 이름과 같다", () => {
  // 갈래 이름(matrix.shard)은 1부터 차례로 매겨 실행기의 --shard 번호와 같다
  const shards = /^ {8}shard: \[(.+)\]$/m.exec(workflow)?.[1].split(", ").map(Number)
  assert.deepEqual(
    shards,
    shards?.map((_, i) => i + 1),
  )
  assert.equal(logArtifact("/t/node.log", { index: 2 }), "run-tests-logs-2")
  assert.match(step("Upload test logs"), /name: run-tests-logs-\$\{\{ matrix\.shard \}\}/)
  assert.ok(checksJob().includes(`name: ${logArtifact("/t/tsc.log")}\n`))
})

test("checks job 에서 고정 버전의 Oxlint를 앞 단계가 실패해도 실행하고 경고도 실패로 처리한다", () => {
  const lint = step("Run Oxlint")
  assert.ok(checksJob().includes(lint), "Oxlint 는 checks job 에 있다")
  assert.match(lint, /if: \$\{\{ !cancelled\(\) \}\}/)
  assert.match(lint, /run: npx -y oxlint@\d+\.\d+\.\d+ --deny-warnings\s*$/)
})

test("job 마다 npm ci 단계가 테스트 단계보다 앞에 있다", () => {
  assert.match(step("Install npm dependencies"), /run: npm ci --ignore-scripts/)
  const shard = workflow.slice(workflow.indexOf("\n  shard:"), workflow.indexOf("\n  checks:"))
  const checks = checksJob()
  const at = (job: string, name: string) => job.indexOf(`- name: ${name}`)
  assert.ok(at(shard, "Install npm dependencies") >= 0 && at(shard, "Install npm dependencies") < at(shard, "Run repository test runner"))
  assert.ok(at(checks, "Install npm dependencies") >= 0 && at(checks, "Install npm dependencies") < at(checks, "Run plugin tests from repository root"))
  assert.ok(at(checks, "Install npm dependencies") < at(checks, "Run TypeScript check"))
})

test("shard 마다 결과 요약을 test-times-<shard> artifact 로 실패해도 올려 상주 루프가 파일별 시간을 모은다", () => {
  const upload = step("Upload test times")
  assert.match(upload, /if: \$\{\{ !cancelled\(\) \}\}/)
  assert.match(upload, /uses: actions\/upload-artifact@v\d+/)
  assert.match(upload, /name: test-times-\$\{\{ matrix\.shard \}\}/)
  assert.match(upload, /path: \$\{\{ runner\.temp \}\}\/run-tests\/summary\.txt/)
  assert.match(upload, /retention-days: 14/)
})
