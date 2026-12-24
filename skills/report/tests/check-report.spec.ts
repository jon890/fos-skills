// report 의 check-report 명령 경계 테스트. HTML 파일을 임시 폴더에 쓰고 stdout 줄, stderr, 종료 코드를 본다.
// 옛 Python html.parser 와 같은 태그 짝, 줄 번호, 문자 참조 처리를 사례로 고정한다.
// 프로세스를 띄우지 않는다. main 을 직접 부르고 io.ts 의 useIo 로 출력과 자식 실행을 바꿔 끼운다.
// --korean 이 부르는 korean-check 의 check.ts 는 그 폴더의 inproc 실행기로 같은 프로세스에서 부른다.

import assert from "node:assert/strict"
import { cpSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { describe, test } from "node:test"
import { pathToFileURL } from "node:url"
import { runInProcess } from "../../../export-only-skills/korean-check/tests/inproc.ts"
import { tempDir } from "../../../modules/testkit/temp.ts"
import { extractText, main, TEMPLATE_SAMPLES } from "../scripts/check-report.ts"
import { useIo } from "../../../modules/kit/io.ts"

// ── 명령 경계: 구현을 바꿀 때 이 묶음만 고친다 ──
const SKILL = join(import.meta.dirname, "..")
const SCRIPT_NAME = "check-report.ts"
// 명령이 읽는 환경 변수. 부를 때마다 이 값만 바꾸고 끝나면 되돌린다(HOME 은 os.homedir 가 읽는다)
const ENV_KEYS = ["HOME", "KOREAN_CHECK"]
const FONT_CSS = "https://example.com/fonts.css"
// ──

type Command = { main: (argv: string[]) => number; useIo: typeof useIo }
type Spawned = { status: number | null; stdout: string; stderr: string }

// 명령이 띄우는 자식(node <korean-check 의 check.ts>)을 같은 프로세스에서 부른다
function spawn(command: string, args: string[], opts?: { env?: NodeJS.ProcessEnv }): Spawned {
  const done = runInProcess([command, ...args], { env: opts?.env ?? process.env })
  return { status: done.code, stdout: done.stdout, stderr: done.stderr }
}

// check-report 의 main 을 부른다. env 의 ENV_KEYS 값만 부르는 동안 process.env 에 두고, 없는 열쇠는 지운다
function runReport(args: string[], env: NodeJS.ProcessEnv = {}, command: Command = { main, useIo }) {
  const out = { 1: "", 2: "" }
  const saved = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]))
  for (const key of ENV_KEYS) {
    if (env[key] === undefined) delete process.env[key]
    else process.env[key] = env[key]
  }
  const previous = command.useIo({ write: (fd, text) => void (out[fd] += text), spawnSync: spawn as never })
  try {
    return { code: command.main(args), stdout: out[1], stderr: out[2] }
  } finally {
    command.useIo(previous)
    for (const key of ENV_KEYS) {
      if (saved[key] === undefined) delete process.env[key]
      else process.env[key] = saved[key]
    }
  }
}

const OK_BODY = `<!DOCTYPE html>
<html lang="ko"><head><meta charset="utf-8"><title>t</title>
<style>body{color:#000}.x{background:url(data:image/png;base64,AAAA)}</style></head>
<body>
<nav><a href="#concl">결론</a></nav>
<section id="concl"><p>본문이다 <a class="ref" href="#src-A1">[A1]</a>.</p>
<p>밖의 글은 <a href="https://example.com/doc">여기</a> 에 있다.</p>
<img src="data:image/png;base64,AAAA" alt="">
</section>
<table><tbody><tr id="src-A1"><td>A1</td><td><a href="https://example.com">문서</a></td></tr></tbody></table>
</body></html>
`

function setup(t: { after(fn: () => void): void }) {
  const dir = tempDir("check-report-", t)
  const home = join(dir, "home")
  const overlay = join(home, ".claude", "overlays", "report.md")
  const write = (body: string, name = "sample-report.html") => {
    const path = join(dir, name)
    writeFileSync(path, body)
    return path
  }
  const run = (...args: string[]) => runReport(args, { HOME: home, KOREAN_CHECK: process.env.KOREAN_CHECK })
  const writeOverlay = (body: string) => {
    mkdirSync(join(home, ".claude", "overlays"), { recursive: true })
    writeFileSync(overlay, body)
  }
  return { dir, overlay, writeOverlay, write, run }
}

