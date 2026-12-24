// 진입점(orch.ts)이 스크립트 자식에 stdout 파이프 처리를 넣을지와 `--full` 이 낀 묶음 도움말을 본다.
// 번들 고르기와 나머지 진입점 규칙은 tests/cli/orch-entry.spec.ts 가 본다. 프로세스를 띄우지 않는다.
import assert from "node:assert/strict"
import { test } from "node:test"
import { tempDir } from "../../../modules/testkit/temp.ts"
import { throughEntry } from "../tests/helpers/entry-start.ts"
import { main as orch } from "./orch.ts"
import type { EntryStart } from "./orch.ts"

// 진입점이 스크립트 자식에 준 node 인자. 주지 않았으면 undefined 이고 기본값(stdout 파이프 처리)이 쓰인다
async function nodeArgsOf(cwd: string, argv: string[]): Promise<string[] | undefined> {
  let given: string[] | undefined
  const got = await throughEntry((start) => {
    const spy: EntryStart = (file, args, env, nodeArgs) => {
      given = nodeArgs
      return start(file, args, env)
    }
    return orch(argv, spy)
  }, cwd)
  assert.equal(got.code, 0, got.stderr)
  assert.equal(got.started.length, 1)
  return given
}

test("자기 자신을 감싼 명령으로 바꾸는 slot 명령에는 stdout 파이프 처리를 넣지 않는다", async (t) => {
  const cwd = tempDir("orch-spec-", t)
  // 그 처리가 파이프를 논블로킹으로 바꾸고, 바뀐 명령이 그 상태를 물려받아 출력이 잘린다
  for (const argv of [["slot", "mem"], ["slot", "heavy"], ["slot", "docker"], ["mem-gate"], ["heavy-slot"]]) {
    assert.deepEqual(await nodeArgsOf(cwd, [...argv, "--", "seq", "1", "9"]), [], argv.join(" "))
  }
  // 감싼 명령 없이 스크립트가 직접 쓰는 도움말은 읽는 쪽이 파이프를 닫아도 조용히 끝나게 그대로 둔다
  for (const name of ["mem-gate", "heavy-slot"]) assert.equal(await nodeArgsOf(cwd, [name, "--help"]), undefined, name)
  assert.equal(await nodeArgsOf(cwd, ["test-times", "bench", "--", "true"]), undefined)
  assert.equal(await nodeArgsOf(cwd, ["status"]), undefined)
})

test("--full 이 앞에 와도 묶음과 두 낱말 동작의 도움말을 낸다", async (t) => {
  const cwd = tempDir("orch-spec-", t)
  for (const [argv, plain] of [
    [
      ["board", "--full", "--help"],
      ["board", "--help"],
    ],
    [
      ["board", "approval", "--full", "--help"],
      ["board", "approval", "--help"],
    ],
  ]) {
    const got = await throughEntry((start) => orch(argv, start), cwd)
    assert.equal(got.code, 0, got.stderr)
    assert.equal(got.stdout, (await throughEntry((start) => orch(plain, start), cwd)).stdout)
  }
})
