// presentation 의 check-deck 명령 경계 테스트. 덱 HTML 을 임시 폴더에 쓰고 stdout 줄, stderr, 종료 코드를 본다.
// 명령은 스킬 폴더 자리로 저장소 루트와 korean-check, browser-driver 를 찾으므로 임시 root 의 스킬 폴더를 main 에 주고, 가짜 드라이버를 둔다.
// 프로세스를 띄우지 않는다. main 을 직접 부르고 kit/io.ts 의 useIo 로 출력과 자식 실행을 바꿔 끼운다.
// korean-check 검사기는 그 모듈의 main 을 같은 프로세스에서 부르고, 드라이버는 테스트가 정한 응답으로 대신한다.
// 내보내는 스킬의 테스트라 Node 내장 모듈만 쓴다.

import assert from "node:assert/strict"
import { chmodSync, copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { after, describe, test } from "node:test"
import { fileURLToPath, pathToFileURL } from "node:url"
import { runInNewContext } from "node:vm"
import { DECK_BANNED, main } from "../scripts/check-deck.ts"
import { useIo } from "../scripts/kit/io.ts"

// ── 명령 경계: 구현을 바꿀 때 이 묶음만 고친다 ──
const SKILL = join(import.meta.dirname, "..")
const SCRIPTS = ["check-deck.ts", "io.ts"]
// ──

// 전역 금지어 표를 가진 korean-check. 스크립트와 같은 순서로 찾는다: 팀 배치의 형제 korean-check, 없으면 저장소의 내보내기 전용 원본
const SIBLING_CHECK = join(SKILL, "..", "korean-check")
const KOREAN_CHECK = existsSync(SIBLING_CHECK) ? SIBLING_CHECK : join(SKILL, "..", "..", "export-only-skills", "korean-check")
// korean-check 검사기와 그 출력 자리. 명령이 부르는 검사기 경로는 따로 기록하고, 검사는 이 모듈로 한다
type StyleCheck = { main: (argv: string[]) => number }
type StyleIo = { useIo: (next: { write?: (fd: 1 | 2, text: string) => void }) => object }
const styleCheck = (await import(pathToFileURL(join(KOREAN_CHECK, "scripts", "korean-style-check.ts")).href)) as StyleCheck
const styleIo = (await import(pathToFileURL(join(KOREAN_CHECK, "scripts", "io.ts")).href)) as StyleIo

const roots: string[] = []
after(() => roots.forEach((root) => rmSync(root, { recursive: true, force: true })))

const SLIDE = (n: number, active: boolean, title = `제목 ${n}`) =>
  `<!-- ${String(n).padStart(2, "0")} -->\n<section class="slide${active ? " active" : ""}" data-title="${title}"><h1>안녕 ${n}</h1></section>\n<template class="note">노트 ${n}</template>\n`

const DECK = `<!DOCTYPE html>
<html lang="ko"><head><meta charset="utf-8"><title>d</title><style>body{color:#000}</style></head>
<body>
<div id="pageno"></div><div id="ovgrid"></div><div id="sv-body"></div>
${SLIDE(1, true)}${SLIDE(2, false)}<script>var a = 1;</script>
</body></html>
`

type Spawned = { status: number; stdout: string; stderr: string }
// 드라이버 응답. argv 는 드라이버 이름 뒤의 인자다
type Driver = (argv: string[]) => Spawned

// korean-check 검사기를 같은 프로세스에서 부른다. 명령이 준 KOREAN_STYLE_RULES 를 그동안만 쓴다
function styleRun(args: string[], env: NodeJS.ProcessEnv | undefined): Spawned {
  const out = { 1: "", 2: "" }
  const previousIo = styleIo.useIo({ write: (fd, text) => void (out[fd] += text) })
  const previousRules = process.env.KOREAN_STYLE_RULES
  process.env.KOREAN_STYLE_RULES = env?.KOREAN_STYLE_RULES
  try {
    const status = styleCheck.main(args)
    return { status, stdout: out[1], stderr: out[2] }
  } finally {
    if (previousRules === undefined) delete process.env.KOREAN_STYLE_RULES
    else process.env.KOREAN_STYLE_RULES = previousRules
    styleIo.useIo(previousIo)
  }
}

function setup() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "check-deck-")))
  roots.push(root)
  const skill = join(root, "skills", "presentation")
  mkdirSync(join(skill, "scripts"), { recursive: true })
  const home = join(root, "home")
  mkdirSync(home)
  const drivers = new Map<string, Driver>()
  // 명령이 부른 korean-check 검사기 경로
  const checkers: string[] = []
  const write = (body: string, name = "deck.html") => {
    const path = join(root, name)
    writeFileSync(path, body)
    return path
  }
  // 실행 파일 자리를 만들고 응답을 정한다. 명령은 실행 권한이 있는 파일만 드라이버로 고른다
  const driver = (respond: Driver, relative = "skills/browser/browser-driver/browser_driver.ts") => {
    const path = join(root, relative)
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, "#!/usr/bin/env node\n")
    chmodSync(path, 0o755)
    drivers.set(path, respond)
    return path
  }
  const spawn = (command: string, args: string[], opts?: { env?: NodeJS.ProcessEnv }): Spawned => {
    if (command === process.execPath && args[0]?.endsWith("korean-style-check.ts")) {
      checkers.push(args[0])
      return styleRun(args.slice(1), opts?.env)
    }
    const respond = drivers.get(command)
    if (!respond) throw new Error(`테스트가 정하지 않은 실행: ${command} ${args.join(" ")}`)
    return respond(args)
  }
  const run = (args: string[], env: Record<string, string | undefined> = {}) => {
    const merged: Record<string, string | undefined> = { ...process.env, HOME: home, KOREAN_CHECK_DIR: KOREAN_CHECK, ...env }
    for (const key of Object.keys(merged)) if (merged[key] === undefined) delete merged[key]
    const out = { 1: "", 2: "" }
    const previous = useIo({ write: (fd, text) => void (out[fd] += text), spawnSync: spawn as never })
    try {
      const code = main(args, { skill, env: merged as NodeJS.ProcessEnv })
      return { code, stdout: out[1], stderr: out[2] }
    } finally {
      useIo(previous)
    }
  }
  return { root, write, driver, run, checkers }
}