describe("개인 오버레이의 외부 스타일시트", () => {
  const stylesheet = `<link rel="stylesheet" href="${FONT_CSS}">`
  const overlayLine = `- external-stylesheet: ${FONT_CSS}\n`

  test("개인 오버레이에 적은 글꼴 CSS 주소는 통과한다", (t) => {
    const s = setup(t)
    s.writeOverlay(`# 보고서 설정\n\n${overlayLine}`)
    const done = s.run(s.write(OK_BODY.replace("</head>", `${stylesheet}</head>`)))
    assert.equal(done.code, 0, done.stdout + done.stderr)
    assert.equal(done.stderr, "")
  })

  test("같은 주소에 쿼리를 붙이면 목록에 없는 주소로 판정한다", (t) => {
    const s = setup(t)
    s.writeOverlay(overlayLine)
    const other = stylesheet.replace(FONT_CSS, `${FONT_CSS}?v=2`)
    const done = s.run(s.write(OK_BODY.replace("</head>", `${other}</head>`)))
    assert.equal(done.code, 1)
    assert.match(done.stdout, /: external: .*fonts\.css\?v=2/)
  })

  test("목록의 주소라도 HTML 스타일시트 링크 밖에서 쓰면 위반이다", (t) => {
    const s = setup(t)
    s.writeOverlay(overlayLine)
    const done = s.run(
      s.write(
        OK_BODY.replace(
          "</head>",
          `
      <script src="${FONT_CSS}"></script>
      <style>@import "${FONT_CSS}";</style>
      <link rel="preload" as="style" href="${FONT_CSS}">
      <link rel="preload" rel="stylesheet" href="${FONT_CSS}">
      <link rel="stylesheet" href="https://example.com/other.css" href="${FONT_CSS}">
    </head>`,
        ),
      ),
    )
    assert.equal(done.code, 1)
    assert.match(done.stdout, /위반 5건/)
  })

  test("개인 오버레이가 없으면 외부 스타일시트는 위반이고 경고는 없다", (t) => {
    const s = setup(t)
    const done = s.run(s.write(OK_BODY.replace("</head>", `${stylesheet}</head>`)))
    assert.equal(done.code, 1)
    assert.match(done.stdout, /: external: /)
    assert.equal(done.stderr, "")
  })

  test("개인 오버레이를 읽지 못하면 외부 스타일시트를 막고 한 줄로 알린다", (t) => {
    const s = setup(t)
    mkdirSync(s.overlay, { recursive: true })
    const done = s.run(s.write(OK_BODY.replace("</head>", `${stylesheet}</head>`)))
    assert.equal(done.code, 1)
    assert.match(done.stdout, /: external: /)
    assert.match(done.stderr, /^[^\n]*개인 오버레이를 읽지 못했다[^\n]*\n$/)
    assert.ok(done.stderr.includes(s.overlay))
  })
})

