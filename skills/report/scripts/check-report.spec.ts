// check-report 가 깨진 보고서를 통과시키거나 멀쩡한 보고서를 막던 결함의 회귀 테스트.

import assert from "node:assert/strict"
import { writeFileSync } from "node:fs"
import { join } from "node:path"
import { describe, test } from "node:test"
import { runInProcess } from "../../../export-only-skills/korean-check/tests/inproc.ts"
import { useIo } from "../../../modules/kit/io.ts"
import { tempDir } from "../../../modules/testkit/temp.ts"
import { extractText, main } from "./check-report.ts"

const page = (body: string, head = "") => `<!DOCTYPE html>\n<html><head><title>t</title>${head}</head>\n<body>\n${body}\n</body></html>\n`

function run(body: string | Buffer, ...options: string[]) {
  const dir = tempDir("check-report-")
  const path = join(dir, "sample-report.html")
  writeFileSync(path, body)
  let stdout = ""
  let stderr = ""
  const spawnSync = (command: string, args: string[]) => {
    const done = runInProcess([command, ...args], { env: process.env })
    return { status: done.code, stdout: done.stdout, stderr: done.stderr }
  }
  const saved = process.env.HOME
  process.env.HOME = dir
  const previous = useIo({ write: (fd, text) => void (fd === 1 ? (stdout += text) : (stderr += text)), spawnSync: spawnSync as never })
  try {
    const code = main([...options, path])
    return { code, stdout, stderr, found: [...stdout.matchAll(/^\S+:(\d+): ([a-z]+): /gm)].map((m) => `${m[1]} ${m[2]}`) }
  } finally {
    useIo(previous)
    if (saved === undefined) delete process.env.HOME
    else process.env.HOME = saved
  }
}

// 위반을 `줄 종류` 로 낸다. 본문은 4줄부터다
const found = (body: string, head = "") => run(page(body, head)).found
const korean = (body: string) => run(page(body), "--korean")

describe("브라우저가 뒤 내용을 삼키는 태그", () => {
  test("자체 닫힘으로 쓴 title, script, style, textarea 는 닫히지 않은 태그다", () => {
    for (const tag of ["script", "style", "textarea", "title", "iframe"]) assert.ok(found(`<p>앞</p><${tag}/>\n<p>뒤</p>`).includes("4 tag"), tag)
    // 뒤에 같은 태그가 또 있으면 그 끝 태그까지 삼키고 짝은 맞아 보인다
    assert.ok(found("<script/>\n<p>사라진다</p>\n<script>1</script>").includes("4 tag"))
    assert.deepEqual(found('<svg><title/><style/><path d="M0 0"/></svg>'), [])
  })

  test("속성 값의 따옴표를 빠뜨려 내용을 삼키면 잡는다", () => {
    assert.ok(found('<p class="lead>사라진다</p>\n<p class="x">뒤</p>').includes("4 tag"))
    assert.ok(found("<p class='lead>사라진다</p>\n<p class='x'>뒤</p>").includes("4 tag"))
    assert.ok(found('<p class=lead">뒤</p>').includes("4 tag"))
    assert.deepEqual(found(`<p class="a" title='"인용"' data-x=1 hidden>본문</p>`), [])
  })

  test("닫지 않은 주석이 다음 주석까지 삼키면 잡는다", () => {
    assert.ok(found("<!-- 첫 절\n<p>사라진다</p>\n<!-- 둘째 절 -->\n<p>뒤</p>").includes("4 tag"))
    assert.ok(found("<p>앞 <!-- 메모\n사라지는 글\n<!-- 둘째 --> 뒤</p>").includes("4 tag"))
    assert.deepEqual(found("<!-- 첫 절 -->\n<!-- 둘째 절 -->\n<p>뒤</p>"), [])
    assert.deepEqual(found("<!-- 주석은 <!-- 로 연다 -->\n<p>뒤</p>"), [])
  })

  test("주석 안에만 <html 이 있으면 <html> 요소가 없는 파일이다", () => {
    assert.ok(run("<!-- <html> --><p>본문</p>\n").found.includes("1 tag"))
  })
})

