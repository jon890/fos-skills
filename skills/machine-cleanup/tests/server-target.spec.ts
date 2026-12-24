// server_target.ts 가 접속한 서버의 설정을 찾고, 틀리거나 모르면 막는지 본다(스펙 REQ1, REQ3, REQ4, REQ5).

import assert from "node:assert/strict"
import { rmSync } from "node:fs"
import { describe, test } from "node:test"
import { overlayMarkdown, sampleConfig } from "./hs-helpers.ts"
import { write } from "./helpers.ts"
import { FakeServer, Flow, KEY_A, KEY_B } from "./server-helpers.ts"
import { compareKeys, parseKeys } from "../scripts/lib/same_server.ts"
import { jsonBlock, pointerPaths } from "../scripts/server_target.ts"

describe("설정 줄 읽기", () => {
  test("서버마다 한 줄씩 두고, 전부터 쓰던 「<이름> 오버레이」 줄도 읽는다(REQ5)", () => {
    const text = "# 맥\n- 앱 A 는 빼기\nmy-infra 오버레이: ~/infra/.claude/cleanup.md\n서버 설정: `/x/y.md`\n- 서버 설정: /x/y.md\n오버레이: 설명일 뿐이다\n"
    assert.deepEqual(pointerPaths(text, "/Users/me"), ["/Users/me/infra/.claude/cleanup.md", "/x/y.md"])
    assert.deepEqual(pointerPaths("없음", "/h"), [])
  })

  test("JSON 블록이 없으면 형식 오류다", () => {
    assert.throws(() => jsonBlock("# 제목\n값 없음\n"), /json 코드 블록이 없다/)
  })
})

describe("호스트 키 비교", () => {
  test("같은 종류의 키가 양쪽에 없으면 다르다고 하지 않고 모름으로 둔다", () => {
    const rsa = parseKeys(`ssh-rsa ${"C".repeat(60)}`)
    assert.equal(compareKeys(parseKeys(KEY_A), parseKeys(`web ${KEY_A} x`)), "same")
    assert.equal(compareKeys(parseKeys(KEY_A), parseKeys(KEY_B)), "different")
    assert.equal(compareKeys(parseKeys(KEY_A), rsa), "unknown")
    assert.equal(compareKeys(parseKeys(KEY_A), parseKeys(`@revoked web ${KEY_A}`)), "unknown")
  })
})

