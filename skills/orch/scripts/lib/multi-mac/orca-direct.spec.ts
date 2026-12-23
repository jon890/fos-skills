// orch 코드가 부르는 orca 가 래퍼 프로세스 없이도 래퍼와 같게 판정되는지 프로세스를 띄우지 않고 본다.
// 래퍼 쪽은 shim 이 부르는 main 과 route 를, 새 경로는 run 과 runAsync 가 자식을 띄우기 직전에 부르는 planLaunch 를 부른다.

import assert from "node:assert/strict"
import { mkdirSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { join, relative } from "node:path"
import { after, before, describe, test } from "node:test"
import { withProbe } from "../distribution/multi-mac-policy.ts"
import { orcaBin } from "../orca.ts"
import { planLaunch, syncResult, withRun, withRunDeadline, type RunOptions } from "../proc.ts"
import { launchError, main, route } from "./orca-wrapper.ts"
import { inFixture, makeFixture, otherBundle, probeOf, type Fixture } from "../../../tests/fixtures/multi-mac.ts"
import { inProcess } from "../../../tests/helpers/in-process.ts"

const WRAPPER = import.meta.dirname
const GUARD = join(WRAPPER, "..", "guard")
const SEND = ["orchestration", "send", "--on", "peer-mac", "--to", "term_peer", "--body", "b"]
const LIST = ["orchestration", "worker-list", "--run", "r1", "--json"]

describe("래퍼를 띄우지 않는 orca 호출", () => {
  let fx: Fixture
  let bin: string
  let base: NodeJS.ProcessEnv
  before(() => {
    fx = makeFixture()
    for (const [dir, url] of Array.from(fx.remotes)) fx.remotes.set(realpathSync(dir), url)
    bin = join(fx.root, "bin")
    mkdirSync(bin)
    writeFileSync(join(bin, "orca"), "", { mode: 0o755 })
    base = { ORCA: undefined, CLAUDECODE: "1", PATH: `${WRAPPER}:${bin}:/usr/bin` }
  })
  after(() => rmSync(fx.root, { recursive: true, force: true }))

  const inEnv = <T>(extra: NodeJS.ProcessEnv, action: () => T): T => inFixture(fx, { ...base, ...extra }, action)
  const plan = (args: string[], extra: NodeJS.ProcessEnv = {}, opts: RunOptions = {}) => inEnv(extra, () => planLaunch([orcaBin(), ...args], { cwd: fx.repo, ...opts }))
  const launched = (args: string[], extra: NodeJS.ProcessEnv = {}, opts: RunOptions = {}) => {
    const got = plan(args, extra, opts)
    return "argv" in got ? got.argv : got.done
  }

  test("통과하면 래퍼가 고르는 진짜 orca 를 같은 인자로 바로 띄운다", () => {
    for (const args of [LIST, ["terminal", "list", "--limit", "10000", "--json"], SEND]) {
      const viaWrapper = inEnv({}, () => route(args, process.env, realpathSync(fx.repo)))
      assert.deepEqual(viaWrapper, { bin: join(bin, "orca") })
      assert.deepEqual(launched(args), [join(bin, "orca"), ...args])
    }
  })

  test("거부(126)와 진짜 orca 없음(127)은 래퍼를 거친 종료 코드, stderr 와 같고 자식을 띄우지 않는다", async () => {
    const cases: Array<[number, string[], NodeJS.ProcessEnv]> = [
      [126, ["terminal", "list", "--environment", "peer-mac"], {}],
      [126, LIST, { ORCA_ENVIRONMENT: "peer-mac" }],
      [126, SEND, { CLAUDECODE: undefined }],
      [126, [...SEND.slice(0, -1), "secretword"], {}],
      [126, ["orchestration", "reply", "--id", "msg_none", "--body", "b"], {}],
      [127, LIST, { PATH: `${WRAPPER}:/nowhere` }],
    ]
    for (const [code, args, extra] of cases) {
      const viaWrapper = await inProcess(() => inEnv(extra, () => main(args)))
      assert.equal(viaWrapper.code, code, `${args.join(" ")}\n${viaWrapper.stderr}`)
      const want = { code, stdout: "", stderr: viaWrapper.stderr, timedOut: false }
      // done 이면 run 과 runAsync 는 자식을 띄우지 않고 이 결과를 그대로 낸다
      assert.deepEqual(
        inEnv(extra, () => planLaunch(["orca", ...args])),
        { done: want },
      )
    }
  })

  test("자식에게 준 작업 폴더의 저장소로 판정한다", () => {
    assert.deepEqual(launched(SEND, {}, { cwd: fx.repo }), [join(bin, "orca"), ...SEND])
    const denied = launched(SEND, {}, { cwd: fx.outside })
    assert.ok("code" in denied && denied.code === 126)
    assert.match(denied.stderr, /acme-corp\/internal/)
  })

  test("자식에게 준 환경 변수로 판정하고, 판정이 끝나면 이 프로세스의 환경은 그대로다", () => {
    const words = join(fx.root, "other-words.txt")
    writeFileSync(words, "b\n")
    // 부모 환경에서는 통과하고 자식 환경에서는 막히는 값이다. 비공개 낱말 목록은 판정 안쪽이 process.env 로 읽는다
    for (const env of [{ CLAUDECODE: undefined }, { ORCA_ENVIRONMENT: "peer-mac" }, { ORCH_SESSION_CWD: fx.outside }, { ORCH_PRIVATE_WORDS: words }] as Array<RunOptions["env"]>) {
      const got = inEnv({}, () => {
        const kept = { ...process.env }
        const result = planLaunch(["orca", ...SEND], { cwd: fx.repo, env })
        assert.deepEqual({ ...process.env }, kept)
        return result
      })
      assert.ok("done" in got && got.done.code === 126, JSON.stringify(env))
    }
    // 부모 환경에서는 막히고 자식 환경에서는 통과한다
    assert.deepEqual(launched(LIST, { ORCA_ENVIRONMENT: "peer-mac" }, { env: { ORCA_ENVIRONMENT: undefined } }), [join(bin, "orca"), ...LIST])
    // 진짜 orca 도 자식의 PATH 에서 찾는다
    const other = join(fx.root, "other-bin")
    mkdirSync(other)
    writeFileSync(join(other, "orca"), "", { mode: 0o755 })
    assert.deepEqual(launched(LIST, {}, { env: { PATH: `${WRAPPER}:${other}` } }), [join(other, "orca"), ...LIST])
  })

  test("같은 맥 메일의 reply 는 받은편지함을 진짜 orca 로 자식의 작업 폴더에서 읽고 통과시킨다", () => {
    fx.inbox = [{ id: "msg_local", from: "term_worker" }]
    const asked: unknown[] = []
    const reply = ["orchestration", "reply", "--id", "msg_local", "--body", "b"]
    try {
      const got = inEnv({}, () =>
        withProbe(
          (command, args, opts) => {
            asked.push([command, args[1], opts.cwd])
            return probeOf(fx)(command, args, opts)
          },
          () => planLaunch(["orca", ...reply], { cwd: fx.repo }),
        ),
      )
      assert.ok("argv" in got && got.argv[0] === join(bin, "orca"))
      assert.deepEqual(asked, [[join(bin, "orca"), "inbox", realpathSync(fx.repo)]])
    } finally {
      fx.inbox = null
    }
  })

  test("PATH 앞의 래퍼가 다른 버전의 것이어도 이 프로세스에서 판정한다", () => {
    const other = otherBundle(fx.root, "0.1.0")
    assert.deepEqual(launched(LIST, { PATH: `${other}:${WRAPPER}:${bin}` }), [join(bin, "orca"), ...LIST])
  })

  test("ORCA 로 지정했거나 PATH 에서 처음 찾는 orca 가 래퍼가 아니면 부른 그대로 띄운다", () => {
    for (const orca of [join(bin, "orca"), join(WRAPPER, "orca"), join(GUARD, "orca")]) assert.deepEqual(launched(LIST, { ORCA: orca }), [orca, ...LIST])
    for (const path of [bin, `${bin}:${WRAPPER}`, `${GUARD}:${WRAPPER}:${bin}`, "/nowhere", ""]) assert.deepEqual(launched(LIST, { PATH: path }), ["orca", ...LIST], path)
    const git = inEnv({}, () => planLaunch(["git", "status"]))
    assert.deepEqual("argv" in git && git.argv, ["git", "status"])
  })

  test("작업 폴더가 없거나 다른 폴더로 띄우는데 판정이 읽는 경로가 상대 경로면 래퍼에 맡긴다", () => {
    assert.deepEqual(launched(SEND, {}, { cwd: join(fx.root, "gone") }), ["orca", ...SEND])
    assert.deepEqual(launched(SEND, { ORCH_PRIVATE_WORDS: relative(process.cwd(), fx.words) }), ["orca", ...SEND])
    assert.deepEqual(launched(SEND, { PATH: `${WRAPPER}:${bin}:rel/bin` }), ["orca", ...SEND])
  })

  test("고른 진짜 orca 를 띄우지 못하면 래퍼처럼 127 과 이유를 낸다", () => {
    const got = plan(LIST)
    assert.ok("argv" in got)
    const err = Object.assign(new Error("spawnSync EACCES"), { code: "EACCES" })
    assert.deepEqual(syncResult(got.argv, { status: null, signal: null, error: err }, 1, got.failure), { code: 127, stdout: "", stderr: `${launchError(join(bin, "orca"), err)}\n`, timedOut: false })
  })

  test("판정에 쓴 시간을 자식의 시간 제한에서 빼고, 제한을 넘겼으면 띄우지 않고 시간 초과로 끝낸다", () => {
    const got = plan(LIST, {}, { timeoutMs: 5_000 })
    assert.ok("argv" in got && Number.isInteger(got.timeoutMs) && got.timeoutMs > 0 && got.timeoutMs <= 5_000)
    assert.deepEqual(plan(LIST, {}, { timeoutMs: 0.000_001 }), { done: { code: 124, stdout: "", stderr: "", timedOut: true } })
    // 판정 안의 git 이 부르는 쪽의 대기 한도로 끊겨 거부로 바뀌지 않는다
    const seen = inEnv({}, () => withRunDeadline(performance.now() - 1, () => planLaunch(["orca", ...SEND], { cwd: fx.repo })))
    assert.ok("argv" in seen && seen.argv[0] === join(bin, "orca"))
  })

  test("테스트가 넣은 실행 함수에는 원래 인자가 그대로 간다", async () => {
    const { orca } = await import("../orca.ts")
    const seen: string[][] = []
    inEnv({}, () =>
      withRun(
        (argv) => (seen.push(argv), { code: 0, stdout: "", stderr: "", timedOut: false }),
        () => orca(["terminal", "list"]),
      ),
    )
    assert.deepEqual(seen, [["orca", "terminal", "list"]])
  })
})