describe("밖의 자원", () => {
  test("공백 없는 @import, image-set, imagesrcset 도 본다", () => {
    assert.deepEqual(found("<p>본문</p>", '<style>@import"https://example.com/a.css";</style>'), ["2 external"])
    assert.deepEqual(found(`<p style='background:image-set("https://example.com/a.png" 1x)'>본문</p>`), ["4 external"])
    assert.deepEqual(found("<p>본문</p>", '<link rel="preload" as="image" imagesrcset="https://example.com/a.png 1x">'), ["2 external"])
    assert.deepEqual(found(`<p style='background:image-set("data:image/png;base64,AA" type("image/png") 1x)'>본문</p>`), [])
  })

  test("url= 을 빼거나 띄어 쓴 meta refresh 도 다른 주소로 넘긴다", () => {
    for (const content of ["0; https://example.com", "0;url = https://example.com", "0 https://example.com", "0; 2026-report.html"]) {
      assert.deepEqual(found("<p>본문</p>", `<meta http-equiv="refresh" content="${content}">`), ["2 external"], content)
    }
    for (const content of ["300", " 300 ", "300;", "300 ;", "0.5"]) assert.deepEqual(found("<p>본문</p>", `<meta http-equiv="refresh" content="${content}">`), [], content)
  })

  test("같은 속성을 두 번 쓰면 브라우저처럼 앞의 값을 본다", () => {
    assert.deepEqual(found('<img src="https://example.com/a.png" src="data:image/png;base64,AA">'), ["4 external"])
    assert.deepEqual(found('<p id="ok">본문</p><a href="#none" href="#ok">링크</a>'), ["4 ref"])
  })

  test("@import url() 은 한 번만 알리고, style 안의 위반은 그 줄로 알린다", () => {
    const css = '<style>\n/* 주석\n둘째 줄 */\n@import url("https://example.com/a.css");\n</style>'
    assert.deepEqual(found("<p>본문</p>", css), ["5 external"])
  })

  test("srcset 의 data: 주소에 든 쉼표는 후보를 나누지 않는다", () => {
    assert.deepEqual(found('<img srcset="data:image/png;base64,AAAA 1x, data:image/png;base64,BBBB 2x" src="data:,">'), [])
    assert.deepEqual(found('<img srcset="data:image/png;base64,AAAA 1x, https://example.com/a.png 2x" src="data:,">'), ["4 external"])
  })
})

test("퍼센트로 적은 앵커도 한글 id 를 가리킨다", () => {
  const link = `<a href="#${encodeURIComponent("결론")}">결론</a>`
  assert.deepEqual(found(`${link}<p id="결론">본문</p>`), [])
  assert.deepEqual(found(`${link}<p id="결말">본문</p>`), ["4 ref"])
  assert.deepEqual(found(`<a href="#src-${encodeURIComponent("가")}">가</a><p id="src-가">출처</p><p id="50%">절</p><a href="#50%">절</a>`), [])
})

test("UTF-8 이 아닌 파일은 위반(1)이 아니라 실행 실패(2)다", () => {
  for (const options of [[], ["--text"], ["--korean"]]) {
    const done = run(Buffer.concat([Buffer.from("<html><p>"), Buffer.from([0xb0, 0xa1]), Buffer.from("</p></html>")]), ...options)
    assert.equal(done.code, 2)
    assert.match(done.stderr, /^check-report: 파일을 읽지 못했다: .*sample-report\.html/)
  }
})

describe("보이는 글", () => {
  test("SVG 라벨과 가로줄 앞뒤의 글을 붙이지 않는다", () => {
    assert.deepEqual(extractText("<svg><text>주문</text><text>결제</text></svg>가<hr>나"), ["주문", "결제", "가", "나"])
  })

  test("--korean 은 칸마다 하나씩 쓴 물결표를 취소선으로 세지 않는다", () => {
    const done = korean("<table><tr><td>10~20ms</td><td>30~50ms</td></tr></table>")
    assert.equal(done.code, 0, done.stdout)
  })

  test("--korean 은 링크 정의, 코드 블록, 구분선처럼 시작하는 줄도 검사한다", () => {
    for (const line of ["[D1]: 매트릭스를 본다", "``` 매트릭스를 본다", "---</p><p>매트릭스를 본다</p><p>---"]) {
      const done = korean(`<p>${line}</p><p>끝</p>`)
      assert.equal(done.code, 1, line)
      assert.match(done.stdout, /매트릭스/, line)
    }
  })

  test("--korean 은 따로 놓인 문단들을 붙어 보이는 긴 문단으로 알리지 않는다", () => {
    const line = "설정을 바꾸면 다음 배포부터 새 값을 쓰고 이전 값은 기록에만 남는다."
    const done = korean(`<p>${line}</p>`.repeat(12))
    assert.equal(done.code, 0, done.stdout)
    assert.doesNotMatch(done.stdout, /PARA/)
    // 한 문단이 실제로 길면 그대로 알린다. 줄 번호는 --text 출력의 줄이다
    const long = korean(`<p>${line}</p><p>${line}</p><p>${`${line} `.repeat(12)}</p>`)
    assert.match(long.stdout, /\(--text 줄\):4 .*PARA/)
  })

  test("--korean 이 알리는 줄 번호는 --text 출력의 줄이다", () => {
    const body = "<p>첫 줄이다.</p><p>둘째 줄이다.</p><p>매트릭스를 본다.</p>"
    const at =
      run(page(body), "--text")
        .stdout.split("\n")
        .findIndex((line) => line.includes("매트릭스")) + 1
    assert.match(korean(body).stdout, new RegExp(`\\(--text 줄\\):${at}\\D.*매트릭스`))
  })

  test("--korean 의 검사기가 신호로 끝나면 위반(1)이 아니라 실행 실패(2)다", () => {
    const dir = tempDir("check-report-")
    const path = join(dir, "sample-report.html")
    writeFileSync(path, page("<p>본문이다.</p>"))
    const previous = useIo({ write: () => {}, spawnSync: (() => ({ status: null, signal: "SIGKILL", stdout: "", stderr: "" })) as never })
    try {
      assert.equal(main(["--korean", path]), 2)
    } finally {
      useIo(previous)
    }
  })
})
