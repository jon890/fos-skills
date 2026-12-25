// server_target.ts 가 접속한 서버의 설정을 찾고, 틀리거나 모르면 막는지 본다(스펙 REQ1, REQ3, REQ4, REQ5).

import assert from "node:assert/strict"
import { readFileSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { describe, test } from "node:test"
import { overlayMarkdown, sampleConfig } from "./server-samples.ts"
import { write } from "./helpers.ts"
import { FakeServer, Flow, KEY_A, KEY_B } from "./server-helpers.ts"
import { compareKeys, parseKeys } from "../scripts/lib/same_server.ts"
import { configFiles } from "../scripts/lib/config_pointers.ts"
import { oddAt } from "../scripts/lib/plain_text.ts"
import { jsonBlock } from "../scripts/server_target.ts"

describe("설정 줄 읽기", () => {
  test("서버마다 한 줄씩 두고, 전부터 쓰던 「<이름> 오버레이」 줄도 읽는다(REQ5)", () => {
    const text = "# 맥\n- 앱 A 는 빼기\nmy-infra 오버레이: ~/infra/.claude/cleanup.md\n서버 설정: `/x/y.md`\n- 서버 설정: /x/y.md\n오버레이: 설명일 뿐이다\n"
    assert.deepEqual(configFiles(text, "/Users/me"), { paths: ["/Users/me/infra/.claude/cleanup.md", "/x/y.md"], unsure: [] })
    assert.deepEqual(configFiles('서버 설정: `/a.md` (웹 서버)\n**서버 설정**: "/b.md"\n서버 설정 파일: /c d.md', "/h"), { paths: ["/a.md", "/b.md", "/c d.md"], unsure: [] })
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
      assert.deepEqual(configFiles(line, "/h"), { paths: ["/P/c.md"], unsure: [] }, line)
    assert.deepEqual(configFiles("이 오버레이: 팀/개인 규칙을 덮는다\n## 서버 설정\n서버 설정은 따로 둔다", "/h"), { paths: [], unsure: [] })
  })

  test("설정 줄인데 절대 경로를 읽지 못하면 그 줄을 따로 낸다(REQ3)", () => {
    const lines = ["서버 설정: infra/web.md", "서버 설정: [web](/P/cfg.md)", "- 서버 설정: $HOME/web.md", "서버 설정:", "my-infra 오버레이: infra/web.md"]
    assert.deepEqual(configFiles(lines.join("\n"), "/h"), { paths: [], unsure: lines })
  })

  test("JSON 이 둘이면 앞뒤에 가로줄이나 목록 기호가 있어도 두 자리의 줄 번호를 정확히 알린다", () => {
    const one = '```json\n{ "host": "web" }\n```\n'
    const two = '~~~json\n{ "host": "old" }\n~~~\n'
    for (const [text, first, second] of [
      [`---\ntitle: x\n---\n\n${one}\n${two}`, 5, 9],
      [`${one}\n---\n\n${two}`, 1, 7],
      [`${two}\n-\n\n${one}`, 1, 7],
      [`> ${one}\n${one}`, 1, 5],
    ] as const)
      assert.throws(() => jsonBlock(text), new RegExp(`JSON 이 ${first}번째 줄과 ${second}번째 줄에 있어.*중괄호, 콜론을 뺀다`), text)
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
      [(f) => f.overlay("서버 설정: infra/web.md"), /설정인지 확인하지 못한 곳이 있다\(서버 설정: infra\/web\.md\)/],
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

  // 개인 오버레이 한 벌로 대상을 확인한다. FILE 은 body 를 적은 파일이다. body 가 null 이면 파일이 없다
  const lookup = async (overlay: string, body: string | null) => {
    const f = new Flow()
    const file = body === null ? "/없는/web.md" : write(f.file("web.md"), body)
    f.overlay(overlay.replaceAll("FILE", file))
    const r = await f.target()
    return { code: r.code, state: f.json("target.json").state, stderr: r.stderr }
  }
  const OTHER_SHAPES = [
    "## 서버 설정\n- web: `FILE`",
    "## 서버 설정\n### 홈서버 설정\n### 웹\n- FILE",
    "```ls``` 로 본다\n## 서버 설정\n- `FILE`",
    "| web | `FILE` |",
    "web 오버레이 파일: FILE",
    "서버 설정은 [FILE](https://git.example.com/infra/web.md) 에 있다",
    "서버 설정은 [web](file://FILE) 에 있다",
    "웹 서버는 `cat FILE` 로 본다",
    "- `web: FILE`",
    "이 오버레이는 웹 서버용이고 값은 `FILE` 에 있다",
  ]

  test("설정 파일을 안내한 줄과 다르게 적으면 파일이 맞든 틀리든 없든 설정 없음으로 넘기지 않고, 고칠 줄을 알리고 막는다(REQ3)", async () => {
    for (const overlay of OTHER_SHAPES)
      for (const body of ['```json\n{ "host": "web" }\n```\n', '```json\n{ "hots": "web" }\n```\n', null]) {
        const r = await lookup(overlay, body)
        assert.deepEqual([r.code, r.state], [3, "error"], `${overlay} ${body}`)
        assert.match(r.stderr, /설정인지 확인하지 못한 곳이 있다\(.*설정이면 "서버 설정: <절대 경로>" 한 줄로 새로 적는다/, overlay)
      }
  })

  test("설정 파일의 따옴표나 JSON 이 깨져 있어도 설정과 무관한 문서로 보지 않는다(REQ3)", async () => {
    for (const body of [
      "```json\n{ “host”: “web” }\n```",
      "```json\n{ 'host': 'web' }\n```",
      '```json\n{ host: "web" }\n```',
      "```json\n{}\n```",
      '{ "hots": "web" }',
      "host: web",
      "| lock | /srv/ops.lock |",
      "",
    ])
      assert.equal((await lookup("값은 `FILE` 에 있다", body)).code, 3, body)
  })

  test("가리킨 파일을 읽었고 설정 항목이 없으면 막지 않는다(REQ3)", async () => {
    for (const overlay of [...OTHER_SHAPES.filter((x) => !x.includes("://")), "이 오버레이의 배경은 `FILE` 에 있다", "참고: [배경](FILE), FILE."])
      assert.deepEqual((({ code, state }) => [code, state])(await lookup(overlay, "# 배경\n\n호스트 이름과 잠금을 설명한다.\n")), [0, "none"], overlay)
  })

  test("절대 경로로 읽을 수 없는 파일을 가리키는 줄은 확인할 수 없으므로 막는다(REQ3)", () => {
    for (const line of [
      "서버 설정은 `infra/web.md` 에 있다",
      "서버 설정은 `$HOME/infra/web.md` 에 있다",
      "- web: infra/web.md",
      "서버 설정은 https://example.com:8080/a.md 를 본다",
      "서버 설정은 /없는/web.yaml 에 있다",
      "서버 설정: `/P/a.md`, `infra/b.md`",
    ])
      assert.deepEqual(configFiles(line, "/h").unsure, [line])
    assert.deepEqual(configFiles('```json\n{ "host": "web" }\n```', "/h").unsure, ["1번째 줄부터 적힌 JSON 값"])
  })

  test("가리킨 파일이 진짜 설정을 다시 가리키는 목록이거나 UTF-16 으로 저장됐으면 설정 없음으로 넘기지 않는다(REQ3)", async () => {
    const utf16 = [...'```json\n{ "host": "web" }\n```\n'].join("\0")
    for (const line of ["서버 설정은 `FILE` 에 있다", "| 서버 설정 | `FILE` |", "목록: FILE"])
      for (const body of ["- 웹: /P/real.md", "웹 오버레이: /P/real.conf", utf16]) assert.equal((await lookup(line, body)).code, 3, `${line} ${JSON.stringify(body)}`)
  })

  test("설정 줄의 값이 절대 경로로 풀리지 않는 경로면 뒤에 설명이 붙어도 막는다(REQ3)", () => {
    for (const value of ["$HOME/infra/web.conf (웹 서버)", "${HOME}/my infra/web.conf", "./web.conf 를 읽는다", "../web.conf 를 읽는다", "~me/web.conf 를 읽는다"])
      for (const name of ["web 오버레이", "1. 서버 설정"]) assert.deepEqual(configFiles(`${name}: ${value}`, "/h").unsure, [`${name}: ${value}`])
  })

  test("막힌 줄은 안내한 대로 파일 이름과 경로만 지우면 풀리고, 셸 변수는 JSON 값으로 보지 않는다(REQ3)", async () => {
    for (const [line, path] of [
      ["- `*.md` 파일은 지우지 않는다", "*.md"],
      ["- 앱 정리 기준은 `docs/apps.md` 를 본다", "docs/apps.md"],
      ["- 도커 오버레이 폴더(/var/lib/docker/overlay2)는 직접 지우지 않는다", "/var/lib/docker/overlay2"],
      ["이 오버레이를 고치면 /fos-skills:machine-cleanup 을 다시 돌린다", "/fos-skills:machine-cleanup"],
      ["web 오버레이: ./web.conf 를 읽는다", "./web.conf"],
    ]) {
      const r = await lookup(line, null)
      assert.equal(r.code, 3, line)
      assert.match(r.stderr, /설정이 아니면 줄을 지우거나, U\+ 로 알린 글자와 파일 이름, 경로를 빼고 새로 적는다/)
      assert.equal((await lookup(line.replace(path, ""), null)).code, 0, line)
    }
    assert.deepEqual(configFiles("- `${WORK:-/tmp}` 는 뺀다", "/h").unsure, [])
    assert.deepEqual(configFiles('앞 줄\n{ "host": "web" }', "/h").unsure, ["2번째 줄부터 적힌 JSON 값"])
  })

  test("파일을 가리키지 않는 설명 문장은 막지 않는다(REQ3)", async () => {
    const lines = [
      "홈서버 설정: 도커 이미지는 빼기",
      "웹 서버 설정: nginx, tomcat",
      "오버레이: docker/npm 은 정리하지 않는다",
      "오버레이: CI/CD 는 뺀다",
      "서버 설정은 웹 / DB 로 나눈다",
      "## 서버 설정",
      "서버 설정은 CLAUDE 지침에 적지 않는다",
      "~/Library/Caches/app 은 빼기",
    ]
    assert.deepEqual(configFiles(lines.join("\n"), "/h"), { paths: [], unsure: [] })
  })

  test("개인 오버레이의 줄바꿈이 CRLF 여도 LF 와 같은 결과를 낸다(REQ3)", async () => {
    for (const eol of ["\n", "\r\n"])
      for (const [entry, code, state] of [
        ['"host": "web"', 0, "ok"],
        ['"hots": "web"', 3, "error"],
      ] as const)
        for (const line of ["서버 설정: FILE", "서버 설정: `FILE`", "- web 오버레이: FILE"]) {
          const f = new Flow()
          const file = write(f.file("web.md"), ["```json", `{ ${entry} }`, "```", ""].join(eol))
          f.overlay(["앞 줄", line.replace("FILE", file), "뒷 줄"].join(eol))
          assert.equal((await f.target()).code, code, JSON.stringify([eol, entry, line]))
          assert.equal(f.json("target.json").state, state)
        }
  })

  // 안내한 줄로 설정을 적은 개인 오버레이를 save 로 저장하고 대상을 확인한다. 확장자는 .md 가 아니다
  const savedAs = async (save: (text: string) => string | Buffer, name = "web.conf") => {
    const f = new Flow()
    const file = write(f.file(name), '```json\n{ "host": "web" }\n```\n')
    f.overlay("")
    writeFileSync(join(f.box.home, ".claude/overlays/machine-cleanup.md"), save(`# 예외\n서버 설정: ${file}\n`))
    const r = await f.target()
    return { code: r.code, state: f.json("target.json").state, stderr: r.stderr }
  }

  const utf16 = (text: string): Buffer => Buffer.from(`\uFEFF${text}`, "utf16le")
  // EUC-KR 의 "서버 설정" 뒤에 나머지 글을 붙인다
  const eucKr = (text: string): Buffer => Buffer.concat([Buffer.from([0xbc, 0xad, 0xb9, 0xf6, 0x20, 0xbc, 0xb3, 0xc1, 0xa4]), Buffer.from(text.slice(text.indexOf(":")))])

  test("개인 오버레이가 UTF-16 이나 EUC-KR 로 저장됐거나 깨진 글자가 있으면 막고, 몇 번째 줄을 어떻게 고칠지 알린다(REQ3)", async () => {
    for (const [save, where] of [
      [utf16, "1번째 줄에 깨졌거나 보이지 않는 글자(U+FFFD)"],
      [(text: string) => utf16(text).swap16(), "1번째 줄에 깨졌거나 보이지 않는 글자(U+FFFD)"],
      [(text: string) => utf16(text).subarray(2), "1번째 줄에 깨졌거나 보이지 않는 글자(U+0000)"],
      [eucKr, "1번째 줄에 깨졌거나 보이지 않는 글자(U+FFFD)"],
      [(text: string) => `${text}- 깨진 이름 \uFFFD.txt`, "3번째 줄에 깨졌거나 보이지 않는 글자(U+FFFD)"],
    ] as const) {
      const r = await savedAs(save)
      assert.deepEqual([r.code, r.state], [3, "error"], where)
      assert.ok(r.stderr.includes(where), r.stderr)
      assert.match(r.stderr, /UTF-8 로 다시 저장하고, 이미 UTF-8 이면 그 글자를 지운다/)
    }
    assert.equal((await savedAs((text) => `${text}- 깨진 이름 .txt`)).code, 0, "안내대로 글자를 지우면 풀린다")
  })

  test("개인 오버레이의 한글이 자모로 풀려(NFD) 저장됐으면 설정 없음으로 넘기지 않고, 막고 고칠 줄을 알린다(REQ3)", async () => {
    const r = await savedAs((text) => text.normalize("NFD"))
    assert.deepEqual([r.code, r.state], [3, "error"])
    assert.match(r.stderr, /2번째 줄의 보이지 않거나 풀어 쓴 글자 U\+1109/)
  })

  test("설정 줄에 폭 없는 공백 같은 보이지 않는 글자가 끼었으면 그 글자를 알리고 막는다(REQ3)", async () => {
    for (const code of [0x200b, 0x200c, 0x200d, 0x200e, 0x2060, 0x00ad, 0x3164]) {
      const r = await savedAs((text) => text.replace("서버 설정", `서버${String.fromCodePoint(code)} 설정`))
      assert.deepEqual([r.code, r.state], [3, "error"], code.toString(16))
      assert.ok(r.stderr.includes(`2번째 줄의 보이지 않거나 풀어 쓴 글자 U+${code.toString(16).toUpperCase().padStart(4, "0")}`), r.stderr)
    }
    // 글자를 지우면 경로가 옆 글자에 붙는 줄
    for (const line of ["web 서버 설정\u200B/P/web.conf", "web: /P/web.md\u200Bweb server", "서버 설정: `/P/a.conf` (웹)\u200B"]) assert.notDeepEqual(configFiles(line, "/h").unsure, [], line)
  })

  test("보이지 않는 글자로 막힌 줄은 안내한 대로, 설정이면 한 줄로 새로 적고 아니면 그 글자를 빼고 새로 적으면 풀린다(REQ3)", async () => {
    const stuck = await savedAs((text) => text.replace("서버 설정: ", "web 서버 설정\u200B"))
    assert.equal(stuck.code, 3)
    assert.match(stuck.stderr, /2번째 줄의 보이지 않거나 풀어 쓴 글자 U\+200B\)\. 설정이면 "서버 설정: <절대 경로>" 한 줄로 새로 적는다\. 경로는 \/ 나 ~\/ 로 시작해야 읽는다\. 설정이 아니면/)
    assert.doesNotMatch(stuck.stderr, /U\+200B 를 지/, "설정인 줄에서 글자만 지우면 경로가 옆 글자에 붙는다")
    assert.equal((await savedAs((text) => text)).state, "ok")
    for (const line of ["- 개인\u200D용 오버레이다", `## ${"개인 오버레이".normalize("NFD")}`]) {
      assert.equal((await lookup(line, null)).code, 3, line)
      assert.equal((await lookup(line.normalize("NFC").replaceAll("\u200D", ""), null)).code, 0, line)
    }
  })

  test("흔한 이모지와 파일 맨 앞의 BOM, 설정과 무관한 줄의 보이지 않는 글자는 막지 않고, 설정 파일의 이름은 적힌 글자 그대로 연다(REQ3)", async () => {
    for (const save of [
      (text: string) => `\uFEFF${text}`,
      (text: string) => `\uFEFF${text.slice(text.indexOf("서버"))}`,
      (text: string) => `${text}- ⚠️ 👩‍💻 이 오버레이는 웹 서버용이다\n- 앱\u200B A 는 빼기\n- ${"다운로드 폴더".normalize("NFD")}는 빼기\n`,
    ])
      assert.equal((await savedAs(save)).state, "ok")
    assert.deepEqual(configFiles(`\uFEFF⚠️ 이 오버레이는 웹 서버용이다\n- 앱\u200B A 는 빼기\n서버 설정: /P/${"웹".normalize("NFD")}.conf`, "/h"), {
      paths: [`/P/${"웹".normalize("NFD")}.conf`],
      unsure: [],
    })
    for (const name of ["w\u200Beb.conf", "웹.conf".normalize("NFD")]) assert.equal((await savedAs((text) => text, name)).state, "ok", name)
  })

  test("가리킨 목록 파일의 저장 방식이 다르거나 보이지 않는 글자가 끼어도 무관한 문서로 보지 않는다(REQ3)", async () => {
    const list = "웹 서버 설정: /P/web.conf\n"
    for (const body of ["웹: /P/web.md\u200Bweb server\n", list.normalize("NFD"), list.replace("서버", "서버\u2060"), eucKr(list), utf16(list)]) {
      const f = new Flow()
      const file = write(f.file("list.md"), "")
      writeFileSync(file, body)
      f.overlay(`목록: ${file}`)
      assert.equal((await f.target()).code, 3, JSON.stringify(body))
    }
  })

  // 소유한 경로를 하나 적은 설정 파일을 save 가 고친 대로 저장하고 대상을 확인한다
  async function configSavedAs(save: (text: string) => string | Buffer): Promise<{ code: number | null; state: string; stderr: string }> {
    const f = new Flow()
    const [file] = f.configs({ host: "web", owned_paths: [{ path: "/srv/wt/사진", owner: "배포" }] })
    writeFileSync(file, save(readFileSync(file, "utf8")))
    const r = await f.target()
    return { code: r.code, state: f.json("target.json").state, stderr: r.stderr }
  }

  test("설정 파일이 EUC-KR 이나 UTF-16 이거나 경로에 보이지 않는 글자가 끼었으면 막고, 몇 번째 줄의 어떤 글자인지 알린다(REQ3)", async () => {
    // "사진" 만 EUC-KR 인 파일. 나머지 한글은 뺀다
    const eucKrPath = (text: string): Buffer => {
      const [head, tail] = text.replace("가상 서버 설정", "web").replace("설명.", "note").replace("배포", "deploy").split("사진")
      return Buffer.concat([Buffer.from(head), Buffer.from([0xbb, 0xe7, 0xc1, 0xf8]), Buffer.from(tail)])
    }
    for (const [save, where] of [
      [eucKrPath, "10번째 줄에 깨졌거나 보이지 않는 글자(U+FFFD)"],
      [(text: string) => utf16(text).subarray(2), "1번째 줄에 깨졌거나 보이지 않는 글자(U+0000)"],
      [(text: string) => text.replace("사진", "사\u200B진"), "10번째 줄에 깨졌거나 보이지 않는 글자(U+200B)"],
      [(text: string) => text.replace("사진", "사진\u2060"), "10번째 줄에 깨졌거나 보이지 않는 글자(U+2060)"],
      [(text: string) => text.replace("사진", "사진\u0085"), "10번째 줄에 깨졌거나 보이지 않는 글자(U+0085)"],
    ] as const) {
      const r = await configSavedAs(save)
      assert.deepEqual([r.code, r.state], [3, "error"], where)
      assert.ok(r.stderr.includes(where), r.stderr)
    }
  })

  test("이상한 글자가 든 설정 파일이 하나라도 있으면 어느 서버의 것이든 막고, --list 도 그 줄을 알린다(REQ3)", async () => {
    const odd = /번째 줄에 깨졌거나 보이지 않는 글자\(U\+200B\)/
    const web = { host: "web", owned_images: [{ pattern: "app", owner: "배포" }] }
    const example = overlayMarkdown({ host: "other" })
    for (const items of [
      [overlayMarkdown({ host: "other" }).replace("설명", "설\u200B명")],
      [overlayMarkdown(web).replace("설명", "설\u200B명"), { host: "web" }],
      [{ host: "web" }, overlayMarkdown({ host: "other", aliases: ["we\u200Bb"] })],
      [{ host: "web" }, overlayMarkdown({ host: "other", "alia\u200Bses": ["web"] })],
      [{ host: "web" }, overlayMarkdown({ host: "we\u200Bb" })],
      [overlayMarkdown(web).replace("```json", "```json\u200B") + example],
      [overlayMarkdown(web).replace("```json", "\u200B```json") + example],
    ]) {
      const f = new Flow()
      for (const name of ["other", "other.example.com"]) f.known.set(name, KEY_B)
      f.configs(...items)
      const r = await f.target()
      assert.deepEqual([r.code, f.json("target.json").state], [3, "error"], JSON.stringify(items))
      assert.match(r.stderr, odd)
      assert.match((await f.run("server_target", ["--list"])).stdout, odd)
    }
  })

  test("이모지를 연결하는 U+200D 와 U+FE0F 만 정상이고, 다른 자리의 U+200D 와 제어 문자는 이상한 글자로 본다(REQ3)", () => {
    for (const text of ["👩‍💻 담당", "👩🏽‍💻", "🏳️‍🌈", "👨‍👩‍👧", "⚠️", "\uFEFF첫 줄", "탭\t과\r\n줄바꿈", "한글".normalize("NFD")]) assert.equal(oddAt(text), null, JSON.stringify(text))
    for (const text of ["a\u200Db", "👩\u200D", "\u200D💻", "👩\u200Db", "👩\u200B💻", "가\uFEFF", "\n\uFEFF", "a\u0001", "a\u007F", "a\u0085", "a\0", "\uFFFD", "\u3164"])
      assert.match(oddAt(text) ?? "", /번째 줄에/, JSON.stringify(text))
    assert.match(oddAt("a\nb\n가\u200B")!, /^3번째 줄에 깨졌거나 보이지 않는 글자\(U\+200B\)/)
  })

  test("설정 파일 맨 앞의 BOM, 흔한 이모지, NFD 한글, JSON 의 \\u200b 표기는 막지 않는다(REQ3, REQ5)", async () => {
    for (const save of [
      (text: string) => `\uFEFF${text}`,
      (text: string) => text.replace("설명.", "⚠️ 👩‍💻 설명"),
      (text: string) => text.normalize("NFD"),
      (text: string) => text.replace("사진", "사\\u200b진"),
    ])
      assert.equal((await configSavedAs(save)).state, "ok")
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

  test("설정 파일에 JSON 이 둘 이상 있으면 여는 줄을 어떻게 적었든 어느 것이 설정인지 모르므로 막고, 그 줄을 알린다(REQ3)", async () => {
    const json = (host: string): string => JSON.stringify({ host }, null, 2)
    const block = (open: string, body: string, close = "```"): string => `${open}\n${body}\n${close}\n`
    const real = block("```json", json("other"))
    const extra = [
      ...["``` json", "```JSON", "```jsonc", "````json", "```"].map((open) => block(open, json("web"), open.startsWith("````") ? "````" : "```")),
      block("~~~json", json("web"), "~~~"),
      block("~~~", json("web"), "~~~"),
      block("  ```json", json("web"), "  ```"),
      block("> ```json", json("web"), "> ```"),
      block("```", '"owned_paths": []'),
      block("```js", "{ host: 'web' }"),
      block("```", `{\n  // 웹 서버\n  "host": "web"\n}`),
      json("web"),
      `<!--\n${real}-->\n`,
    ]
    for (const other of extra)
      for (const text of [`${other}\n${real}`, `${real}\n${other}`]) {
        const f = new Flow()
        for (const name of ["other", "other.example.com"]) f.known.set(name, KEY_B)
        f.configs(`# 서버\n\n${text}`)
        const r = await f.target()
        assert.deepEqual([r.code, f.json("target.json").state, f.json("target.json").config], [3, "error", null], text)
        assert.match(r.stderr, /config-0\.md: .*코드 블록/, text)
        // 진짜 설정이 앞에 있든 뒤에 있든 두 자리를 모두 알린다
        const lines = `# 서버\n\n${text}`.split("\n")
        const told = /JSON 이 (\d+)번째 줄과 (\d+)번째 줄/.exec(r.stderr)
        if (told) assert.ok(Number(told[1]) < Number(told[2]) && [told[1], told[2]].some((n) => lines[Number(n) - 1] === "```json"), text)
      }
  })

  test("JSON 블록이 하나로 정해지지 않은 설정 파일이 있으면 이 서버의 설정을 따로 찾았어도 막는다(REQ3)", async () => {
    const f = new Flow()
    f.configs({ host: "web" }, `${overlayMarkdown({ host: "other" })}\n~~~json\n{ "host": "web", "owned_paths": [] }\n~~~\n`)
    const r = await f.target()
    assert.equal(r.code, 3)
    assert.match(r.stderr, /config-1\.md: JSON 이 5번째 줄과 11번째 줄에 있어/)
  })

  test("JSON 이 아닌 코드 블록과 설명이 함께 있어도 설정 블록 하나를 그대로 읽는다(REQ5)", async () => {
    const f = new Flow()
    f.configs(`# 서버\n\n\`\`\`text\n서버 설정: /x/web.md\n\`\`\`\n\n- \`host\`: 접속 이름, \`\${HOME}\` 은 쓰지 않는다\n\n${overlayMarkdown({ host: "web" })}\n~~~sh\nls\n~~~\n`)
    const r = await f.target()
    assert.equal(r.code, 0, r.stderr)
    assert.deepEqual(f.json("target.json").config, { host: "web" })
  })

  test("설정 파일에 일반 공백과 다른 공백이나 빈칸처럼 보이는 글자가 있으면 막고 줄을 알린다(REQ3)", async () => {
    for (const [char, code] of [
      ["\u00A0", "U+00A0"],
      ["\u2800", "U+2800"],
      ["\u3000", "U+3000"],
      ["\u2028", "U+2028"],
      ["\uFFF9", "U+FFF9"],
      ["\uFE0F", "U+FE0F"],
    ]) {
      const f = new Flow()
      f.configs({ host: "web", owned_images: [{ pattern: `app${char}*`, owner: "배포" }] })
      const r = await f.target()
      assert.equal(r.code, 3, code)
      assert.ok(r.stderr.includes(`(${code})`) && /\d+번째 줄/.test(r.stderr), r.stderr)
    }
    const fine = new Flow()
    fine.configs(`\uFEFF${overlayMarkdown({ host: "web" })}\n⚠️ 1️⃣ 메모\n`)
    assert.equal((await fine.target()).code, 0)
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
