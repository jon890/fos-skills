// 두 맥 경계 orca 래퍼(orca-wrapper.ts)의 판정과 진짜 orca 찾기를 같은 프로세스에서 본다.
// 래퍼 진입 파일과 PATH 에 넣는 줄은 multi-mac-wrapper.spec.ts 에서 본다.
// PATH 의 orca 자리에는 실행 권한만 준 빈 파일을 둔다. 외부 명령은 tests/fixtures/multi-mac.ts 의 가짜가 답한다.

import assert from "node:assert/strict"
import { mkdirSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { after, before, describe, test } from "node:test"
import { realOrca, route } from "./orca-wrapper.ts"
import { repoIdOf } from "./session-repo.ts"
import { inFixture, makeFixture, otherBundle, type Fixture } from "../../../tests/fixtures/multi-mac.ts"

const GUARD = import.meta.dirname

describe("orca 래퍼 판정", () => {
  let fx: Fixture
  let bin: string
  let pathValue: string
  before(() => {
    fx = makeFixture()
    bin = join(fx.root, "bin")
    mkdirSync(bin)
    writeFileSync(join(bin, "orca"), "", { mode: 0o755 })
    pathValue = `${GUARD}:${bin}:/usr/bin`
  })
  after(() => rmSync(fx.root, { recursive: true, force: true }))

  function decide(args: string[], extra: NodeJS.ProcessEnv = {}, cwd = fx.repo) {
    const env = { ...fx.env, PATH: pathValue, CLAUDECODE: "1", ...extra }
    return inFixture(fx, env, () => route(args, process.env, cwd))
  }

  test("로컬 호출과 허용한 send 는 PATH 에서 래퍼 뒤의 진짜 orca 로 넘긴다", () => {
    assert.deepEqual(decide(["terminal", "list", "--json"]), { bin: join(bin, "orca") })
    assert.deepEqual(decide(["orchestration", "send", "--on", "peer-mac", "--to", "term_peer", "--body", "hello"]), { bin: join(bin, "orca") })
  })

  test("PATH 앞쪽에 이름이 orca 인 폴더가 있어도 그 뒤의 진짜 orca 로 넘긴다", () => {
    const folder = join(fx.root, "folder")
    mkdirSync(join(folder, "orca"), { recursive: true })
    assert.deepEqual(decide(["terminal", "list"], { PATH: `${GUARD}:${folder}:${bin}` }), { bin: join(bin, "orca") })
  })

  test("상대 맥 조회와 판별하지 못한 에이전트의 호출은 진짜 orca 로 넘기지 않고 126 으로 끝낸다", () => {
    for (const [args, extra] of [
      [["terminal", "list", "--environment", "peer-mac"], {}],
      [["search", "x", "--on", "peer-mac"], {}],
      [["terminal", "list"], { ORCA_ENVIRONMENT: "peer-mac" }],
      [["orchestration", "send", "--on", "peer-mac", "--to", "term_peer", "--body", "b"], { CLAUDECODE: undefined }],
      [["orchestration", "send", "--on", "peer-mac", "--to", "term_peer", "--body-file", "/etc/hosts"], {}],
    ] as Array<[string[], NodeJS.ProcessEnv]>) {
      const r = decide(args, extra)
      assert.ok("code" in r && r.code === 126, args.join(" "))
      assert.match("message" in r ? r.message : "", /orch 두 맥 경계/)
    }
  })

  test("원격 지정 없는 reply 는 다른 맥 메일이면 막고 같은 맥 worker 메일이면 진짜 orca 로 넘긴다", () => {
    fx.inbox = [
      { id: "msg_local", from: "term_worker" },
      { id: "msg_remote", from: "term_far on peer-device" },
    ]
    try {
      assert.deepEqual(decide(["orchestration", "reply", "--id", "msg_local", "--body", "b"]), { bin: join(bin, "orca") })
      const remote = decide(["orchestration", "reply", "--id", "msg_remote", "--body", "b"])
      assert.ok("code" in remote && remote.code === 126)
      assert.match(remote.message, /orca orchestration send --on peer-mac --to term_peer/)
    } finally {
      fx.inbox = null
    }
  })

  test("세션 저장소가 허용 목록 밖이면 하위 스크립트가 허용 저장소로 옮겨 가 보내도 막는다", () => {
    const r = decide(["orchestration", "send", "--on", "peer-mac", "--to", "term_peer", "--body", "b"], { ORCH_SESSION_CWD: fx.outside })
    assert.ok("code" in r && r.code === 126)
    assert.match(r.message, /acme-corp\/internal/)
  })

  describe("세션 기준 폴더가 지워졌을 때", () => {
    const SEND = ["orchestration", "send", "--on", "peer-mac", "--to", "term_peer", "--body", "b"]
    // 훅은 기준 폴더가 있을 때 그 저장소를 적는다. 따로 주지 않으면 띄운 폴더와 같은 저장소였던 것으로 둔다
    const session = (root: string, over: NodeJS.ProcessEnv = {}) => ({
      ORCH_SESSION_CWD_REPO: repoIdOf(root) ?? "",
      ORCH_SESSION_ROOT: root,
      ORCH_SESSION_ROOT_ID: "s1",
      CLAUDE_CODE_SESSION_ID: "s1",
      ...over,
    })
    const gone = () => join(fx.repo, "worktrees", "removed")
    before(() => {
      for (const dir of [fx.repo, fx.outside]) mkdirSync(join(dir, ".git"), { recursive: true })
    })
    function denied(r: ReturnType<typeof decide>): string {
      assert.ok("code" in r && r.code === 126, JSON.stringify(r))
      return r.message
    }

    test("세션을 띄운 폴더가 허용 저장소면 그 폴더로 확인하고 보낸다", () => {
      assert.deepEqual(decide(SEND, { ORCH_SESSION_CWD: gone(), ...session(fx.repo) }), { bin: join(bin, "orca") })
    })

    test("지워진 폴더가 띄운 저장소의 워크트리였으면 저장소 밖에 있었어도 보낸다", () => {
      const outside = join(fx.root, "removed-worktree")
      assert.deepEqual(decide(SEND, { ORCH_SESSION_CWD: outside, ...session(fx.repo) }), { bin: join(bin, "orca") })
    })

    test("허용한 저장소 안에 있던 다른 저장소의 폴더가 지워졌으면 지우기 전처럼 막는다", () => {
      const nested = join(fx.repo, "worktrees", "other-repo")
      mkdirSync(join(nested, ".git"), { recursive: true })
      const extra = session(fx.repo, { ORCH_SESSION_CWD_REPO: repoIdOf(nested) ?? "" })
      rmSync(nested, { recursive: true })
      assert.ok(denied(decide(SEND, { ORCH_SESSION_CWD: nested, ...extra })).includes(`세션 작업 디렉터리(${nested})가 없다`))
    })

    test("지워진 폴더의 저장소를 적은 값이 없으면 막는다", () => {
      for (const id of ["", undefined]) assert.match(denied(decide(SEND, { ORCH_SESSION_CWD: gone(), ...session(fx.repo, { ORCH_SESSION_CWD_REPO: id }) })), /가 없다/)
    })

    test("띄운 폴더를 모르면 없는 경로를 알리며 막는다", () => {
      const message = denied(decide(SEND, { ORCH_SESSION_CWD: gone() }))
      assert.ok(message.includes(`세션 작업 디렉터리(${gone()})가 없다`), message)
      assert.doesNotMatch(message, /origin 이 GitHub 저장소가 아니거나/)
    })

    test("띄운 폴더가 다른 세션의 값이거나 그 폴더도 없으면 막는다", () => {
      for (const extra of [session(fx.repo, { ORCH_SESSION_ROOT_ID: "s0" }), session(fx.repo, { CLAUDE_CODE_SESSION_ID: undefined }), session(join(fx.root, "also-removed"))]) {
        assert.match(denied(decide(SEND, { ORCH_SESSION_CWD: gone(), ...extra })), /가 없다/)
      }
    })

    test("띄운 폴더나 지금 폴더가 허용 목록 밖이면 없는 경로와 확인한 폴더를 알리며 막는다", () => {
      const byRoot = denied(decide(SEND, { ORCH_SESSION_CWD: join(fx.outside, "worktrees", "removed"), ...session(fx.outside) }))
      assert.match(byRoot, /acme-corp\/internal/)
      assert.ok(byRoot.includes(fx.outside), byRoot)
      assert.match(denied(decide(SEND, { ORCH_SESSION_CWD: gone(), ...session(fx.repo) }, fx.outside)), /acme-corp\/internal/)
    })

    test("기준 폴더가 있으면 띄운 폴더로 대신하지 않는다", () => {
      assert.match(denied(decide(SEND, { ORCH_SESSION_CWD: fx.outside, ...session(fx.repo) })), /acme-corp\/internal/)
    })
  })

  test("PATH 에 래퍼 말고 orca 가 없으면 127 로 끝낸다", () => {
    const r = decide(["terminal", "list"], { PATH: `${GUARD}:/nowhere` })
    assert.deepEqual(r, { code: 127, message: "orch 두 맥 경계: PATH 에서 래퍼가 아닌 진짜 orca 를 찾지 못했다" })
  })

  test("PATH 에 다른 버전의 래퍼가 함께 있어도 서로를 부르지 않고 진짜 orca 로 간다", () => {
    const other = otherBundle(fx.root, "0.1.0")
    assert.equal(realOrca(`${other}:${pathValue}`), join(bin, "orca"))
    assert.deepEqual(decide(["terminal", "list"], { PATH: `${other}:${pathValue}` }), { bin: join(bin, "orca") })
  })
})