describe("server_target 명령", () => {
  test("설정이 없어도 접속만 되면 대상 파일을 쓴다(REQ1)", async () => {
    const f = new Flow()
    const r = await f.target()
    assert.equal(r.code, 0, r.stderr)
    const t = f.json("target.json")
    assert.deepEqual([t.host, t.state, t.config, t.uid, t.node], ["web", "none", null, 1000, null])
    assert.match(r.stdout, /설정 없음/)
  })

  test("전부터 쓰던 설정 줄과 전체 설정을 고치지 않고 읽는다(REQ5)", async () => {
    const f = new Flow()
    const cfg = sampleConfig("/r", { host: "web" })
    f.overlay(`my-infra 오버레이: ${write(f.file("cfg.md"), overlayMarkdown(cfg))}`)
    assert.equal((await f.target()).code, 0)
    assert.deepEqual([f.json("target.json").state, f.json("target.json").config], ["ok", cfg])
  })

  test("IP 로 접속해도 호스트 키가 같으면 같은 설정을 찾고, 비교할 키가 없으면 막는다(REQ3)", async () => {
    const f = new Flow()
    f.configs({ host: "web" })
    const unknown = await f.target("--host", "web-ip")
    assert.equal(unknown.code, 3)
    assert.match(unknown.stderr, /이 서버의 설정인지 확인하지 못했다/)
    f.known.set("web.example.com", KEY_A)
    assert.equal((await f.target("--host", "web-ip")).code, 0)
    assert.equal(f.json("target.json").state, "ok")
  })

  test("aliases 에 적은 이름으로 접속해도 같은 설정을 찾는다(REQ3)", async () => {
    const f = new Flow()
    f.configs({ host: "web", aliases: ["web-ip"] })
    assert.equal((await f.target("--host", "web-ip")).code, 0)
  })

  test("등록된 설정이 모두 다른 서버의 것으로 확인됐을 때만 설정 없는 서버로 본다(REQ3)", async () => {
    const f = new Flow()
    f.configs({ host: "other" })
    f.known.set("other.example.com", KEY_B)
    const r = await f.target()
    assert.equal(r.code, 0, r.stderr)
    assert.equal(f.json("target.json").state, "none")
    assert.match(r.stdout, /모두 다른 서버의 것이다: other/)
  })

  test("설정 파일이 없거나, JSON 이 깨졌거나, 오타가 있거나, 둘이 같은 서버를 가리키면 막고 고칠 곳을 알린다(REQ3)", async () => {
    const cases: [(f: Flow) => void, RegExp][] = [
      [(f) => rmSync(f.configs({ host: "web" })[0]), /config-0\.md: 파일을 읽지 못했다\(ENOENT\)/],
      [(f) => f.configs("```json\n{ host: }\n```\n"), /config-0\.md: JSON 을 읽지 못했다/],
      [(f) => f.configs({ host: "web", backups: {} }), /config-0\.md: backups: 모르는 항목이다/],
      [(f) => f.configs({ hosts: "web" }), /host 가 없거나/],
      [(f) => f.configs({ host: "web" }, { host: "web" }), /설정이 여럿이다/],
    ]
    for (const [setup, reason] of cases) {
      const f = new Flow()
      setup(f)
      const r = await f.target()
      assert.equal(r.code, 3, String(reason))
      assert.match(r.stderr, reason)
      assert.deepEqual([f.json("target.json").state, f.json("target.json").config], ["error", null])
    }
  })

  test("다른 서버의 설정이 깨져 있어도 이 서버의 설정을 찾았으면 쓴다", async () => {
    const f = new Flow()
    f.configs({ host: "web" }, "깨진 파일")
    assert.equal((await f.target()).code, 0)
  })

  test("--overlay 로 준 설정이 다른 서버의 것이면 막는다", async () => {
    const f = new Flow()
    f.known.set("other.example.com", KEY_B)
    const path = write(f.file("cfg.md"), overlayMarkdown({ host: "other" }))
    const r = await f.target("--host", "web", "--overlay", path)
    assert.equal(r.code, 3)
    assert.match(r.stderr, /다른 서버의 설정이다/)
  })

  test("설정의 사용자와 다른 사용자로 접속하면 설정의 접속 이름으로 바꾼다", async () => {
    const f = new Flow()
    f.configs({ host: "web" })
    const r = await f.target("--host", "root-web")
    assert.equal(r.code, 0, r.stderr)
    assert.equal(f.json("target.json").host, "web")
    assert.match(r.stdout, /접속 이름을 web 로 바꿨다/)
  })

  test("이 컴퓨터가 대상이면 ssh 로 접속하지 않고, 자기를 가리키는 설정을 찾는다(REQ4)", async () => {
    for (const host of ["localhost", "web-1"]) {
      const f = new Flow()
      f.configs({ host })
      assert.equal((await f.target("--local")).code, 0)
      assert.deepEqual([f.json("target.json").host, f.json("target.json").state], [null, "ok"])
      assert.ok(f.server.opened.every(([command]) => command === "sh"))
    }
    const f = new Flow()
    f.configs({ host: "web" })
    f.known.set("web.example.com", KEY_A)
    assert.equal((await f.target("--local")).code, 0)
    assert.equal(f.json("target.json").state, "ok", "호스트 키로도 찾는다")
  })

  test("접속 실패는 1, 리눅스가 아니면 4, 접속 이름 꼴이 아니면 2 다", async () => {
    const down = new Flow()
    down.server.refuse = 255
    const r = await down.target()
    assert.equal(r.code, 1)
    assert.match(r.stderr, /접속하지 못했다\(ssh web\).*조사도 정리도 하지 않는다/)
    const mac = new Flow()
    mac.server.os = "Darwin"
    assert.equal((await mac.target("--local")).code, 4)
    assert.equal((await new Flow().target("--host", "-oProxyCommand=x")).code, 2)
    assert.equal((await new Flow().target("--host", "web", "--local")).code, 2)
  })

  test("--list 는 접속하지 않고 등록된 설정을 보인다", async () => {
    const f = new Flow()
    const [path] = f.configs({ host: "web", aliases: ["web-ip"] })
    const r = await f.run("server_target", ["--list"])
    assert.deepEqual([r.code, r.stdout], [0, `web,web-ip\t${path}\n`])
    assert.deepEqual(f.server.opened, [])
  })
})

describe("가짜 서버", () => {
  test("모르는 명령에는 127 로 답해 빠뜨린 명령이 드러난다", async () => {
    const server = new FakeServer()
    const { openSession } = await import("../scripts/lib/session.ts")
    const { restoreHost, setHost } = await import("../scripts/io.ts")
    const before = setHost({ pipe: server.pipe })
    try {
      const s = await openSession({ host: null })
      assert.equal((await s.run(["shutdown"])).code, 127)
      await s.close()
    } finally {
      restoreHost(before)
    }
  })
})