const bad = (...lines: string[]) => `\n${lines.map((line) => `✗ ${line}\n`).join("")}`

describe("구조 검사", () => {
  test("정상 덱은 통과", () => {
    const s = setup()
    const done = s.run([s.write(DECK)])
    assert.deepEqual([done.code, done.stdout, done.stderr], [0, "· 장 2개\n통과\n", ""])
  })

  test("공통 틀은 통과", () => {
    const s = setup()
    const done = s.run([s.write(readFileSync(join(SKILL, "assets", "deck-template.html"), "utf8"))])
    assert.deepEqual([done.code, done.stdout], [0, "· 장 8개\n통과\n"])
  })

  test("속성 순서가 달라도 장을 센다", () => {
    const s = setup()
    const reordered = DECK.replace('<section class="slide active" data-title="제목 1">', '<section data-title="제목 1" id="a" class="slide active">')
    assert.equal(s.run([s.write(reordered)]).code, 0)
  })

  test("장 주석 개수가 다르다", () => {
    const s = setup()
    const done = s.run([s.write(DECK.replace("<!-- 02 -->\n", ""))])
    assert.deepEqual([done.code, done.stdout], [1, `· 장 2개\n${bad("장 주석 1개와 section 2개가 다르다")}`])
  })

  test("장 주석 번호가 어긋난다", () => {
    const s = setup()
    const done = s.run([s.write(DECK.replace("<!-- 02 -->", "<!-- 03 -->"))])
    assert.deepEqual([done.code, done.stdout], [1, `· 장 2개\n${bad("장 주석 번호가 어긋난다: 2번째가 <!-- 03 -->")}`])
  })

  test("active 장이 둘이거나 없다", () => {
    const s = setup()
    assert.equal(s.run([s.write(DECK.replace('class="slide" data-title="제목 2"', 'class="slide active" data-title="제목 2"'))]).stdout, `· 장 2개\n${bad("active 장이 2개다. 정확히 1개여야 한다")}`)
    assert.equal(s.run([s.write(DECK.replace("slide active", "slide"))]).stdout, `· 장 2개\n${bad("active 장이 0개다. 정확히 1개여야 한다")}`)
  })

  test("data-title 이 없거나 비었다", () => {
    const s = setup()
    const missing = s.run([s.write(DECK.replace(' data-title="제목 2"', ""))])
    assert.equal(missing.stdout, `· 장 1개\n${bad("data-title 이 없는 장이 1개다", "장 주석 2개와 section 1개가 다르다", "노트가 2개, 장이 1개다. 장마다 노트가 있어야 한다")}`)
    const empty = s.run([s.write(DECK.replace('data-title="제목 2"', 'data-title=""'))])
    assert.equal(empty.stdout, `· 장 2개\n${bad("data-title 이 빈 장: [2]")}`)
  })

  test("노트가 모자란다", () => {
    const s = setup()
    const done = s.run([s.write(DECK.replace('<template class="note">노트 2</template>\n', ""))])
    assert.equal(done.stdout, `· 장 2개\n${bad("노트가 1개, 장이 2개다. 장마다 노트가 있어야 한다")}`)
  })

  test("옛 내용의 글자는 Python repr 로 낸다(출력할 수 없는 글자는 이스케이프)", () => {
    const s = setup()
    const done = s.run([s.write(DECK.replace('<div id="pageno"></div>', '<div id="pageno">a\u00a0b\u200bc\'d</div>'))])
    assert.equal(done.stdout, `· 장 2개\n${bad('쪽 표시(pageno) 에 옛 내용이 박혀 있다: "a\\xa0b\\u200bc\'d"')}`)
  })

  test("BOM 뒤의 첫 줄 주석은 줄 머리가 아니라 세지 않는다", () => {
    const s = setup()
    const done = s.run([s.write(`\ufeff<!-- 03 -->\n${DECK}`)])
    assert.deepEqual([done.code, done.stdout], [0, "· 장 2개\n통과\n"])
  })

  test("옛 하드코딩 값이 남았다", () => {
    const s = setup()
    const done = s.run([s.write(DECK.replace('<div id="pageno"></div>', '<div id="pageno">3 / 8</div>').replace('<div id="sv-body"></div>', '<div id="sv-body"><p>옛</p></div>'))])
    assert.equal(done.stdout, `· 장 2개\n${bad("쪽 표시(pageno) 에 옛 내용이 박혀 있다: '3 / 8'", "스크립트 패널(sv-body) 에 옛 내용이 박혀 있다: '<p>옛'")}`)
  })

  test("script 블록은 하나여야 하고 문법이 맞아야 한다", () => {
    const s = setup()
    assert.equal(s.run([s.write(DECK.replace("</body>", "<script>var b = 2;</script></body>"))]).stdout, `· 장 2개\n${bad("<script> 블록이 2개다. 1개여야 한다")}`)
    assert.equal(s.run([s.write(DECK.replace("<script>var a = 1;</script>", ""))]).stdout, `· 장 2개\n${bad("<script> 블록이 0개다. 1개여야 한다")}`)
    const syntax = s.run([s.write(DECK.replace("var a = 1;", "var = ;"))])
    assert.equal(syntax.code, 1)
    assert.match(syntax.stdout, /^· 장 2개\n\n✗ JS 문법 오류: .*\.js:1\n$/)
  })

  test("브라우저가 읽지 못하는 최상위 return, await, import 는 문법 오류다", () => {
    const s = setup()
    for (const code of ["if (!window.x) return;", "await 1;", 'import a from "data:text/javascript,";']) {
      const done = s.run([s.write(DECK.replace("var a = 1;", `var a = 1;\n${code}`))])
      assert.deepEqual([done.code, done.stdout], [1, `· 장 2개\n${bad("JS 문법 오류: deck.js:2")}`], code)
    }
  })

  test("닫히지 않은 section 과 template 은 뒤의 장을 삼키므로 여는 줄을 알린다", () => {
    const s = setup()
    const section = s.run([s.write(DECK.replace("<h1>안녕 1</h1></section>", "<h1>안녕 1</h1>"))])
    assert.deepEqual([section.code, section.stdout], [1, `· 장 2개\n${bad("6줄: <section> 가 닫히지 않았다")}`])
    const template = s.run([s.write(DECK.replace("노트 1</template>", "노트 1"))])
    assert.deepEqual([template.code, template.stdout], [1, `· 장 2개\n${bad("7줄: <template> 가 닫히지 않았다")}`])
    const inside = s.run([s.write(DECK.replace("<h1>안녕 2</h1></section>", "<h1>안녕 2</h1>").replace("노트 2</template>", "노트 2</section>"))])
    assert.deepEqual([inside.code, inside.stdout], [1, `· 장 2개\n${bad("10줄: <template> 가 닫히지 않고 </section> 를 만났다")}`])
    const stray = s.run([s.write(DECK.replace("노트 2</template>", "노트 2</template></section>"))])
    assert.deepEqual([stray.code, stray.stdout], [1, `· 장 2개\n${bad("10줄: 여는 태그 없이 </section> 가 나온다")}`])
  })

  test("다른 요소의 속성 값, 글로 읽는 요소, 주석 안의 글자는 태그로 세지 않는다", () => {
    const s = setup()
    for (const markup of [
      '<div title="<section>">x</div>',
      '<p title="</section> 를 닫는다">x</p>',
      "<p title='<template>'>x</p>",
      "<p title=it's>x</p><p title=it's>y</p>",
      "<title><section> 태그 소개</title>",
      "<textarea><section></textarea>",
      "<xmp></section></xmp>",
      '<iframe srcdoc="<section>a"></iframe>',
      "<!-- <section> --!>",
      "<!--><p>x</p>",
      "<svg><title/><path d='M0 0'/></svg>",
      "<svg><text><![CDATA[<section>]]></text></svg>",
      '<iframe src="data:,"/></iframe>',
    ]) {
      const done = s.run([s.write(DECK.replace("<h1>안녕 1</h1>", `${markup}<h1>안녕 1</h1>`))])
      assert.deepEqual([done.code, done.stdout], [0, "· 장 2개\n통과\n"], markup)
      // 그 뒤에 빠진 끝 태그는 계속 잡는다
      const broken = s.run([s.write(DECK.replace("<h1>안녕 1</h1></section>", `${markup}<h1>안녕 1</h1>`))])
      assert.equal(broken.stdout, `· 장 2개\n${bad("6줄: <section> 가 닫히지 않았다")}`, markup)
    }
  })

  test("SVG 밖에서 자체 닫힘으로 쓴 iframe, title, textarea 는 뒤의 장을 삼키므로 알린다", () => {
    const s = setup()
    for (const [markup, tag] of [
      ['<iframe src="data:,"/>', "iframe"],
      ["<title/>", "title"],
      ["<svg><title/></svg><textarea/>", "textarea"],
    ]) {
      const done = s.run([s.write(DECK.replace("<h1>안녕 1</h1>", `${markup}<h1>안녕 1</h1>`))])
      assert.deepEqual([done.code, done.stdout], [1, `· 장 2개\n${bad(`6줄: <${tag}/> 는 닫힌 태그가 아니다. </${tag}> 로 닫는다`)}`], markup)
    }
  })

  test("자체 닫힘은 태그 이름의 대소문자를 가리지 않고, 바로 뒤에서 같은 이름으로 닫았거나 SVG 안일 때만 삼키지 않는다", () => {
    const s = setup()
    const checked = (markup: string) => {
      const done = s.run([s.write(DECK.replace("<h1>안녕 1</h1>", `${markup}<h1>안녕 1</h1>`))])
      return [done.code, done.stdout]
    }
    for (const [markup, tag] of [
      ["<script/>", "script"],
      ["<TITLE/>", "title"],
      ["<SCRIPT />", "script"],
      // 끝 태그 이름 뒤에는 공백, / 나 > 가 와야 한다
      ["<title/></titlex>", "title"],
      ["<title/></title-x>", "title"],
      ["<title/></textarea>", "title"],
      // 다른 태그를 지난 뒤의 끝 태그는 바로 닫은 것이 아니다
      ["<title/><b></b></title>", "title"],
    ]) {
      assert.deepEqual(checked(markup), [1, `· 장 2개\n${bad(`6줄: <${tag}/> 는 닫힌 태그가 아니다. </${tag}> 로 닫는다`)}`], markup)
    }
    for (const markup of ["<title/></TITLE>", "<TITLE/>글</title>", "<Title/></tItLe >", "<title/></title/>", "<textarea/></TextArea\n>", "<SVG><TITLE/></SVG>"]) {
      assert.deepEqual(checked(markup), [0, "· 장 2개\n통과\n"], markup)
    }
  })

  test("주석, script, style, 속성 값 안의 태그와 장 안의 section 은 짝을 흐트러뜨리지 않는다", () => {
    const s = setup()
    const body = DECK.replace("body{color:#000}", 'body{content:"<section>"}')
      .replace("var a = 1;", 'var a = "<template>";')
      .replace("<h1>안녕 1</h1>", '<!-- </section> --><section title="a > </section>"><h1>안녕 1</h1></section>')
    const done = s.run([s.write(body)])
    assert.deepEqual([done.code, done.stdout], [0, "· 장 2개\n통과\n"])
  })
})