describe("검사", () => {
  test("정상 보고서는 통과", (t) => {
    const s = setup(t)
    const path = s.write(OK_BODY)
    const done = s.run(path)
    assert.deepEqual([done.code, done.stdout, done.stderr], [0, `통과: ${path}\n`, ""])
  })

  const external: [string, string][] = [
    ["밖의 script", OK_BODY.replace("</head>", '<script src="https://cdn.example.com/a.js"></script></head>')],
    ["상대 경로 스타일시트", OK_BODY.replace("</head>", '<link rel="stylesheet" href="x.css"></head>')],
    ["상대 경로 이미지", OK_BODY.replace('src="data:image/png;base64,AAAA"', 'src="a.png"')],
    ["CSS url", OK_BODY.replace("body{color:#000}", "body{background:url(https://x.example/bg.png)}")],
    ["CSS import", OK_BODY.replace("<style>", "<style>@import 'https://fonts.example/f.css';")],
    ["공백 없는 CSS import", OK_BODY.replace("<style>", '<style>@import"https://fonts.example/f.css";')],
    ["style 속성의 url", OK_BODY.replace("<section ", '<section style="background:url(bg.png)" ')],
    ["svg use", OK_BODY.replace("</section>", '<svg><use href="icons.svg#a"/></svg></section>')],
    ["meta refresh", OK_BODY.replace("<title>", '<meta http-equiv="refresh" content="0; url=https://x.example"><title>')],
    ["body background", OK_BODY.replace("<body>", '<body background="https://x.example/a.png">')],
    ["srcset", OK_BODY.replace("</section>", '<img srcset="data:image/png;base64,AA 1x, b.png 2x" alt=""></section>')],
    ["input image", OK_BODY.replace("</section>", "<input type=IMAGE src=x.png></section>")],
    ["object data", OK_BODY.replace("</section>", '<object data="x.swf"></object></section>')],
    ["대문자 태그와 따옴표 없는 속성", OK_BODY.replace("</section>", '<IMG SRC=x.png ALT=""></section>')],
  ]
  for (const [name, body] of external) {
    test(`밖의 자원: ${name}`, (t) => {
      const s = setup(t)
      const done = s.run(s.write(body))
      assert.equal(done.code, 1, done.stdout)
      assert.match(done.stdout, /: external: /)
    })
  }

  test("내부 svg use, CSS 주석 안의 url 은 통과", (t) => {
    const s = setup(t)
    assert.equal(s.run(s.write(OK_BODY.replace("</section>", '<svg><defs><g id="dot"></g></defs><use href="#dot"/></svg></section>'))).code, 0)
    assert.equal(s.run(s.write(OK_BODY.replace("body{color:#000}", "/* url(https://x.example/a.png) */body{color:#000}"))).code, 0)
  })

  test("흐름도의 인라인 SVG 와 아래 설명을 허용한다", (t) => {
    const s = setup(t)
    const body = OK_BODY.replace(
      "</section>",
      `
      <figure class="diagram">
        <svg><defs><marker id="arrow"><path d="M0 0"/></marker></defs>
          <path d="M0 0" marker-end="url(#arrow)"/><text>요청</text>
        </svg>
        <figcaption><strong>서비스</strong>가 요청을 처리한다.</figcaption>
      </figure></section>`,
    )
    const done = s.run(s.write(body))
    assert.equal(done.code, 0, done.stdout)
  })

  test("흐름도 아래 설명이 없거나 비어 있으면 실패한다", (t) => {
    const s = setup(t)
    for (const contents of [
      "<svg></svg>",
      "<svg></svg><figcaption>&nbsp;</figcaption>",
      "<figcaption>위에 있는 설명</figcaption><svg></svg>",
      '<pre><code class="language-mermaid">flowchart LR</code></pre>',
    ]) {
      const done = s.run(s.write(OK_BODY.replace("</section>", `<figure class="diagram">${contents}</figure></section>`)))
      assert.equal(done.code, 1, done.stdout)
      assert.match(done.stdout, /: diagram: /)
    }
  })

  test("흐름도의 SVG 속성이 외부 파일을 가리키면 실패한다", (t) => {
    const s = setup(t)
    const done = s.run(
      s.write(
        OK_BODY.replace(
          "</section>",
          `
      <figure class="diagram"><svg><path marker-end="url(arrows.svg#end)"/></svg>
        <figcaption>요청을 보내는 흐름이다.</figcaption></figure></section>`,
        ),
      ),
    )
    assert.equal(done.code, 1, done.stdout)
    assert.match(done.stdout, /: external: .*arrows\.svg#end/)
  })

  test("위반 줄은 줄 번호 순이고 끝 줄에 건수를 낸다", (t) => {
    const s = setup(t)
    const body = OK_BODY.replace("</head>", '<script src="https://cdn.example.com/a.js"></script></head>').replace('href="#src-A1"', 'href="#src-B9"').replace("<nav>", '<nav id="concl">')
    const path = s.write(body)
    const done = s.run(path)
    assert.equal(done.code, 1)
    assert.equal(
      done.stdout,
      [
        `${path}:3: external: <script src> 가 밖의 자원을 불러온다: https://cdn.example.com/a.js`,
        `${path}:6: id: id "concl" 가 5줄에도 있다`,
        `${path}:6: ref: #src-B9 를 가리키지만 그 id 가 없다`,
        `${path}:10: source: 출처 src-A1 를 가리키는 본문 링크가 없다`,
        "위반 4건",
        "",
      ].join("\n"),
    )
  })

  test("빈 파일은 tag 위반", (t) => {
    const s = setup(t)
    const path = s.write("")
    const done = s.run(path)
    assert.deepEqual([done.code, done.stdout], [1, `${path}:1: tag: <html> 요소가 없다. 틀을 복사해 채운 보고서가 아니다\n위반 1건\n`])
  })

  test("태그 짝: 닫히지 않음, 엇갈림, 여는 태그 없음", (t) => {
    const s = setup(t)
    const unclosed = s.run(s.write(OK_BODY.replace("</section>", "<div></section>")))
    assert.match(unclosed.stdout, /^.*:9: tag: <div> 가 닫히지 않고 <\/section> 를 만났다$/m)
    const crossed = s.run(s.write(OK_BODY.replace("<p>본문", "<div><span>x</div></span><p>본문")))
    assert.match(crossed.stdout, /: tag: <span> 가 닫히지 않고 <\/div> 를 만났다/)
    assert.match(crossed.stdout, /: tag: 여는 태그 없이 <\/span> 가 나온다/)
    const stray = s.run(s.write(OK_BODY.replace("<nav>", "</p><nav>")))
    assert.match(stray.stdout, /:5: tag: 여는 태그 없이 <\/p> 가 나온다/)
  })

  test("속성의 따옴표나 > 가 빠지면 본문이 사라져도 태그 짝이 맞으므로 따로 알린다", (t) => {
    const s = setup(t)
    for (const [markup, message] of [
      ['<p class="a>사라지는 글</p>\n<p class="b">남는 글</p>', '<p> 의 속성에서 따옴표나 > 가 빠졌다: b"'],
      ['<p class=box">글</p>', '<p> 의 속성에서 따옴표나 > 가 빠졌다: box"'],
      ["<p <br>글</p>", "<p> 의 속성에서 따옴표나 > 가 빠졌다: <br"],
    ]) {
      const path = s.write(OK_BODY.replace("<nav>", `${markup}<nav>`))
      const done = s.run(path)
      assert.deepEqual([done.code, done.stdout], [1, `${path}:5: tag: ${message}\n위반 1건\n`])
    }
  })

  test("따옴표로 감싼 값 안의 다른 따옴표와 꺾쇠는 허용한다", (t) => {
    const s = setup(t)
    const body = OK_BODY.replace("<nav>", `<nav title="it's <b>" data-x='say "hi" > there'>`)
    assert.equal(s.run(s.write(body)).code, 0)
  })

  test("닫히지 않은 주석이 다음 주석까지 삼키면 여는 줄을 알린다", (t) => {
    const s = setup(t)
    const path = s.write(OK_BODY.replace("<nav>", "<!-- 요약 --\n<section><p>사라지는 결론</p></section>\n<!-- 목차 -->\n<nav>"))
    const done = s.run(path)
    assert.deepEqual([done.code, done.stdout], [1, `${path}:5: tag: 주석이 --> 로 닫히지 않고 다음 주석까지 이어진다\n위반 1건\n`])
  })

  test("끝에 닫히지 않은 태그는 여는 줄을 알린다", (t) => {
    const s = setup(t)
    const path = s.write(OK_BODY.replace("<body>", "<body>\n<main>"))
    assert.match(s.run(path).stdout, new RegExp(`${path}:5: tag: <main> 가 닫히지 않고 </body> 를 만났다`))
  })

  test("대소문자를 섞은 태그, 따옴표 없는 속성, 홑따옴표, 자체 닫힘은 같게 읽는다", (t) => {
    const s = setup(t)
    const body = OK_BODY.replace('<nav><a href="#concl">', "<NAV><A HREF=#concl>").replace("</nav>", "</Nav><br/><div/><input disabled><hr>").replace('<section id="concl">', "<section id='concl'>")
    const done = s.run(s.write(body))
    assert.equal(done.code, 0, done.stdout)
  })

  test("따옴표 없는 속성 값의 끝은 HTML 공백이라 NBSP 는 값에 남는다", (t) => {
    const s = setup(t)
    const done = s.run(s.write("<html><body><p id=x\u00a0>target</p><a href=#x>link</a></body></html>"))
    assert.equal(done.code, 1)
    assert.match(done.stdout, /: ref: #x 를 가리키지만 그 id 가 없다/)
  })

  test("xmp 같은 원문 요소 안은 태그로 읽지 않고, plaintext 는 파일 끝까지 원문이다", (t) => {
    const s = setup(t)
    assert.equal(s.run(s.write('<html><body><xmp><img src="https://example.com/a.png"></xmp></body></html>')).code, 0)
    assert.equal(s.run("--text", s.write("<html><body><xmp><b>x</b></xmp><iframe><i>y</i></iframe></body></html>")).stdout, "\\<b>x</b><i>y</i>\n")
    const plain = s.run(s.write("<html><body><plaintext>hello</plaintext></body></html>"))
    assert.equal(plain.code, 1)
    assert.match(plain.stdout, /<body> 가 닫히지 않았다/)
  })

  test("문자 참조가 든 속성 값은 풀어서 본다", (t) => {
    const s = setup(t)
    const body = OK_BODY.replace("<nav>", '<nav id="a&amp;b"><a href="#a&amp;b">').replace("</nav>", "</a></nav>")
    assert.equal(s.run(s.write(body)).code, 0)
  })

  test("script 안의 꺾쇠와 닫는 태그, 주석 안의 태그는 보지 않는다", (t) => {
    const s = setup(t)
    const body = OK_BODY.replace("</body>", '<script>if (a<b) x = "</p>"; var s = "<div>";</script><!-- <div> --></body>')
    assert.equal(s.run(s.write(body)).code, 0)
  })

  test("<html 이 없거나 슬러그가 아니면 위반", (t) => {
    const s = setup(t)
    assert.match(s.run(s.write(OK_BODY, "My Report.html")).stdout, /:1: name: 파일 이름 My Report\.html 이 슬러그/)
    assert.match(s.run(s.write(OK_BODY.replace('<html lang="ko">', "<HTML>").replace("</html>", "</HTML>"))).stdout, /^통과/)
  })

  test("출처, 참조, id 위반", (t) => {
    const s = setup(t)
    assert.match(s.run(s.write(OK_BODY.replace('href="#src-A1"', 'href="#src-B9"'))).stdout, /: ref: /)
    assert.match(s.run(s.write(OK_BODY.replace("</tbody>", '<tr id="src-Y"><td>Y</td><td>안 쓴 출처</td></tr></tbody>'))).stdout, /: source: /)
    assert.match(s.run(s.write(OK_BODY.replace("<nav>", '<nav id="concl">'))).stdout, /: id: /)
  })

  test("공통 틀을 그대로 두면 예시 문구로만 실패하고, 예시 문구를 바꾸면 통과한다", (t) => {
    const s = setup(t)
    const template = readFileSync(join(SKILL, "assets", "template.html"), "utf8")
    const done = s.run(s.write(template, "template-sample.html"))
    assert.equal(done.code, 1, done.stdout)
    const kinds = [...done.stdout.matchAll(/^\S+:\d+: ([a-z]+): /gm)].map((match) => match[1])
    assert.deepEqual([...new Set(kinds)], ["template"], done.stdout)
    const filled = TEMPLATE_SAMPLES.reduce((body, sample, i) => body.replaceAll(sample, `채운 문구 ${i}`), template)
    const passed = s.run(s.write(filled, "filled-report.html"))
    assert.equal(passed.code, 0, passed.stdout)
  })

  test("틀의 절 하나만 예시 그대로 남아도 template 위반이다", (t) => {
    const s = setup(t)
    const template = readFileSync(join(SKILL, "assets", "template.html"), "utf8").replace(/<!--[\s\S]*?-->/g, "")
    const sections = [...template.matchAll(/<section id="([a-z]+)">[\s\S]*?<\/section>/g)]
    assert.ok(sections.length > 0)
    for (const [section, id] of sections) {
      const done = s.run(s.write(OK_BODY.replace("</body>", `${section}\n</body>`)))
      assert.match(done.stdout, /: template: 틀의 예시 문구가 남았다: /, `예시가 남아도 통과한 절: ${id}`)
    }
  })

  test("틀의 예시 문구 목록은 모두 지금 틀의 보이는 글에 있다", () => {
    const shown = extractText(readFileSync(join(SKILL, "assets", "template.html"), "utf8")).join(" ")
    for (const sample of TEMPLATE_SAMPLES) assert.ok(shown.includes(sample), `틀에 없는 예시 문구: ${sample}`)
  })

  test("보고서 </main> 뒤에 틀 본문을 한 번 더 붙이면 main 중복과 예시 문구로 실패한다", (t) => {
    const s = setup(t)
    const template = readFileSync(join(SKILL, "assets", "template.html"), "utf8")
    const main = template.slice(template.indexOf("<main>"), template.indexOf("</main>") + "</main>".length)
    const report = OK_BODY.replace("<body>", "<body><main>").replace("</body>", `</main>\n${main}\n</body>`)
    const done = s.run(s.write(report))
    assert.equal(done.code, 1)
    assert.match(done.stdout, /:\d+: once: <main> 가 4줄에 이미 있다/)
    assert.match(done.stdout, /: template: 틀의 예시 문구가 남았다: 캐시 적중률 대시보드 \(예시\)/)
  })

  test("html, head, body 가 두 번 나오면 각각 once 위반이다", (t) => {
    const s = setup(t)
    const done = s.run(s.write(`${OK_BODY}<html><head><title>u</title></head><body><p>뒤</p></body></html>\n`))
    assert.equal(done.code, 1)
    for (const tag of ["html", "head", "body"]) assert.match(done.stdout, new RegExp(`: once: <${tag}> 가 \\d+줄에 이미 있다`), tag)
  })
})

describe("인자와 파일", () => {
  test("인자가 없거나 옵션만 있으면 사용법과 종료 코드 2", (t) => {
    const s = setup(t)
    for (const args of [[], ["--bogus"], ["--text"], ["a", "b"]]) {
      const done = s.run(...args)
      assert.equal(done.code, 2, args.join(" "))
      assert.equal(done.stdout, "")
      assert.match(done.stderr, /^사용법:\n/)
    }
  })

  test("파일이 없으면 2", (t) => {
    const s = setup(t)
    const missing = join(s.dir, "none.html")
    const done = s.run(missing)
    assert.deepEqual([done.code, done.stderr], [2, `check-report: 파일이 없다: ${missing}\n`])
  })
})

describe("--text", () => {
  test("보이는 글만 블록마다 한 줄씩 낸다", (t) => {
    const s = setup(t)
    const body = OK_BODY.replace("</section>", "<p>코드 <code>secret_code</code> 끝</p><script>var hidden=1;</script></section>")
    const done = s.run("--text", s.write(body))
    assert.equal(done.code, 0)
    assert.equal(done.stdout, ["t", "결론", "본문이다 [A1].", "밖의 글은 여기 에 있다.", "코드 끝", "A1", "문서", ""].join("\n"))
  })

  test("줄 머리의 <, |, # 에는 역슬래시를 붙인다", (t) => {
    const s = setup(t)
    const done = s.run("--text", s.write(OK_BODY.replace("</section>", "<p>&lt;저장소&gt; 경로</p><p>| 칸</p><p># 번호</p></section>")))
    const lines = done.stdout.split("\n")
    assert.ok(lines.includes("\\<저장소> 경로"))
    assert.ok(lines.includes("\\| 칸"))
    assert.ok(lines.includes("\\# 번호"))
  })

  test("문자 참조를 풀고 공백(nbsp 포함)을 한 칸으로 합친다", (t) => {
    const s = setup(t)
    const done = s.run("--text", s.write("<html><body><p>a&nbsp;&nbsp;b &amp; c&#x41;&#66; &unknownref; d\n\t e</p></body></html>"))
    assert.deepEqual(done.stdout, "a b & cAB &unknownref; d e\n")
  })

  test("HTML5 이름 참조를 모두 푼다", (t) => {
    const s = setup(t)
    const done = s.run("--text", s.write("<html><body><p>&alpha; &eacute; &notit; &Eacute; &lrarr; &#x1F600;</p></body></html>"))
    assert.equal(done.stdout, "α é ¬it; É ⇆ 😀\n")
  })

  test("주석은 닫는 꼴 `-->`, `--!>` 까지이고 뒤에 그런 꼴이 없을 때만 `<!-->` 가 빈 주석이다", (t) => {
    const s = setup(t)
    assert.equal(s.run("--text", s.write("<html><body><!-- a --!> <p>b</p> --></body></html>")).stdout, "b\n-->\n")
    assert.equal(s.run("--text", s.write("<html><body><!--><p>b</p></body></html>")).stdout, "b\n")
    assert.equal(s.run("--text", s.write("<html><body><!--><p>b</p> --><i>c</i></body></html>")).stdout, "c\n")
  })

  test("CDATA 구역은 `]]>` 까지 건너뛰고, 끝에서 잘린 `</` 는 글이다", (t) => {
    const s = setup(t)
    assert.equal(s.run("--text", s.write("<html><body><![CDATA[ <p> ]]><p>b</p></body></html>")).stdout, "b\n")
    assert.equal(s.run("--text", s.write("<p>x</")).stdout, "x</\n")
    assert.equal(s.run("--text", s.write("<p>x</p")).stdout, "x\n")
  })

  test("인라인 요소는 줄을 나누지 않고 br 은 나눈다", (t) => {
    const s = setup(t)
    const done = s.run("--text", s.write("<html><body><p>앞 <b>굵게</b> 뒤<br>다음 줄</p><ul><li>하나</li><li>둘</li></ul><pre>숨김</pre><template>숨김2</template></body></html>"))
    assert.equal(done.stdout, "앞 굵게 뒤\n다음 줄\n하나\n둘\n")
  })

  test("낱말이 없으면 아무것도 내지 않고 0", (t) => {
    const s = setup(t)
    const done = s.run("--text", s.write("<html><body></body></html>"))
    assert.deepEqual([done.code, done.stdout], [0, ""])
  })
})

describe("--korean", () => {
  for (const status of [0, 1, 2]) {
    test(`표기 검사 종료 코드 ${status}와 검사기 출력을 덧붙이는 말 없이 그대로 낸다`, (t) => {
      const s = setup(t)
      const koreanCheck = join(s.dir, "korean-check")
      mkdirSync(join(koreanCheck, "scripts"), { recursive: true })
      // 가짜 check.ts 는 실제 검사기처럼 main 을 내고 옆의 io.ts 로 쓴다. 같은 프로세스 실행기가 그 io.ts 에 출력을 끼운다
      writeFileSync(
        join(koreanCheck, "scripts", "io.ts"),
        "let io = {}\nexport function useIo(next) { const previous = io; io = next; return previous }\nexport function write(fd, text) { io.write(fd, text) }\n",
      )
      writeFileSync(
        join(koreanCheck, "scripts", "check.ts"),
        `import { write } from './io.ts'
        export function main() {
          write(1, '경고: 문맥을 확인한다\\n')
          write(2, '검사기 진단\\n')
          return ${status}
        }
      `,
      )
      const done = runReport(["--korean", s.write(OK_BODY)], { HOME: process.env.HOME, KOREAN_CHECK: koreanCheck })
      assert.equal(done.code, status)
      assert.equal(done.stdout, "경고: 문맥을 확인한다\n")
      assert.equal(done.stderr, "검사기 진단\n")
    })
  }

  test("금지어를 찾으면 1 이고 보고서 이름으로 알린다", (t) => {
    const s = setup(t)
    const done = s.run("--korean", s.write(OK_BODY.replace("본문이다", "트리아지 결과다")))
    assert.equal(done.code, 1, done.stdout + done.stderr)
    assert.match(done.stdout, /트리아지/)
    assert.match(done.stdout, /sample-report\.html \(--text 줄\):/)
  })

  test("표 셀 머리의 파이프 때문에 금지어를 놓치지 않는다", (t) => {
    const s = setup(t)
    assert.equal(s.run("--korean", s.write(OK_BODY.replace("<td>A1</td>", "<td>| 트리아지</td>"))).code, 1)
  })

  test("깨끗한 보고서와 공통 틀은 통과", (t) => {
    const s = setup(t)
    assert.equal(s.run("--korean", s.write(OK_BODY)).code, 0)
    assert.equal(s.run("--korean", join(SKILL, "assets", "template.html")).code, 0)
  })

  test("korean-check 를 찾지 못하면 2", async (t) => {
    const s = setup(t)
    const root = join(s.dir, "lonely")
    const scripts = join(root, "skills", "report", "scripts")
    cpSync(join(SKILL, "scripts"), scripts, { recursive: true })
    cpSync(join(SKILL, "..", "..", "modules", "kit"), join(root, "modules", "kit"), { recursive: true })
    // 옮긴 사본의 main 을 부른다. 사본은 자기 자리에서 korean-check 를 찾는다
    const copy = { ...(await import(pathToFileURL(join(scripts, SCRIPT_NAME)).href)), ...(await import(pathToFileURL(join(root, "modules", "kit", "io.ts")).href)) } as Command
    const done = runReport(["--korean", s.write(OK_BODY)], { HOME: join(s.dir, "home") }, copy)
    assert.equal(done.code, 2, done.stdout + done.stderr)
    assert.equal(done.stderr, "check-report: korean-check 를 찾지 못했다. KOREAN_CHECK 로 그 폴더 경로를 준다\n")
  })
})
