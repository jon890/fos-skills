// server_target.ts 가 접속한 서버의 설정을 찾고, 틀리거나 모르면 막는지 본다(스펙 REQ1, REQ3, REQ4, REQ5).

import assert from "node:assert/strict"
import { rmSync, writeFileSync } from "node:fs"
import { describe, test } from "node:test"
import { overlayMarkdown, sampleConfig } from "./hs-helpers.ts"
import { write } from "./helpers.ts"
import { FakeServer, Flow, KEY_A, KEY_B } from "./server-helpers.ts"
import { compareKeys, parseKeys } from "../scripts/lib/same_server.ts"
import { looksLikeConfig, pointers } from "../scripts/lib/config_pointers.ts"
import { jsonBlock } from "../scripts/server_target.ts"

describe("설정 줄 읽기", () => {
  test("서버마다 한 줄씩 두고, 전부터 쓰던 「<이름> 오버레이」 줄도 읽는다(REQ5)", () => {
    const text = "# 맥\n- 앱 A 는 빼기\nmy-infra 오버레이: ~/infra/.claude/cleanup.md\n서버 설정: `/x/y.md`\n- 서버 설정: /x/y.md\n오버레이: 설명일 뿐이다\n"
    assert.deepEqual(pointers(text, "/Users/me"), { paths: ["/Users/me/infra/.claude/cleanup.md", "/x/y.md"], bad: [], maybe: [] })
    assert.deepEqual(pointers('서버 설정: `/a.md` (웹 서버)\n**서버 설정**: "/b.md"\n서버 설정 파일: /c d.md', "/h"), { paths: ["/a.md", "/b.md", "/c d.md"], bad: [], maybe: [] })
    for (const line of [
      "1. 서버 설정: /P/c.md",
      "> 서버 설정: /P/c.md",
      "- [x] 서버 설정: `/P/c.md`",
      "web 서버 설정: /P/c.md",
      "웹 서버 오버레이: /P/c.md",
      "오버레이: /P/c.md",
      "**web 오버레이**: /P/c.md",
      "1. web 오버레이: /P/c.md",
    ])
      assert.deepEqual(pointers(line, "/h"), { paths: ["/P/c.md"], bad: [], maybe: [] }, line)
    assert.deepEqual(pointers("이 오버레이: 팀/개인 규칙을 덮는다\n## 서버 설정\n서버 설정은 따로 둔다", "/h"), { paths: [], bad: [], maybe: [] })
  })

  test("설정 줄인데 절대 경로를 읽지 못하면 그 줄을 따로 낸다(REQ3)", () => {
    const lines = ["서버 설정: infra/web.md", "서버 설정: [web](/P/cfg.md)", "- 서버 설정: $HOME/web.md", "서버 설정:", "my-infra 오버레이: infra/web.md"]
    assert.deepEqual(pointers(lines.join("\n"), "/h"), { paths: [], bad: lines, maybe: [] })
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

  test("설정 줄의 경로를 읽지 못하거나, 같은 항목이 두 번 있거나, 별칭 항목이 틀렸으면 설정 없는 서버로 넘기지 않는다(REQ3)", async () => {
    const cases: [(f: Flow) => void, RegExp][] = [
      [(f) => f.overlay("서버 설정: infra/web.md"), /설정 줄에서 절대 경로를 읽지 못했다\(서버 설정: infra\/web\.md\)/],
      [(f) => f.configs('```json\n{ "host": "web", "owned_images": [{ "pattern": "a", "owner": "b" }], "owned_images": [] }\n```\n'), /같은 항목이 두 번 있다: owned_images/],
      [(f) => f.configs({ host: "other", alias: ["web"] }), /alias: 모르는 항목이다.*이 서버의 설정인지 확인하지 못했다/],
      [(f) => f.configs({ host: "other", aliases: "web" }), /aliases: .*목록이어야 한다/],
    ]
    for (const [setup, reason] of cases) {
      const f = new Flow()
      f.known.set("other.example.com", KEY_B)
      setup(f)
      const r = await f.target()
      assert.equal(r.code, 3, String(reason))
      assert.match(r.stderr, reason)
    }
  })

  test("설정 줄의 꼴이 아니어도 개인 오버레이에 적힌 설정 파일을 찾고, 설명 문장은 막지 않는다(REQ3)", async () => {
    const config = '```json\n{ "host": "web" }\n```\n'
    for (const text of ["## 서버 설정\n- web: `FILE`", "| web 오버레이 | `FILE` |", "web 오버레이 파일: FILE", "서버 설정: `/P/other.md`, `FILE`", "서버 설정은 `FILE` 에 있다"]) {
      const f = new Flow()
      f.known.set("other.example.com", KEY_B)
      const file = f.file("web.md")
      writeFileSync(file, config)
      f.overlay(text.replace("FILE", file).replace("/P/other.md", file))
      assert.equal((await f.target()).code, 0, text)
      assert.equal(f.json("target.json").state, "ok", text)
    }
    const prose = new Flow()
    prose.overlay("홈서버 설정: 도커 이미지는 빼기\n웹 서버 설정: nginx, tomcat\n오버레이: docker/npm 은 정리하지 않는다\n오버레이: CI/CD 는 뺀다\n참고: `/없는/파일.md`")
    assert.equal((await prose.target()).code, 0)
    assert.equal(prose.json("target.json").state, "none")
    const gone = new Flow()
    gone.overlay("서버 설정은 `/없는/web.md` 에 있다")
    assert.equal((await gone.target()).code, 3)
  })

  test("서버 설정을 말하는 줄의 파일이 설정 꼴이 아니거나 host 가 틀리면 설정 없음으로 넘기지 않고 막는다(REQ3)", async () => {
    const run = async (line: string, body: string) => {
      const f = new Flow()
      f.overlay(line.replaceAll("FILE", write(f.file("web.md"), body)))
      const r = await f.target()
      return { code: r.code, state: f.json("target.json").state, stderr: r.stderr, path: f.file("web.md") }
    }
    const broken: [string, RegExp][] = [
      ['```json\n{ "hots": "web" }\n```\n', /host 가 없거나/],
      ['{ "host": "web" }\n', /json 코드 블록이 없다/],
      ['```json\n{ "host": "web", }\n```\n', /JSON 을 읽지 못했다/],
      ["", /json 코드 블록이 없다/],
    ]
    for (const line of ["서버 설정 파일은 `FILE` 에 있다", "| 서버 설정 | `FILE` |", "## 서버 설정\n### 운영\n- web: `FILE`", "web 오버레이 파일: FILE", "서버 설정: `/P/web.md`, `FILE`"])
      for (const [body, reason] of broken) {
        const r = await run(line, body)
        assert.deepEqual([r.code, r.state], [3, "error"], `${line} ${body}`)
        assert.match(r.stderr, reason, line)
        assert.ok(r.stderr.includes(r.path), "고칠 파일을 알린다")
      }
    for (const line of ["정리 순서는 `FILE` 을 본다", "이 오버레이의 배경은 `FILE` 에 있다", "## 서버 설정\n- 배경: `FILE`\n", "## 서버 설정\n없음\n## 참고\n- `FILE`"])
      assert.deepEqual((({ code, state }) => [code, state])(await run(line, "# 배경\n\n그냥 문서다.\n")), [0, "none"], line)
  })

  test("서버 설정 제목 안에 하위 제목이나 코드 블록이 있어도 그 절의 틀린 설정을 막는다(REQ3)", async () => {
    for (const middle of ["### 홈서버 설정\n- 없음\n### 웹", "### 홈서버\n### 웹 서버 설정\n### 웹", "```sh\n# 주석\n```", "~~~\n## 예\n~~~"])
      for (const body of ['```json\n{ "hots": "web" }\n```\n', null]) {
        const f = new Flow()
        const file = body === null ? "/없는/web.md" : write(f.file("web.md"), body)
        f.overlay(`## 서버 설정\n${middle}\n- \`${file}\``)
        assert.equal((await f.target()).code, 3, `${middle} ${body}`)
      }
  })

  test("서버 설정을 말하는 줄이나 그 제목 아래에 절대 경로가 아닌 파일을 적으면 고칠 줄을 알리고 막는다(REQ3)", () => {
    for (const line of ["서버 설정은 `infra/web.md` 에 있다", "서버 설정은 `$HOME/infra/web.md` 에 있다", "| 서버 설정 | infra/web.md |", "서버 설정: `/P/a.md`, `infra/b.md`"])
      assert.deepEqual(pointers(line, "/h").bad, [line])
    assert.deepEqual(pointers("## 서버 설정\n- web: `infra/web.md`", "/h").bad, ["- web: `infra/web.md`"])
    assert.deepEqual(pointers("서버 설정은 `/P/my infra/web.md` 에 있다", "/h").maybe, [{ path: "/P/my infra/web.md", near: "named" }])
    assert.deepEqual(pointers("서버 설정은 [web.md](/P/web.md)에 있다", "/h"), { paths: [], bad: [], maybe: [{ path: "/P/web.md", near: "named" }] })
    assert.deepEqual(pointers("서버 설정의 꼴은 https://example.com/a.md 를 본다\n브라우저 오버레이는 `docs/b.md` 를 본다\n정리 순서는 `docs/c.md` 를 본다", "/h"), { paths: [], bad: [], maybe: [] })
  })

  test("설정과 무관한 문서의 JSON 예제 때문에 정상 서버를 막지 않고, 항목 이름의 오타는 설정으로 본다(REQ3)", () => {
    const doc = '# 배경\n```json\n{ "image": "a", "ports": [1] }\n```\n'
    for (const near of ["section", "hinted", "other"] as const) assert.ok(!looksLikeConfig(doc, near), near)
    assert.ok(!looksLikeConfig('{ "host": "localhost", "port": 3306 }', "other"))
    for (const text of ['{ "host": "web" }', '{ "host": "web", "owned_imagse": [] }', '{ "host": "web", "docker": {}, "lock": "/x", }']) assert.ok(looksLikeConfig(text, "other"), text)
    for (const text of ['{ "hots": "web" }', '{ "hostname": "web" }', '{ "onwed_images": [] }', "host: web\n", ""]) assert.ok(looksLikeConfig(text, "section"), text)
    assert.equal(pointers("이 오버레이의 배경은 `/P/doc.md` 에 있다", "/h").maybe[0].near, "other", "자기 자신을 말하는 줄이다")
  })

  test("개인 오버레이의 줄바꿈이 CRLF 여도 LF 와 같은 결과를 낸다(REQ3)", async () => {
    for (const eol of ["\n", "\r\n"])
      for (const [entry, code, state] of [
        ['"host": "web"', 0, "ok"],
        ['"hots": "web"', 3, "error"],
      ] as const)
        for (const line of ["서버 설정: FILE", "서버 설정: `FILE`", "- web 오버레이: FILE", "서버 설정은 `FILE` 에 있다"]) {
          const f = new Flow()
          const file = write(f.file("web.md"), ["```json", `{ ${entry} }`, "```", ""].join(eol))
          f.overlay(["앞 줄", line.replace("FILE", file), "뒷 줄"].join(eol))
          assert.equal((await f.target()).code, code, JSON.stringify([eol, entry, line]))
          assert.equal(f.json("target.json").state, state)
        }
  })

  test("known_hosts 의 키로 같은 서버인 것을 알고, 서버의 키 파일과 어긋나면 모름으로 막는다(REQ3)", async () => {
    const f = new Flow()
    f.configs({ host: "web" })
    f.known.set("web.example.com", KEY_B)
    f.known.set("192.0.2.10", KEY_B)
    assert.equal((await f.target("--host", "web-ip")).code, 0)
    assert.equal(f.json("target.json").state, "ok")
    f.known.set("web.example.com", `ssh-ed25519 ${"C".repeat(60)}`)
    assert.equal((await f.target("--host", "web-ip")).code, 3)
  })

  test("경유지만 다른 같은 사설 주소는 같은 서버로도 다른 서버로도 보지 않는다(REQ3)", async () => {
    const f = new Flow()
    f.configs({ host: "site-a" })
    f.known.set("10.0.0.5", KEY_A)
    assert.equal((await f.target("--host", "site-b")).code, 3)
  })

  test("이 컴퓨터가 대상일 때 호스트 이름만 같고 키가 다르거나, 설정의 사용자가 다르면 막는다(REQ4)", async () => {
    const f = new Flow()
    f.configs({ host: "web-1" })
    f.known.set("web-1", KEY_B)
    assert.equal((await f.target("--local")).code, 3)
    const user = new Flow()
    user.configs({ host: "localhost" })
    user.server.user = "root"
    const r = await user.target("--local")
    assert.equal(r.code, 3)
    assert.match(r.stderr, /설정의 사용자\(example-user\)와 지금 사용자\(root\)가 다르다/)
  })

  test("다른 서버의 설정이 깨져 있어도 이 서버의 설정을 찾았으면 쓴다", async () => {
    const f = new Flow()
    f.configs({ host: "web" }, "깨진 파일")
    const r = await f.target()
    assert.equal(r.code, 0)
    assert.match(r.stdout, /읽지 못한 설정이 있다/)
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