describe("금지어", () => {
  test("문서의 자동 검사 표와 덱 고유 금지어 목록이 일치한다", () => {
    const rules = readFileSync(join(SKILL, "references", "slide-rules.md"), "utf8")
    const section = rules.split(/^### 자동 검사\r?$/m)[1]?.split(/^#{1,3} /m)[0]
    assert.ok(section, "자동 검사 절이 있어야 한다")
    const terms = [...section.matchAll(/^\| ([^|]+) \|/gm)].flatMap((row) => [...row[1].matchAll(/`([^`]+)`/g)].map((term) => term[1]))
    assert.deepEqual(new Set(terms), new Set(DECK_BANNED))
  })

  test("전역 금지어는 korean-check 의 표에서 읽고, 편집 훅이 못 보는 덱이라 권장 표현도 함께 낸다", () => {
    const s = setup()
    const done = s.run([s.write(DECK.replace("안녕 1", "시험 결과"))])
    assert.deepEqual([done.code, done.stdout], [1, `· 장 2개\n${bad("금지어: 시험 (권장: 테스트)")}`])
  })

  test("덱 고유 금지어", () => {
    const s = setup()
    const done = s.run([s.write(DECK.replace("안녕 2", "결과를 굳혔다 정직하게"))])
    assert.equal(done.stdout, `· 장 2개\n${bad("금지어: 굳혔다", "금지어: 정직하게")}`)
  })

  test("지도와 축을 문맥에 맞게 쓰면 통과한다", () => {
    const s = setup()
    const done = s.run([s.write(DECK.replace("안녕 2", "지도에서 가로축을 읽는다"))])
    assert.deepEqual([done.code, done.stdout], [0, "· 장 2개\n통과\n"])
  })

  test("style 과 script 안의 낱말, 같은 낱말의 되풀이는 한 번만 센다", () => {
    const s = setup()
    const done = s.run([s.write(DECK.replace("body{color:#000}", 'body{content:"시험"}').replace("var a = 1;", "var 시험 = 1;").replace("안녕 1", "시험 시험").replace("안녕 2", "시험"))])
    assert.equal(done.stdout, `· 장 2개\n${bad("금지어: 시험 (권장: 테스트)")}`)
  })

  test("korean-check 가 없으면 건너뛰었다고 알리고 덱 고유 금지어는 본다", () => {
    const s = setup()
    const missing = join(s.root, "no-korean-check")
    const done = s.run([s.write(DECK.replace("안녕 1", "시험 굳혔다"))], { KOREAN_CHECK_DIR: missing })
    assert.equal(done.stdout, `· 장 2개\n· ${missing} 가 없어 전역 금지어를 못 봤다\n${bad("금지어: 굳혔다")}`)
  })

  test("옆 폴더의 korean-check 를 먼저 찾는다", () => {
    const s = setup()
    const sibling = join(s.root, "skills", "korean-check")
    mkdirSync(join(sibling, "references"), { recursive: true })
    copyFileSync(join(KOREAN_CHECK, "references", "korean-style.md"), join(sibling, "references", "korean-style.md"))
    cpSync(join(KOREAN_CHECK, "scripts"), join(sibling, "scripts"), { recursive: true, filter: (src) => !src.includes("__pycache__") })
    const env = { KOREAN_CHECK_DIR: undefined }
    const done = s.run([s.write(DECK.replace("안녕 1", "시험 결과"))], env)
    assert.equal(done.stdout, `· 장 2개\n${bad("금지어: 시험 (권장: 테스트)")}`)
    assert.deepEqual(s.checkers, [join(sibling, "scripts", "korean-style-check.ts")])
  })
})

describe("--browser", () => {
  // 인자를 기록하고 open 은 탭 이름을, js 는 넘침 문자열을 낸다
  const respond =
    (log: string[], opts: { open?: number; js?: string; jsCode?: number; openErr?: string } = {}): Driver =>
    (argv) => {
      log.push(argv.slice(0, 2).join(" "))
      if (argv[0] === "open") return opts.open ? { status: opts.open, stdout: "", stderr: opts.openErr ?? "" } : { status: 0, stdout: "warming\ntab-1\n", stderr: "" }
      if (argv[0] === "js") return opts.jsCode ? { status: opts.jsCode, stdout: "", stderr: "boom" } : { status: 0, stdout: `${opts.js ?? ""}\n`, stderr: "" }
      return { status: 0, stdout: "", stderr: "" }
    }

  function withDriver(s: ReturnType<typeof setup>, opts?: Parameters<typeof respond>[1]) {
    const log: string[] = []
    s.driver(respond(log, opts))
    return () => [...log]
  }

  test("넘침이 없으면 통과하고 탭을 닫는다", () => {
    const s = setup()
    const calls = withDriver(s)
    const done = s.run([s.write(DECK), "--browser"])
    assert.deepEqual([done.code, done.stdout], [0, "· 장 2개\n· 세로 넘침 없음\n통과\n"])
    assert.deepEqual(calls(), ["open file://" + join(s.root, "deck.html"), "js tab-1", "close tab-1"])
  })

  test("실행 가능한 플러그인 래퍼를 스킬 안의 드라이버보다 먼저 쓴다", () => {
    const s = setup()
    const calls = withDriver(s)
    const wrapper = s.driver(() => ({ status: 1, stdout: "", stderr: "플러그인 래퍼" }), "bin/browser-driver")
    const deck = s.write(DECK)
    assert.match(s.run([deck, "--browser"]).stdout, /탭을 열지 못했다 플러그인 래퍼/)
    assert.deepEqual(calls(), [])
    chmodSync(wrapper, 0o644)
    assert.equal(s.run([deck, "--browser"]).code, 0)
    assert.deepEqual(calls(), ["open file://" + deck, "js tab-1", "close tab-1"])
  })

  test("넘친 장을 알린다", () => {
    const s = setup()
    const calls = withDriver(s, { js: "2 제목 2 +40px" })
    const done = s.run(["--browser", s.write(DECK)])
    assert.deepEqual([done.code, done.stdout], [1, `· 장 2개\n${bad("세로 넘침: 2 제목 2 +40px")}`])
    assert.equal(calls().at(-1), "close tab-1")
  })

  test("탭을 열지 못하거나 측정이 실패하면 위반이다", () => {
    const s = setup()
    withDriver(s, { open: 1, openErr: "연결 안 됨" })
    assert.equal(s.run([s.write(DECK), "--browser"]).stdout, `· 장 2개\n${bad("브라우저 검사: 탭을 열지 못했다 연결 안 됨")}`)
    const calls = withDriver(s, { jsCode: 3 })
    const measured = s.run([s.write(DECK), "--browser"])
    assert.equal(measured.stdout, `· 장 2개\n${bad("브라우저 검사: 측정에 실패했다 boom")}`)
    assert.equal(calls().at(-1), "close tab-1")
  })

  test("연 화면에 장이 없으면 넘침 없음이 아니라 위반이다", () => {
    const s = setup()
    // 파일을 찾지 못한 오류 화면. 측정 스크립트를 장이 없는 문서에서 돌린다
    s.driver((argv) => {
      if (argv[0] === "open") return { status: 0, stdout: "tab-1\n", stderr: "" }
      if (argv[0] === "js") return { status: 0, stdout: `${runInNewContext(argv[2], { document: { querySelectorAll: () => [] } })}\n`, stderr: "" }
      return { status: 0, stdout: "", stderr: "" }
    })
    const done = s.run([s.write(DECK), "--browser"])
    assert.deepEqual([done.code, done.stdout], [1, `· 장 2개\n${bad("브라우저 검사: 연 화면에 장이 없다. 덱이 열리지 않았다")}`])
  })

  test("이름에 #, ? 나 % 가 든 덱도 그 파일의 주소로 연다", () => {
    const s = setup()
    const calls = withDriver(s)
    const deck = s.write(DECK, "20260831_홍길동_C# 100%?.html")
    assert.equal(s.run([deck, "--browser"]).code, 0)
    const url = calls()[0].slice("open ".length)
    assert.equal(fileURLToPath(url), deck)
  })

  test("드라이버가 없으면 건너뛰고 통과한다", () => {
    const s = setup()
    const done = s.run([s.write(DECK), "--browser"])
    assert.deepEqual([done.code, done.stdout], [0, "· 장 2개\n· browser-driver 가 없어 넘침을 못 봤다\n통과\n"])
  })

  test("--browser 가 없으면 드라이버를 부르지 않는다", () => {
    const s = setup()
    const calls = withDriver(s)
    assert.equal(s.run([s.write(DECK)]).code, 0)
    assert.deepEqual(calls(), [])
  })
})

describe("인자", () => {
  test("덱 경로가 없으면 사용법과 2", () => {
    const s = setup()
    for (const args of [[], ["--browser"]]) {
      const done = s.run(args)
      assert.deepEqual([done.code, done.stdout, done.stderr], [2, "", `사용법: ${SCRIPTS[0]} <deck.html> [--browser]\n`])
    }
  })

  test("파일이 없으면 2", () => {
    const s = setup()
    const done = s.run(["없는.html"])
    assert.deepEqual([done.code, done.stdout, done.stderr], [2, "", "파일이 없다: 없는.html\n"])
  })

  test("덱을 둘 이상 주면 하나만 보고 통과시키지 않고 사용법과 2", () => {
    const s = setup()
    const done = s.run([s.write(DECK), s.write("<section>", "broken.html")])
    assert.deepEqual([done.code, done.stdout, done.stderr], [2, "", `사용법: ${SCRIPTS[0]} <deck.html> [--browser]\n`])
  })

  test("UTF-8 이 아닌 덱은 위반(1)이 아니라 실행 실패(2)다", () => {
    const s = setup()
    const path = s.write("")
    writeFileSync(path, Buffer.from([0xb0, 0xa1]))
    const done = s.run([path])
    assert.equal(done.code, 2)
    assert.equal(done.stdout, "")
    assert.match(done.stderr, /^파일을 읽지 못했다: .*deck\.html/)
  })

  test("모르는 옵션이면 무엇을 모르는지 알리고 2", () => {
    const s = setup()
    const deck = s.write(DECK)
    for (const args of [[deck, "--browsr"], ["--browsr", deck], ["--browsr"], [deck, "--browser", "--browsr"]]) {
      const done = s.run(args)
      assert.deepEqual([done.code, done.stdout, done.stderr], [2, "", `모르는 옵션: --browsr\n사용법: ${SCRIPTS[0]} <deck.html> [--browser]\n`])
    }
    assert.match(s.run([deck, "--browser=1", "-b"]).stderr, /^모르는 옵션: --browser=1 -b\n/)
  })
})
