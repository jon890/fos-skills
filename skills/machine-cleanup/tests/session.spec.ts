// lib/session.ts 가 셸 연결 하나로 명령을 차례로 돌리고, 끊김과 시간 초과, 잠금 실패를 구분하는지 본다(스펙 REQ1, REQ3, REQ4).

import assert from "node:assert/strict"
import { describe, test } from "node:test"
import { restoreHost, setHost } from "../scripts/io.ts"
import { COMMON_LOCK_FAILED, LOCK_FAILED, LOCK_UNUSABLE, lockPrefix, openSession, SessionError, shPath, shq, SSH_FAILED } from "../scripts/lib/session.ts"
import { FakeServer } from "./server-helpers.ts"

async function withServer<T>(server: FakeServer, fn: () => Promise<T>): Promise<T> {
  const before = setHost({ pipe: server.pipe })
  try {
    return await fn()
  } finally {
    restoreHost(before)
  }
}

describe("셸 연결", () => {
  test("따옴표와 줄바꿈이 든 인자를 그대로 전하고 종료 코드와 두 출력을 나눠 받는다", async () => {
    const server = new FakeServer()
    server.before = (argv) => (argv[0] === "x" ? { code: 3, stdout: "a\nb\n", stderr: "e\n" } : null)
    await withServer(server, async () => {
      const s = await openSession({ host: "h" })
      const r = await s.run(["x", "it's", "두 줄\n이름", ""])
      assert.deepEqual([r.code, r.stdout, r.stderr, r.failure], [3, "a\nb\n", "e\n", null])
      assert.deepEqual(server.ran.at(-1), ["x", "it's", "두 줄\n이름", ""])
      await s.close()
    })
  })

  test("기다리지 않고 보낸 명령도 답이 섞이지 않는다", async () => {
    const server = new FakeServer()
    server.before = (argv) => (argv[0] === "echo" ? { stdout: argv[1] } : null)
    await withServer(server, async () => {
      const s = await openSession({ host: null })
      const all = await Promise.all(["1", "2", "3"].map((n) => s.text(["echo", n])))
      assert.deepEqual(all, ["1", "2", "3"])
      await s.close()
    })
    assert.equal(server.opened[0][0], "sh", "이 컴퓨터가 대상이면 ssh 를 쓰지 않는다")
  })

  test("시간이 넘은 명령 뒤로는 어떤 명령도 돌리지 않는다", async () => {
    const server = new FakeServer()
    server.before = (argv) => (argv[0] === "slow" ? { hang: true } : null)
    await withServer(server, async () => {
      const s = await openSession({ host: "h" })
      assert.equal((await s.run(["slow"], { timeoutSec: 0.01 })).failure, "timeout")
      assert.equal((await s.run(["rm", "-rf", "x"])).failure, "oserror")
      assert.deepEqual(server.text("rm"), [])
      await s.close()
    })
  })

  test("연결이 끊기면 기다리던 명령이 실패로 끝난다", async () => {
    const server = new FakeServer()
    server.before = (argv) => (argv[0] === "x" ? { drop: true } : null)
    await withServer(server, async () => {
      const s = await openSession({ host: "h" })
      const r = await s.run(["x"])
      assert.equal(r.failure, "oserror")
      assert.match(r.message, /연결이 끊겼다/)
    })
  })

  test("접속 실패, 다른 정리와 겹침, 설정 잠금 실패, flock 을 못 쓰는 서버를 종료 코드로 구분한다", async () => {
    const lock = { path: "/srv/ops.lock" }
    for (const [refuse, lockRefuse, code, message] of [
      [255, null, SSH_FAILED, /접속하지 못했다/],
      [null, 76, COMMON_LOCK_FAILED, /다른 정리가 돌고 있어/],
      [null, 75, LOCK_FAILED, /설정의 잠금을 300초 안에 얻지 못했다\(\/srv\/ops\.lock\)/],
      [null, 127, LOCK_UNUSABLE, /flock 으로 잠그지 못했다/],
      [null, 1, LOCK_UNUSABLE, /flock 으로 잠그지 못했다/],
    ] as [number | null, number | null, number, RegExp][]) {
      const server = new FakeServer()
      Object.assign(server, { refuse, lockRefuse })
      await withServer(server, () =>
        assert.rejects(openSession({ host: "h" }, { lock }), (e: Error) => {
          assert.ok(e instanceof SessionError)
          assert.equal(e.code, code)
          assert.match(e.message, message)
          return true
        }),
      )
    }
  })
})

describe("셸 인용과 잠금 순서", () => {
  test("작은따옴표를 풀어 인용하고 ~/ 는 서버의 홈으로 푼다", () => {
    assert.equal(shq("a'b"), "'a'\\''b'")
    assert.equal(shPath("~/a b"), `"$HOME"/'a b'`)
  })

  test("공통 잠금을 먼저, 설정의 잠금을 나중에 잡는다", () => {
    assert.equal(lockPrefix({}), "flock -E 76 -w 300 '/'")
    const both = lockPrefix({ path: "~/ops.lock" })
    assert.match(both, /^flock -E 76 -w 300 '\/' sh -c '.*' mc "\$HOME"\/'ops\.lock'$/)
    assert.match(both, /! \[ -e "\$p" \] && ! \[ -L "\$p" \]; do .*\[ -L "\$l" \]/, "가리키는 곳을 볼 수 없는 링크를 없는 파일로 보지 않는다")
    assert.match(both, /\[ -e "\$l" \].*\[ -r "\$l" \] \|\| exit 77; exec 9<"\$l"; flock -E 75 -w 300 9 /, "파일이 있을 때만 읽기로 열어 잠근다")
    assert.match(both, /"\$l" -ef \/proc\/self\/fd\/9/, "잠근 것이 지금 그 자리에 있는 파일인지 본다")
  })
})
