// check-readability 명령 경계 테스트. 옵션, stdout, 종료 코드, 훅 모드 JSON 의 바이트를 본다.
// 검사마다 경고가 나는 표본과 나지 않는 표본을 함께 둔다. TILDE 와 DASH 는 실패로 막고 나머지 경고는 종료 코드 0 이다.
// 허용 예외(목록과 표의 이름-설명 엠대시, 이스케이프한 물결표)가 중심이다. 예외를 넓히는 변경은 조용히 통과하므로 표본으로 고정한다.
// 명령 경로는 helpers.ts 의 READABILITY 상수 하나다.

import assert from "node:assert/strict"
import { join } from "node:path"
import { describe, test } from "node:test"
import { READABILITY, SCRIPTS_DIR, findingsByLine, lineOf, run, sampleFile, tempDir, write } from "./helpers.ts"
import { realpathSync, symlinkSync } from "node:fs"

// 실패한 QUOTE, DOT 아래 붙는 제안 줄은 「제안」 describe 가 따로 본다. 다른 사례는 발견 줄만 비교하도록 제안 줄을 뺀다
const SUGGESTION = /^.*  제안 \[[A-Z]+\] .*\n/gm
const readAll = (args: string[], opts: { cwd?: string; input?: string } = {}) => run(READABILITY, { ...opts, args })

const read = (args: string[], opts: { cwd?: string; input?: string } = {}) => {
  const done = readAll(args, opts)
  // 훅 모드는 JSON 한 줄이라 줄 단위로 빼면 출력 전체가 사라진다
  return args[0] === "--hook" ? done : { ...done, stdout: done.stdout.replace(SUGGESTION, "") }
}

const on = (text: string, name = "a.md") => {
  const path = write(join(tempDir(), name), text)
  return { path, ...read([path]) }
}

const MSG = {
  NEST: "괄호 2겹 중첩: 별도 문장으로 나눈다",
  SECT: "§ 대신 섹션이나 장, 또는 번호를 쓴다",
  TILDE: '한 단락에 물결표가 2개 이상이다: 범위는 "부터 … 까지"나 - 로 풀어 쓰거나 \\~ 로 이스케이프한다',
  TILDE_RANGES: (ranges: string) => `. 숫자 범위는 이렇게 쓴다: ${ranges}`,
  DASH_HEAD: "제목의 엠대시: 부제를 떼고 한 문장으로 쓴다",
  DASH: "평문의 엠대시: 콜론이나 접속사로 바꾼다",
  QUOTE: '낫표: 따옴표("")나 백틱으로 바꾸거나 강조 없이 쓴다',
  DOT: '가운뎃점: 쉼표나 "와/과"로 잇거나 목록으로 나눈다',
}

const isFailure = (code: string) => ["TILDE", "DASH", "QUOTE", "DOT"].includes(code)

// 표본마다 한 단락씩 담아 한 번에 검사한다. 표본 i 의 경고는 lineOf(i) 줄에 있다
function batch(samples: string[], code: string, expectWarning: boolean) {
  const result = read([sampleFile(tempDir(), samples)])
  assert.equal(result.code, isFailure(code) && expectWarning ? 1 : 0, `경고가 실패로 올라갔다: ${result.stdout}`)
  const found = findingsByLine(result.stdout)
  samples.forEach((sample, i) => {
    const has = (found.get(lineOf(i)) ?? []).some((row) => row.includes(`${isFailure(code) ? "실패" : "경고"} [${code}]`))
    assert.equal(has, expectWarning, expectWarning ? `경고가 나야 하는 표본이 조용했다: ${JSON.stringify(sample)}` : `경고가 나면 안 되는 표본에서 경고가 났다: ${JSON.stringify(sample)}`)
  })
}

const warned = (samples: string[], code: string) => batch(samples, code, true)
const quiet = (samples: string[], code: string) => batch(samples, code, false)

function assertCaught(text: string, code: string) {
  const done = on(text)
  assert.equal(done.code, isFailure(code) ? 1 : 0, done.stdout)
  assert.ok(done.stdout.includes(`${isFailure(code) ? "실패" : "경고"} [${code}]`), `경고가 나야 하는 표본이 조용했다: ${JSON.stringify(text)}`)
}

function assertPassed(text: string) {
  const done = on(text)
  assert.equal(done.code, 0, done.stdout)
  assert.equal(done.stdout, "", `경고가 나면 안 되는 표본에서 경고가 났다: ${done.stdout}`)
}

describe("NEST", () => {
  test("괄호 2겹 중첩을 잡는다", () => warned(["값을 범위로 제한한다 (하한 (0) 과 상한)."], "NEST"))
  test("나란한 괄호는 잡지 않는다", () => quiet(["값을 (하한) 과 (상한) 으로 제한한다."], "NEST"))
  test("코드 스팬과 링크 안의 괄호는 센다 안 센다: 링크와 코드 스팬은 지운 뒤 본다", () => {
    quiet(["`f(g(x))` 를 부른다.", "[문구 (설명)](https://example.com/a(b)) 를 본다."], "NEST")
  })
  test("줄마다 따로 센다", () =>
    quiet(
      ["첫째 (하나", "둘째 하나) 끝."].map((s) => s),
      "NEST",
    ))
  test("경고 줄의 꼴", () => {
    const done = on("값을 범위로 제한한다 (하한 (0) 과 상한).\n")
    assert.equal(done.stdout, `${done.path}:1  경고 [NEST] ${MSG.NEST}\n`)
  })
})

describe("SECT", () => {
  test("§ 를 잡는다", () => {
    warned(["자세한 것은 §3 에 있다."], "SECT")
    quiet(["자세한 것은 3장에 있다."], "SECT")
    const done = on("자세한 것은 §3 에 있다.\n")
    assert.equal(done.stdout, `${done.path}:1  경고 [SECT] ${MSG.SECT}\n`)
  })
})

describe("TILDE", () => {
  test("한 단락의 물결표 둘을 잡는다", () => {
    warned(["범위는 3~5 이고 다른 것은 7~9 다."], "TILDE")
    quiet(["범위는 3~5 다."], "TILDE")
  })
  test("이스케이프한 물결표는 세지 않는다", () => quiet(["범위는 3\\~5 이고 다른 것은 7\\~9 다."], "TILDE"))
  test("단락이 다르면 따로 센다", () => quiet(["범위는 3~5 다.\n\n다른 것은 7~9 다."], "TILDE"))
  test("목록 항목, 제목, 구분선은 단락을 나눈다", () => {
    for (const text of ["- 값 1~2 개\n- 값 3~4 개", "1. 값 1~2 개\n2. 값 3~4 개", "- 값 1~2 개\n  - 값 3~4 개", "앞 1~2 다.\n- 값 3~4 개", "# 값 1~2\n값 3~4", "값 1~2\n---\n값 3~4"])
      quiet([text], "TILDE")
  })
  test("한 목록 항목에서 이어진 줄과 단락을 끊지 못하는 번호는 한 단락이다", () => {
    for (const text of ["- 값 1~2 개와\n  3~4 개", "앞 1~2 다.\n2. 값 3~4 개", "앞 1~2 다.\n    - 값 3~4 개"]) assertCaught(`${text}\n`, "TILDE")
  })
  test("이어진 줄은 한 단락이고 경고는 단락의 첫 줄 번호로 낸다", () => {
    const done = on("# 제목\n\n범위는 3~5 이고\n다른 것은 7~9 다.\n")
    assert.equal(done.stdout, `${done.path}:3  실패 [TILDE] ${MSG.TILDE}${MSG.TILDE_RANGES("3\\~5, 7\\~9")}\n`)
  })
  test("숫자 범위도 취소선으로 짝지어지므로 세고, 이스케이프한 형태를 한 번씩 보여 준다", () => {
    warned(["심박 50~100, 혈당 70~180 이다.", "수축기 100~139 와 이완기 60~89 다."], "TILDE")
    const done = on("심박 50~100, 체온 36.5~37.5, 다시 50~100.\n")
    assert.equal(done.stdout, `${done.path}:1  실패 [TILDE] ${MSG.TILDE}${MSG.TILDE_RANGES("50\\~100, 36.5\\~37.5")}\n`)
  })
  test("숫자 범위가 없으면 일반 안내만 낸다", () => {
    const done = on("a~b 와 c~d 다.\n")
    assert.equal(done.stdout, `${done.path}:1  실패 [TILDE] ${MSG.TILDE}\n`)
  })
  test("홈 경로의 물결표는 범위 표기가 아니다: 경로 글자는 한글과 숫자를 포함한다", () => {
    quiet(["설정은 ~/.claude/scripts 에 있고 범위는 3~5 다.", "홈은 ~/문서/설정 이고 범위는 3~5 다.", "홈은 ~/자료2/파일_a 이고 범위는 3~5 다."], "TILDE")
    warned(["범위는 3~5 이고 ~ 다음 말이다."], "TILDE")
  })
  test("코드 스팬과 링크만 있는 줄은 빈 줄처럼 단락을 끊는다", () => {
    quiet(["범위는 3~5 다.\n`code`\n다른 것은 7~9 다.", "범위는 3~5 다.\n[링크](https://example.com)\n다른 것은 7~9 다."], "TILDE")
  })
  test("인라인 코드의 물결표는 세지 않는다", () => assertPassed("범위는 `3~5` 와 `7~9` 다.\n"))
  test("코드 블록은 단락을 끊고 안의 물결표는 세지 않는다", () => {
    assertPassed("범위는 3~5 다.\n```\n7~9 와 1~2\n```\n다른 것은 7~9 다.\n")
  })
  test("표 행은 건너뛰고 단락을 끊지 않는다", () => {
    assert.ok(on("범위는 3~5 다.\n| a~b | c |\n다른 것은 7~9 다.\n").stdout.includes("[TILDE]"))
  })
  test("인용 표시 뒤의 글을 한 단락으로 본다", () => assertCaught("> 범위는 3~5 이고\n> 다른 것은 7~9 다.\n", "TILDE"))
})

describe("DASH", () => {
  test("평문과 제목의 엠대시를 잡는다", () => {
    const done = on("## 검사 범위 — 제목까지\n\n검사기를 고쳤다 — 제목이 빠져 있었다.\n")
    assert.equal(done.code, 1)
    assert.equal(done.stdout, `${done.path}:1  실패 [DASH] ${MSG.DASH_HEAD}\n${done.path}:3  실패 [DASH] ${MSG.DASH}\n`)
  })
  test("목록 항목의 이름과 설명을 나누는 엠대시는 허용한다", () => {
    quiet(["- `check.sh` — 검사기 둘을 함께 돌린다", "* 항목 — 설명", "+ 항목 — 설명", "1. 항목 — 설명", "> - 인용 안의 목록 — 설명"], "DASH")
  })
  test("목록 표시는 뒤에 공백이 있어야 한다", () => warned(["-항목 — 설명", "1.항목 — 설명"], "DASH"))
  test("표 행의 엠대시는 허용한다", () => assertPassed("| `check.sh` — 묶음 | 둘을 돌린다 |\n| --- | --- |\n"))
  test("목록 표시의 숫자는 유니코드 십진수도 센다", () => quiet(["١. 항목 — 설명"], "DASH"))
  test("코드 스팬 안의 엠대시는 지운 뒤 본다", () => quiet(["`a — b` 를 부른다."], "DASH"))
})

describe("QUOTE, DOT", () => {
  const PLACES = (s: string) => [`# 제목 ${s}`, `평문 ${s} 이다.`, `- 목록 ${s}`, `1. 번호 목록 ${s}`, `> 인용 ${s}`]
  test("낫표와 겹낫표를 제목, 평문, 목록, 인용에서 잡는다", () => {
    warned([...PLACES("「설정」"), ...PLACES("『문서』"), "여는 낫표만 「 있다."], "QUOTE")
  })
  test("화살표는 막지 않는다", () => assertPassed("# 제목 A → B\n\n평문 A ⇒ B 와 A -> B 다.\n\n- 목록 A → B\n\n| 이전 → 이후 | 값 |\n"))
  test("가운뎃점 셋을 잡는다", () => {
    warned([...PLACES("설계·구현"), ...PLACES("설계‧구현"), ...PLACES("설계∙구현"), "날짜 11·30 이다."], "DOT")
  })
  test("표 행의 기호도 잡는다", () => {
    const done = on("| 이전 | 이후 |\n| --- | --- |\n| 「값」 | 그대로 |\n| 설계·구현 | 그대로 |\n")
    assert.equal(done.code, 1)
    assert.equal(done.stdout, `${done.path}:3  실패 [QUOTE] ${MSG.QUOTE}\n${done.path}:4  실패 [DOT] ${MSG.DOT}\n`)
  })
  test("코드 블록, 코드 스팬, 링크, URL, 경로 안의 기호는 지운 뒤 본다", () => {
    for (const code of ["QUOTE", "DOT"]) {
      quiet(
        [
          "`a -> b` 와 `「x」` 와 `a·b` 를 부른다.",
          "[「안내」 → 설계·구현](https://example.com/a·b) 를 본다.",
          "주소는 https://example.com/a·b?x=1->2 이다.",
          "주소는 <https://example.com/「a」> 이다.",
          "파일은 docs/설계·구현.md 와 ./a·b/c 다.",
          "파일은 docs/「설정」.md 와 ./『문서』/a 다.",
          "| `a -> b` | [「x」](y) |",
        ],
        code,
      )
    }
    assertPassed("```\nA → B, 「x」, a·b, a -> b\n```\n")
  })
  test("HTML 주석 안의 기호는 지운 뒤 본다", () => {
    quiet(["<!-- 「안내」 설계·구현 -->", "본문이다. <!-- 「메모」 -->"], "QUOTE")
    quiet(["<!-- 「안내」 설계·구현 -->", "본문이다. <!-- 설계·구현 -->"], "DOT")
  })
  test("여러 줄 HTML 주석의 가운데 줄도 건너뛰고, 주석이 끝난 뒤의 글자는 본다", () => {
    assertPassed("<!--\n「안내」 설계·구현\n| 「표」 | a·b |\n-->\n본문이다.\n")
    const done = on("<!-- 메모\n안쪽 「x」\n끝 --> 바깥 「y」\n")
    assert.equal(done.stdout, `${done.path}:3  실패 [QUOTE] ${MSG.QUOTE}\n`)
  })
  test("주석 안에 백틱으로 감싼 --> 가 있어도 주석 끝을 놓치지 않는다", () => {
    const done = on("<!--\n`-->`\n본문 「설정」 설계·구현\n")
    assert.equal(done.stdout, `${done.path}:3  실패 [QUOTE] ${MSG.QUOTE}\n${done.path}:3  실패 [DOT] ${MSG.DOT}\n`)
  })
  test("코드 스팬 안의 <!-- 는 주석 시작이 아니다", () => {
    const done = on("`<!--` 를 쓴다.\n본문 「설정」 이다.\n")
    assert.equal(done.stdout, `${done.path}:2  실패 [QUOTE] ${MSG.QUOTE}\n`)
  })
  test("이스케이프한 주석 시작 표시는 본문이다", () => {
    const done = read(["--text", "\\<!--\n본문 「설정」 설계·구현"])
    assert.equal(done.code, 1)
    assert.equal(done.stdout, `(문자열)  실패 [QUOTE] ${MSG.QUOTE}\n(문자열)  실패 [DOT] ${MSG.DOT}\n`)
    assertPassed("\\\\<!--\n「안내」 설계·구현\n-->\n본문이다.\n")
  })
  test("주석 안의 펜스 줄은 코드 블록을 열지 않는다", () => {
    const done = on("<!--\n```\n-->\n본문 「설정」 설계·구현\n")
    assert.equal(done.code, 1)
    assert.equal(done.stdout, `${done.path}:4  실패 [QUOTE] ${MSG.QUOTE}\n${done.path}:4  실패 [DOT] ${MSG.DOT}\n`)
  })
  test("백틱 두 개로 감싼 코드 스팬 안의 <!-- 도 주석 시작이 아니다", () => {
    const done = on("`` <!-- ` `` 를 쓴다.\n\n본문 「설정」 설계·구현\n")
    assert.equal(done.code, 1)
    assert.equal(done.stdout, `${done.path}:3  실패 [QUOTE] ${MSG.QUOTE}\n${done.path}:3  실패 [DOT] ${MSG.DOT}\n`)
  })
  test("빈 주석 뒤의 글자는 본문이다", () => {
    const done = on("<!--> 「설정」\n<!---> 설계·구현\n")
    assert.equal(done.stdout, `${done.path}:1  실패 [QUOTE] ${MSG.QUOTE}\n${done.path}:2  실패 [DOT] ${MSG.DOT}\n`)
  })
  test("백틱 두 개로 감싼 코드 스팬 안의 기호는 지운 뒤 본다", () => {
    assertPassed("예제는 `` 「설정」 설계·구현 ` `` 이다.\n")
    assert.equal(read(["--text", "예제는 `` 「설정」 설계·구현 ` `` 이다."]).code, 0)
  })
  test("링크 제목 안의 <!-- 는 주석 시작이 아니다", () => {
    const done = on('[안내](https://example.com "메모 <!--")\n\n본문 「설정」 설계·구현\n')
    assert.equal(done.code, 1)
    assert.equal(done.stdout, `${done.path}:3  실패 [QUOTE] ${MSG.QUOTE}\n${done.path}:3  실패 [DOT] ${MSG.DOT}\n`)
  })
  test("여러 줄에 걸친 코드 스팬 안의 기호는 지운 뒤 본다", () => {
    const text = "예제는 `코드\n「설정」 설계·구현\n` 이다."
    assertPassed(`${text}\n`)
    assert.equal(read(["--text", text]).code, 0)
    const done = on("예제는 `코드\n\n「설정」 이다. `\n")
    assert.equal(done.stdout, `${done.path}:3  실패 [QUOTE] ${MSG.QUOTE}\n`)
  })
  test("길이가 다른 백틱 묶음은 코드 스팬을 닫지 못한다", () => {
    const done = on("예제는 ``코드\n「설정」 ` 이다.\n")
    assert.equal(done.stdout, `${done.path}:2  실패 [QUOTE] ${MSG.QUOTE}\n`)
  })
  test("줄 끝의 같은 길이 백틱 묶음이 여러 줄 코드 스팬을 닫는다", () => {
    assertPassed("예제는 ``코드\n「설정」 설계·구현 ``\n")
  })
  test("한 줄에 백틱 묶음이 여럿이면 같은 길이의 묶음에서 닫힌다", () => {
    assertPassed("예제는 `` `a` 「설정」 설계·구현 `` 이다.\n")
  })
  test("주석 안의 백틱과 주석 밖의 백틱을 코드 스팬으로 잇지 않는다", () => {
    const done = on("<!--\n`메모\n-->\n본문 「설정」 설계·구현\n`\n\n추가 본문 「문서」 개발·배포\n")
    assert.equal(done.code, 1)
    assert.deepEqual(
      findingsByLine(done.stdout),
      findingsByLine(`${done.path}:4  실패 [QUOTE] ${MSG.QUOTE}\n${done.path}:4  실패 [DOT] ${MSG.DOT}\n${done.path}:7  실패 [QUOTE] ${MSG.QUOTE}\n${done.path}:7  실패 [DOT] ${MSG.DOT}\n`),
    )
  })
  test("코드 스팬은 제목, 목록 항목 같은 블록 경계를 넘지 않는다", () => {
    const heading = on("# 예제 `코드\n본문 「설정」 설계·구현\n` 이다.\n")
    assert.equal(heading.stdout, `${heading.path}:2  실패 [QUOTE] ${MSG.QUOTE}\n${heading.path}:2  실패 [DOT] ${MSG.DOT}\n`)
    const list = on("- 항목 `코드\n- 본문 「설정」\n- 끝 `\n")
    assert.equal(list.stdout, `${list.path}:2  실패 [QUOTE] ${MSG.QUOTE}\n`)
  })
  test("이스케이프한 여는 백틱은 코드 스팬을 열지 않는다", () => {
    const done = read(["--text", "예제는 \\`코드\n본문 「설정」 설계·구현\n` 이다."])
    assert.equal(done.code, 1)
    assert.equal(done.stdout, `(문자열)  실패 [QUOTE] ${MSG.QUOTE}\n(문자열)  실패 [DOT] ${MSG.DOT}\n`)
    assertCaught("예제는 \\`「설정」` 이다.\n", "QUOTE")
  })
  test("짝수 개의 역슬래시 뒤 코드 스팬은 지운 뒤 본다", () => {
    assert.equal(read(["--text", "예제는 \\\\`a — b 「설정」 설계·구현` 이다."]).code, 0)
  })
  test("정의가 있는 참조형 링크는 인라인 링크처럼 지운 뒤 본다", () => {
    for (const link of ["[「설정」](https://example.com)", "[「설정」][guide]", "[「설정」][]", "[guide]"]) {
      const label = link === "[「설정」][]" ? "「설정」" : "guide"
      assert.equal(read(["--text", `${link} 를 본다.\n\n[${label}]: https://example.com`]).code, 0, link)
    }
    assertCaught("[「설정」][없음] 를 본다.\n", "QUOTE")
  })
  test("코드 블록과 주석 안의 정의는 참조형 링크를 만들지 않는다", () => {
    for (const tail of ["```\n[「설정」]: https://example.com\n```", "<!--\n[「설정」]: https://example.com\n-->"]) {
      const done = read(["--text", `[「설정」] 를 본다.\n\n${tail}`])
      assert.equal(done.code, 1, tail)
      assert.equal(done.stdout, `(문자열)  실패 [QUOTE] ${MSG.QUOTE}\n`, tail)
    }
  })
  test("정의 줄 제목 안의 <!-- 는 주석을 열지 않는다", () => {
    const done = on('[guide]: https://example.com "메모 <!--"\n\n본문 「설정」 설계·구현\n')
    assert.equal(done.code, 1)
    assert.equal(done.stdout, `${done.path}:3  실패 [QUOTE] ${MSG.QUOTE}\n${done.path}:3  실패 [DOT] ${MSG.DOT}\n`)
  })
  test("주소 뒤에 글자가 이어진 줄은 참조 정의가 아니다", () => {
    const done = read(["--text", "[「설정」] 를 본다.\n\n[「설정」]: https://example.com 설명이다."])
    assert.equal(done.code, 1)
    assert.equal(read(["--text", '[「설정」] 를 본다.\n\n[「설정」]: https://example.com "제목"']).code, 0)
  })
  test("이스케이프한 대괄호는 링크가 아니다", () => {
    assert.equal(read(["--text", "\\[「설정」] 를 본다.\n\n[「설정」]: https://example.com"]).code, 1)
    assertCaught("\\[「설정」](https://example.com) 를 본다.\n", "QUOTE")
  })
  test("주소나 제목이 다음 줄에 있는 참조 정의도 링크로 본다", () => {
    for (const def of [
      "[「설정」]:\n  https://example.com",
      "[「설정」]:\n<https://example.com>",
      '[「설정」]: https://example.com\n  "제목 「설정」 설계·구현"',
      "[「설정」]:\n  https://example.com\n  '제목 「설정」'",
      '[「설정」]: https://example.com "제목 「설정」\n설계·구현"',
      "[「설정」]: https://example.com\n(제목 「설정」)\n[guide]:\nhttps://guide.example",
    ]) {
      const done = read(["--text", `[「설정」] 를 본다.\n\n${def}`])
      assert.deepEqual([done.code, done.stdout], [0, ""], def)
    }
  })

  test("여러 줄 정의가 끝난 뒤의 본문 기호는 막는다", () => {
    for (const def of ["[guide]:\nhttps://example.com", '[guide]: https://example.com\n"제목 <!--"']) {
      const done = on(`${def}\n본문 「설정」\n`)
      assert.equal(done.stdout, `${done.path}:3  실패 [QUOTE] ${MSG.QUOTE}\n`, def)
    }
  })

  test("다음 줄까지 이어 보아도 정의가 아니면 이름과 본문의 기호를 막는다", () => {
    for (const [text, lines] of [
      // 주소가 없다
      ["[「설정」]:", [1]],
      ["[「설정」]:\n본문 「설정」 이다.", [1, 2]],
      // 빈 줄로 끊겼다
      ["[「설정」]:\n\nhttps://example.com", [1]],
      ['[「설정」]: https://example.com "제목\n\n「설정」"', [1, 3]],
      // 제목의 따옴표가 닫히지 않았다. 제목을 주소 다음 줄에서 열었으면 정의는 주소 줄에서 끝난다
      ['[「설정」]: https://example.com "제목\n「설정」 이다.', [1, 2]],
      ['[「설정」]: https://example.com\n"제목 「설정」', [2]],
      // 제목 뒤에 글자가 이어진다
      ['[「설정」]: https://example.com\n"제목" 「설정」', [2]],
      // 다음 줄이 새 블록이다
      ["[「설정」]:\n---", [1]],
      ["[「설정」]:\n<!--메모-->", [1]],
      ["[「설정」]:\n<div>", [1]],
      // 각주의 다음 줄은 주소가 아니라 본문이다
      ["[^1]:\n「설정」", [2]],
    ] as [string, number[]][]) {
      const done = on(`${text}\n`)
      assert.deepEqual([done.code, done.stdout], [1, lines.map((n) => `${done.path}:${n}  실패 [QUOTE] ${MSG.QUOTE}\n`).join("")], text)
    }
  })

  test("문단에 이어진 정의 줄은 참조 정의가 아니다", () => {
    assert.equal(read(["--text", "[「설정」] 를 본다.\n\n일반 본문이다.\n[「설정」]: https://example.com"]).code, 1)
    assert.equal(read(["--text", "[「설정」] 를 본다.\n\n[a]: https://a.example\n[「설정」]: https://example.com"]).code, 0)
  })
  test("HTML 속성 값 안의 <!-- 는 주석을 열지 않는다", () => {
    const done = on('<span title="<!--">설명</span>\n\n본문 「설정」 설계·구현\n')
    assert.equal(done.code, 1)
    assert.equal(done.stdout, `${done.path}:3  실패 [QUOTE] ${MSG.QUOTE}\n${done.path}:3  실패 [DOT] ${MSG.DOT}\n`)
  })
  test("참조형 링크 식별자 안의 <!-- 는 주석을 열지 않는다", () => {
    const done = read(["--text", "[안내][<!--]\n\n본문 「설정」 설계·구현\n\n[<!--]: https://example.com"])
    assert.equal(done.code, 1)
    assert.equal(done.stdout, `(문자열)  실패 [QUOTE] ${MSG.QUOTE}\n(문자열)  실패 [DOT] ${MSG.DOT}\n`)
  })
  test("대괄호 안에서 시작한 코드 스팬 안의 <!-- 는 주석을 열지 않는다", () => {
    const done = read(["--text", "[예제 `] <!--` 를 쓴다.\n\n본문 「설정」 설계·구현"])
    assert.equal(done.code, 1)
    assert.equal(done.stdout, `(문자열)  실패 [QUOTE] ${MSG.QUOTE}\n(문자열)  실패 [DOT] ${MSG.DOT}\n`)
  })
  test("코드 스팬과 주석을 뺀 자리에서 참조형 링크를 새로 만들지 않는다", () => {
    for (const gap of ["`예시`", "<!-- 메모 -->"]) {
      const done = read(["--text", `[「설정」]${gap}[guide] 를 본다.\n\n[guide]: https://example.com`])
      assert.equal(done.code, 1, gap)
    }
  })
  test("코드 스팬 안에서 시작한 대괄호는 참조형 링크로 지우지 않는다", () => {
    const done = read(["--text", "`[예제`][guide] 「설정」 `\n\n[guide]: https://example.com"])
    assert.equal(done.code, 1)
    assert.equal(done.stdout, `(문자열)  실패 [QUOTE] ${MSG.QUOTE}\n`)
  })
  test("코드 스팬 안에서 시작한 인라인 링크 후보는 코드 경계를 넘어 지우지 않는다", () => {
    const done = read(["--text", "`[예제`](https://example.com) 「설정」 설계·구현 `"])
    assert.equal(done.code, 1)
    assert.equal(done.stdout, `(문자열)  실패 [QUOTE] ${MSG.QUOTE}\n(문자열)  실패 [DOT] ${MSG.DOT}\n`)
    assertPassed("[`a(b)`](https://example.com/(x)) 를 본다.\n")
  })
  test("코드를 지운 자리에서 인라인 링크를 새로 만들지 않는다", () => {
    const done = read(["--text", "[「설정」 설계·구현]`예시`(https://example.com)"])
    assert.equal(done.code, 1)
    assert.equal(done.stdout, `(문자열)  실패 [QUOTE] ${MSG.QUOTE}\n(문자열)  실패 [DOT] ${MSG.DOT}\n`)
  })
  test("코드 안의 참조형 링크 후보를 지워 백틱 묶음을 합치지 않는다", () => {
    const done = read(["--text", "`[x][guide]` 「설정」 설계·구현 ``\n\n[guide]: https://example.com"])
    assert.equal(done.code, 1)
    assert.equal(done.stdout, `(문자열)  실패 [QUOTE] ${MSG.QUOTE}\n(문자열)  실패 [DOT] ${MSG.DOT}\n`)
  })
  test("이스케이프한 닫는 대괄호는 링크를 닫지 않는다", () => {
    const done = read(["--text", "[「설정」 설계·구현\\](https://example.com)"])
    assert.equal(done.code, 1)
    assert.equal(done.stdout, `(문자열)  실패 [QUOTE] ${MSG.QUOTE}\n(문자열)  실패 [DOT] ${MSG.DOT}\n`)
    assertPassed("[「설정」 \\] 설계·구현](https://example.com) 를 본다.\n")
  })
  test("주소와 제목 문법이 아닌 괄호는 링크로 지우지 않는다", () => {
    const done = read(["--text", "[「설정」 설계·구현](참고 자료)"])
    assert.equal(done.code, 1)
    assert.equal(done.stdout, `(문자열)  실패 [QUOTE] ${MSG.QUOTE}\n(문자열)  실패 [DOT] ${MSG.DOT}\n`)
    for (const link of ["[「설정」](https://example.com)", '[「설정」](<a b.md> "제목")', "[「설정」](docs/a.md (설명))", "[「설정」]()"])
      assert.equal(read(["--text", `${link} 를 본다.`]).code, 0, link)
  })
  test("주소 자리의 코드 스팬을 지워 빈 주소의 링크를 만들지 않는다", () => {
    const done = read(["--text", "[「설정」 설계·구현](`참고 자료`)"])
    assert.equal(done.code, 1)
    assert.equal(done.stdout, `(문자열)  실패 [QUOTE] ${MSG.QUOTE}\n(문자열)  실패 [DOT] ${MSG.DOT}\n`)
  })
  test("Setext 제목 밑줄에서 여러 줄 코드 스팬이 끊긴다", () => {
    const done = read(["--text", "예제 `코드\n---\n본문 「설정」 설계·구현\n` 이다."])
    assert.equal(done.code, 1)
    assert.equal(done.stdout, `(문자열)  실패 [QUOTE] ${MSG.QUOTE}\n(문자열)  실패 [DOT] ${MSG.DOT}\n`)
  })
  test("링크 앞의 여는 대괄호부터 링크로 묶지 않는다", () => {
    const done = read(["--text", "[「설정」 설계·구현 [안내](https://example.com)"])
    assert.equal(done.code, 1)
    assert.equal(done.stdout, `(문자열)  실패 [QUOTE] ${MSG.QUOTE}\n(문자열)  실패 [DOT] ${MSG.DOT}\n`)
  })
  test("링크 제목 안의 백틱이 있어도 제목 안의 <!-- 는 주석을 열지 않는다", () => {
    const done = read(["--text", '[안내](https://example.com "메모 ` <!--")\n\n본문 「설정」 설계·구현'])
    assert.equal(done.code, 1)
    assert.equal(done.stdout, `(문자열)  실패 [QUOTE] ${MSG.QUOTE}\n(문자열)  실패 [DOT] ${MSG.DOT}\n`)
  })
  test("괄호 짝이 맞지 않는 주소의 줄은 참조 정의가 아니다", () => {
    assert.equal(read(["--text", "[「설정」] 를 본다.\n\n[「설정」]: https://example.com/("]).code, 1)
    assert.equal(read(["--text", "[「설정」] 를 본다.\n\n[「설정」]: https://example.com/(a)"]).code, 0)
  })
  test("주석을 뺀 자리에서 인라인 링크를 새로 만들지 않는다", () => {
    const done = read(["--text", "[「설정」 설계·구현](주소 <!-- 메모 -->)"])
    assert.equal(done.code, 1)
    assert.equal(done.stdout, `(문자열)  실패 [QUOTE] ${MSG.QUOTE}\n(문자열)  실패 [DOT] ${MSG.DOT}\n`)
  })
  test("HTML 속성 안의 백틱은 본문의 백틱과 코드 스팬을 만들지 않는다", () => {
    const done = read(["--text", '<span title="`">설명</span> 본문 「설정」 설계·구현 `'])
    assert.equal(done.code, 1)
    assert.equal(done.stdout, `(문자열)  실패 [QUOTE] ${MSG.QUOTE}\n(문자열)  실패 [DOT] ${MSG.DOT}\n`)
  })
  test("이스케이프한 HTML 태그는 본문으로 검사한다", () => {
    const done = read(["--text", '\\<span title="「설정」 설계·구현">'])
    assert.equal(done.code, 1)
    assert.equal(done.stdout, `(문자열)  실패 [QUOTE] ${MSG.QUOTE}\n(문자열)  실패 [DOT] ${MSG.DOT}\n`)
  })
  test("HTML 블록 안의 정의 줄은 참조 정의가 아니다", () => {
    for (const block of ["<pre>\n\n[「설정」]: https://example.com\n</pre>", "<div>\n[「설정」]: https://example.com\n</div>"])
      assert.equal(read(["--text", `[「설정」] 를 본다.\n\n${block}`]).code, 1, block)
  })
  test("원시 HTML 블록 안의 <!-- 는 주석을 열지 않는다", () => {
    const done = read(["--text", '<script>\nconst x = "<!--";\n</script>\n\n본문 「설정」 설계·구현'])
    assert.equal(done.code, 1)
    assert.equal(done.stdout, `(문자열)  실패 [QUOTE] ${MSG.QUOTE}\n(문자열)  실패 [DOT] ${MSG.DOT}\n`)
  })
  test("링크 제목 안의 백틱은 본문의 백틱과 코드 스팬을 만들지 않는다", () => {
    const done = read(["--text", '[안내](https://example.com "메모 `") 본문 「설정」 설계·구현 `'])
    assert.equal(done.code, 1)
    assert.equal(done.stdout, `(문자열)  실패 [QUOTE] ${MSG.QUOTE}\n(문자열)  실패 [DOT] ${MSG.DOT}\n`)
  })
  test("참조형 링크를 지운 자리에서 인라인 링크를 새로 만들지 않는다", () => {
    const done = read(["--text", "[「설정」 설계·구현](주소 [x])\n\n[x]: https://example.com"])
    assert.equal(done.code, 1)
    assert.equal(done.stdout, `(문자열)  실패 [QUOTE] ${MSG.QUOTE}\n(문자열)  실패 [DOT] ${MSG.DOT}\n`)
  })
  test("HTML 블록 시작 줄에서 여러 줄 코드 스팬이 끊긴다", () => {
    const done = read(["--text", "예제 `코드\n<div>\n본문 「설정」 설계·구현\n` 이다.\n</div>"])
    assert.equal(done.code, 1)
    assert.equal(done.stdout, `(문자열)  실패 [QUOTE] ${MSG.QUOTE}\n(문자열)  실패 [DOT] ${MSG.DOT}\n`)
  })
  test("엠대시와 물결표 검사도 링크 제목의 백틱을 본문의 백틱과 짝짓지 않는다", () => {
    assert.ok(read(["--text", '[안내](https://example.com "메모 `") 본문 — 문제 `']).stdout.includes("실패 [DASH]"))
    assert.ok(read(["--text", '[안내](https://example.com "메모 `") 범위 3~5 와 7~9 `']).stdout.includes("실패 [TILDE]"))
  })
  test("자리 표시가 원문의 꺾쇠와 붙어 링크 주소를 만들지 않는다", () => {
    for (const text of ["[「설정」 설계·구현](`참고 자료`>)", "[「설정」 설계·구현](<!-- c -->>)"]) {
      const done = read(["--text", text])
      assert.equal(done.stdout, `(문자열)  실패 [QUOTE] ${MSG.QUOTE}\n(문자열)  실패 [DOT] ${MSG.DOT}\n`, text)
    }
  })
  test("코드 스팬을 품은 링크도 제목의 백틱을 본문과 짝짓지 않는다", () => {
    const done = read(["--text", '[안내 `코드`](https://example.com "메모 `") 본문 「설정」 설계·구현 `'])
    assert.equal(done.code, 1)
    assert.equal(done.stdout, `(문자열)  실패 [QUOTE] ${MSG.QUOTE}\n(문자열)  실패 [DOT] ${MSG.DOT}\n`)
  })
  test("여러 줄 HTML 속성 안의 <!-- 는 주석을 열지 않는다", () => {
    const done = read(["--text", '<span title="\n<!--\n">설명</span>\n\n본문 「설정」 설계·구현'])
    assert.equal(done.code, 1)
    assert.equal(done.stdout, `(문자열)  실패 [QUOTE] ${MSG.QUOTE}\n(문자열)  실패 [DOT] ${MSG.DOT}\n`)
    const after = read(["--text", '<span title="a\nb"> 「설정」'])
    assert.equal(after.stdout, `(문자열)  실패 [QUOTE] ${MSG.QUOTE}\n`)
  })
  test("자동 링크 안의 백틱은 본문의 백틱과 코드 스팬을 만들지 않는다", () => {
    const done = read(["--text", "예시 <https://example.com/`> 본문 「설정」 설계·구현 `"])
    assert.equal(done.code, 1)
    assert.equal(done.stdout, `(문자열)  실패 [QUOTE] ${MSG.QUOTE}\n(문자열)  실패 [DOT] ${MSG.DOT}\n`)
  })
  test("공백뿐인 참조 이름은 정의가 아니다", () => {
    const done = read(["--text", "[「설정」 설계·구현][ ]\n\n[ ]: https://example.com"])
    assert.equal(done.code, 1)
    assert.equal(done.stdout, `(문자열)  실패 [QUOTE] ${MSG.QUOTE}\n(문자열)  실패 [DOT] ${MSG.DOT}\n`)
  })
  test("링크 글의 짝 없는 백틱은 일반 문자라 링크를 그대로 지운다", () => {
    assert.equal(read(["--text", "[명령 ` 사용법 — 안내 「설정」](https://example.com)"]).code, 0)
  })
  test("제목 바로 뒤의 정의 줄은 참조 정의다", () => {
    assert.equal(read(["--text", "# 안내\n[guide]: https://example.com\n\n[「설정」 설계·구현][guide]"]).code, 0)
    assert.equal(read(["--text", "[「설정」] 를 본다.\n\n일반 본문이다.\n[「설정」]: https://example.com"]).code, 1)
  })
  test("글 안에서 닫힌 코드 스팬을 품은 참조형 링크도 지운다", () => {
    assert.equal(read(["--text", "[「설정」 `코드` 설계·구현][guide]\n\n[guide]: https://example.com"]).code, 0)
  })
  test("링크 글의 이스케이프한 백틱은 링크 경계 판정에서 세지 않는다", () => {
    assert.equal(read(["--text", "[명령 \\` 사용법 — 안내](https://example.com) 본문 `"]).code, 0)
  })
  test("링크 제목 안의 이스케이프한 따옴표를 받는다", () => {
    assert.equal(read(["--text", '[설정 — 안내](https://example.com "메모 \\"인용\\" 설명")']).code, 0)
  })
  test("링크 글 안의 이스케이프한 ]( 는 링크 글의 끝이 아니다", () => {
    assert.equal(read(["--text", "[명령 `a\\](b` — 안내](https://example.com)"]).code, 0)
  })
  test("주석이 아닌 --> 앞의 글자도 본다", () => {
    warned(["A 「x」 --> B"], "QUOTE")
    warned(["A 설계·구현 --> B"], "DOT")
  })
  test("에이전트가 읽는 지침 문서에서는 경고로 낮춘다", () => {
    const text = "본문 「설정」 과 설계·구현 이다.\n"
    for (const name of ["SKILL.md", "CLAUDE.md", "AGENTS.md", "references/a.md", "prompts/a.md", ".claude/a.md"]) {
      const path = write(join(tempDir(), name), text)
      const done = read([path])
      assert.equal(done.code, 0, name)
      assert.equal(done.stdout, `${path}:1  경고 [QUOTE] ${MSG.QUOTE}\n${path}:1  경고 [DOT] ${MSG.DOT}\n`, name)
    }
    for (const name of ["README.md", "docs/a.md", "skill.md"]) assert.equal(read([write(join(tempDir(), name), text)]).code, 1, name)
  })
  test("지침 폴더 안에서 상대 경로로 넘겨도 같은 판정이다", () => {
    const dir = join(tempDir(), "references")
    write(join(dir, "a.md"), "본문 「설정」 과 설계·구현 이다.\n")
    assert.equal(read(["a.md"], { cwd: dir }).code, 0)
    assert.equal(read([join("references", "a.md")], { cwd: join(dir, "..") }).code, 0)
  })
  test("에이전트 문서에서도 엠대시와 물결표는 실패다", () => {
    const done = read([write(join(tempDir(), "SKILL.md"), "고쳤다 — 빠졌다.\n")])
    assert.equal(done.code, 1)
  })
  test("frontmatter 의 기호는 건너뛴다", () => assertPassed("---\ndescription: 「설정」 → 설계·구현\n---\n\n본문이다.\n"))
  test("한 줄의 발견은 DASH, QUOTE, DOT 순서다", () => {
    const done = on("값 — 「c」 → 설계·구현.\n")
    assert.deepEqual(
      done.stdout
        .split("\n")
        .filter(Boolean)
        .map((row) => /\[(\w+)\]/.exec(row)?.[1]),
      ["DASH", "QUOTE", "DOT"],
    )
  })
  test("문자열 모드도 실패로 막는다", () => {
    const done = read(["--text", "feat: 「설정」 을 설계·구현 → 배포한다"])
    assert.equal(done.code, 1)
    assert.equal(done.stdout, `(문자열)  실패 [QUOTE] ${MSG.QUOTE}\n(문자열)  실패 [DOT] ${MSG.DOT}\n`)
  })
  test("엠대시 규칙은 그대로다: 목록과 표의 이름-설명 엠대시는 허용한다", () => {
    assertPassed("- 항목 — 설명\n\n| 이름 — 설명 | 값 |\n")
    assertCaught("검사기를 고쳤다 — 빠져 있었다.\n", "DASH")
  })
})

describe("PARA, CELL", () => {
  const long = (limit: number) => "긴 글이 이어진다. ".repeat(Math.ceil(limit / 11) + 1).trim()
  const PARA = long(300)
  const CELL = long(150)
  const row = (cell: string) => `| 이름 | 설명 |\n| --- | --- |\n| 값 | ${cell} |\n`

  test("빈 줄 없이 이어진 긴 문단은 첫 줄 번호로 경고하고 실패로 세지 않는다", () => {
    const done = on(`# 제목\n\n${PARA.replaceAll(". ", ".\n")}\n`)
    assert.equal(done.code, 0)
    assert.equal(done.stdout, `${done.path}:3  경고 [PARA] 붙어 보이는 문단이 ${PARA.length}자다(기준 300자): 두세 문장마다 빈 줄로 나누거나 목록으로 쓴다\n`)
  })
  test("긴 표 칸은 몇 번째 칸인지와 함께 경고한다", () => {
    const done = on(row(CELL))
    assert.equal(done.code, 0)
    assert.equal(done.stdout, `${done.path}:3  경고 [CELL] 2번째 표 칸이 ${CELL.length}자다(기준 150자): 한두 문장으로 줄이고 나머지는 표 밖의 문단이나 목록으로 뺀다\n`)
  })
  test("목록 항목, 인용, 목록 안에 들여쓴 문단도 본다", () => {
    for (const text of [`- ${PARA}\n`, `1. ${PARA}\n`, `> ${PARA}\n`, `- 항목\n\n    ${PARA}\n`]) assertCaught(text, "PARA")
  })
  test("코드 스팬과 링크의 글은 보이는 글자라 센다", () => {
    assertCaught(`\`${"a".repeat(301)}\` 다.\n`, "PARA")
    assertCaught(`[${"가".repeat(301)}](a.md)\n`, "PARA")
  })
  test("기준과 같은 길이는 잡지 않는다", () => {
    assertPassed(`${"가".repeat(300)}\n`)
    assertPassed(row("가".repeat(150)))
    assertCaught(`${"가".repeat(301)}\n`, "PARA")
    assertCaught(row("가".repeat(151)), "CELL")
  })
  test("빈 줄, 목록 표시, 제목, 표, 코드 블록이 문단을 나눈다", () => {
    const half = "가".repeat(200)
    for (const between of ["\n\n", "\n- ", "\n## 제목\n", "\n| 칸 |\n", "\n```\n코드\n```\n", "\n<!-- 메모 -->\n"]) assertPassed(`${half}${between}${half}\n`)
  })
  test("코드 블록, 머리말, 주석, 링크 주소와 강조 표시는 세지 않는다", () => {
    const words = "a ".repeat(200)
    for (const text of [
      `\`\`\`\n${words}\n\`\`\`\n`,
      `    ${words}\n`,
      `---\ndescription: ${words}\n---\n`,
      `<!-- ${words} -->\n`,
      `본문이다. <!-- ${words}\n${words} --> 끝이다.\n`,
      `[문서](https://example.com/${"a".repeat(400)}) 를 본다.\n`,
      `[문서][a] 를 본다.\n\n[a]: https://example.com/${"a".repeat(400)}\n`,
      `주소는 https://example.com/${"a".repeat(400)} 다.\n`,
      `${"**가**".repeat(100)}\n`,
      row(`[문서](https://example.com/${"a".repeat(400)}) <!-- ${words} -->`),
    ])
      assertPassed(text)
  })
  test("코드 스팬 안의 주석 시작 표시와 세로줄은 뒤의 글을 가리지 않는다", () => {
    assertCaught(`\`<!--\` 를 쓴다.\n\n${PARA}\n`, "PARA")
    assertPassed(row(`\`a|b\` ${"가".repeat(140)}`))
  })
})

describe("제안", () => {
  const all = (text: string, name = "a.md") => {
    const path = write(join(tempDir(), name), text)
    return { path, ...readAll([path]) }
  }

  test("낫표 실패 아래에 따옴표로 바꾼 줄을 붙이고 종료 코드는 그대로다", () => {
    const done = all("제목\n\n「설정」 을 먼저 본다.\n")
    assert.equal(done.code, 1)
    assert.equal(done.stdout, `${done.path}:3  실패 [QUOTE] ${MSG.QUOTE}\n${done.path}:3  제안 [QUOTE] 고쳐 쓴 줄: "설정" 을 먼저 본다.\n`)
  })
  test("겹낫표, 목록, 표 행도 같은 줄 모양으로 고쳐 쓴다", () => {
    const done = all("- 『문서』 를 본다.\n\n| 이름 | 「값」 |\n")
    const rows = done.stdout.split("\n").filter((row) => row.includes("제안"))
    assert.deepEqual(rows, [`${done.path}:1  제안 [QUOTE] 고쳐 쓴 줄: - "문서" 를 본다.`, `${done.path}:3  제안 [QUOTE] 고쳐 쓴 줄: | 이름 | "값" |`])
  })
  test("코드 스팬, 링크 주소, URL, 파일 경로 안의 기호는 고쳐 쓴 줄에서도 그대로 둔다", () => {
    const done = all("「설정」 과 `「코드」` 와 [링크](https://x.y/「z」) 와 https://a.b/「c」 와 docs/「d」/e.md 를 본다.\n")
    assert.ok(done.stdout.includes('제안 [QUOTE] 고쳐 쓴 줄: "설정" 과 `「코드」` 와 [링크](https://x.y/「z」) 와 https://a.b/「c」 와 docs/「d」/e.md 를 본다.'), done.stdout)
  })
  test("가운뎃점은 쉼표로 바꾼 예를 내고 둘레 공백을 정리한다", () => {
    const done = all("설계·구현 ∙ 검증‧배포를 한다.\n")
    assert.equal(done.code, 1)
    assert.equal(done.stdout, `${done.path}:1  실패 [DOT] ${MSG.DOT}\n${done.path}:1  제안 [DOT] 쉼표로 바꾼 예, "와/과" 나 목록이 맞으면 그쪽으로 고친다: 설계, 구현, 검증, 배포를 한다.\n`)
  })
  test("양옆이 숫자인 가운뎃점은 바꾸지 않고 둔 개수를 알린다", () => {
    const mixed = all("설계·구현은 11·30 까지다.\n")
    assert.ok(
      mixed.stdout.includes('제안 [DOT] 쉼표로 바꾼 예, "와/과" 나 목록이 맞으면 그쪽으로 고친다 (숫자 사이 가운뎃점 1개는 두었다. 날짜면 "11월 30일" 처럼 풀어 쓴다): 설계, 구현은 11·30 까지다.'),
      mixed.stdout,
    )
    const digits = all("마감은 11 · 30 이다.\n")
    assert.ok(digits.stdout.includes(`${digits.path}:1  제안 [DOT] 숫자 사이 가운뎃점이다. 날짜면 "11월 30일" 처럼, 아니면 쉼표나 "와/과" 로 풀어 쓴다`), digits.stdout)
  })
  test("한 줄에 둘 다 있으면 가운뎃점 예시에 낫표도 고친 줄을 보인다", () => {
    const done = all("「설정」 과 설계·구현.\n")
    const rows = done.stdout.split("\n").filter((row) => row.includes("제안"))
    assert.deepEqual(rows, [
      `${done.path}:1  제안 [QUOTE] 고쳐 쓴 줄: "설정" 과 설계·구현.`,
      `${done.path}:1  제안 [DOT] 쉼표로 바꾼 예, "와/과" 나 목록이 맞으면 그쪽으로 고친다: "설정" 과 설계, 구현.`,
    ])
  })
  test("경고로 낮춘 지침 문서와 걸리지 않은 줄에는 제안이 없다", () => {
    const agent = all("「설정」 과 설계·구현.\n", "SKILL.md")
    assert.equal(agent.code, 0)
    assert.ok(!agent.stdout.includes("제안"), agent.stdout)
    const clean = all('"설정" 과 `「코드」` 를 본다.\n')
    assert.deepEqual([clean.code, clean.stdout], [0, ""])
  })
  test("문자열 모드도 제안을 붙인다", () => {
    const done = readAll(["--text", "「제목」 고침"])
    assert.equal(done.code, 1)
    assert.equal(done.stdout, `(문자열)  실패 [QUOTE] ${MSG.QUOTE}\n(문자열)  제안 [QUOTE] 고쳐 쓴 줄: "제목" 고침\n`)
  })
  test("훅 모드도 실패 줄 아래 제안을 붙인다", () => {
    const path = write(join(tempDir(), "a.md"), "「설정」 을 본다.\n")
    const done = readAll(["--hook"], { input: JSON.stringify({ tool_input: { file_path: path } }) })
    const rows = JSON.parse(done.stdout).hookSpecificOutput.additionalContext.split("\n").slice(1)
    assert.deepEqual(rows, [`${path}:1  실패 [QUOTE] ${MSG.QUOTE}`, `${path}:1  제안 [QUOTE] 고쳐 쓴 줄: "설정" 을 본다.`])
  })
})

describe("제외 대상", () => {
  test("코드 블록과 코드 스팬은 건너뛴다", () => {
    assertPassed("```\nvalue = f(g(x))\n```\n")
    assertPassed("`f(g(x))` 를 부른다.\n")
  })
  test("frontmatter 는 건너뛴다", () => {
    assertPassed("---\ndescription: 예시 (트리거 (하나) — 둘) §1\n---\n\n본문이다.\n")
  })
  test("닫지 않은 frontmatter 는 끝까지 건너뛴다", () => assertPassed("---\n값 (a (b)) — c\n"))
  test("첫 줄이 아닌 --- 는 frontmatter 가 아니다", () => assertCaught("본문이다.\n---\n값 (a (b)).\n---\n", "NEST"))
  test("들여쓰고 공백이 붙은 코드 펜스도 토글한다", () => assertPassed("- 목록\n\n  ```\n  값 (a (b)) — c\n  ```\n"))
  test("코드 블록이 끝난 뒤와 한 줄 안에서 닫힌 세 백틱 뒤의 본문은 검사한다", () => {
    for (const before of [
      "```npm ci``` 로 설치한다.\n\n",
      "````md\n```sh\n````\n\n",
      "```md\n```js\nx\n```\n\n",
      "~~~md\n```sh\n~~~\n\n",
      "- ```\n  code\n  ```\n\n",
      "- ```\n  code\n\n",
      "> ```\n> code\n\n",
      "~~~md\n닫지 않은 펜스\n\n",
    ])
      assertCaught(`${before}본문 「설정」 이다.\n`, "QUOTE")
  })
  test("긴 펜스, 물결표 펜스, 인용과 목록 항목에서 연 펜스 안은 건너뛴다", () => {
    for (const text of ["````md\n```sh\n「설정」 — a\n```\n````\n", "~~~text\n「설정」 — a\n~~~\n", "> ```\n> 「설정」 — a\n> ```\n", "- ```\n  「설정」\n  ```\n"]) assertPassed(text)
  })
  test("BOM 이 앞에 와도 frontmatter 로 읽고 그 뒤 본문은 검사한다", () => {
    assertPassed("\ufeff---\nx (a (b)).\n---\n")
    assertCaught("\ufeff---\nx: y\n---\n본문 (a (b)).\n", "NEST")
  })
})

describe("줄 나누기", () => {
  test("CR 과 CRLF 는 줄 하나로 센다", () => {
    const done = on("문제 없다.\r\n값 (a (b)).\r셋째.\r\n")
    assert.equal(done.stdout, `${done.path}:2  경고 [NEST] ${MSG.NEST}\n`)
  })
  test("줄 경계는 Python 과 같다: FF, VT, FS, NEL, U+2028", () => {
    for (const sep of ["\f", "\v", "\x1c", "\x85", "\u2028"]) {
      const done = on(`문제 없다.${sep}값 (a (b)).\n`)
      assert.equal(done.stdout, `${done.path}:2  경고 [NEST] ${MSG.NEST}\n`, JSON.stringify(sep))
    }
  })
  test("줄 앞뒤의 공백은 Python 의 공백 정의로 지운다: 0xa0 과 0x85 가 아닌 NBSP", () => {
    // 줄 머리의 NBSP 는 strip 이 지우므로 빈 줄이 되어 단락을 끊는다
    assertPassed("범위는 3~5 다.\n\xa0\n다른 것은 7~9 다.\n")
  })
})

describe("문자열 모드", () => {
  test("엠대시를 실패로 알리고 1 로 끝난다", () => {
    const done = read(["--text", "검사기를 고쳤다 — 제목이 빠져 있었다"])
    assert.deepEqual([done.code, done.stdout], [1, `(문자열)  실패 [DASH] ${MSG.DASH}\n`])
  })
  test("깨끗한 문자열은 출력이 없다", () => {
    assert.deepEqual(Object.values(read(["--text", "fix(korean-check): 제목을 검사 대상에 넣는다"])).slice(0, 2), [0, ""])
  })
  test("여러 인자는 공백으로 이어 한 문자열로 본다", () => {
    const done = read(["--text", "값을", "(a (b))", "쓴다"])
    assert.equal(done.stdout, `(문자열)  경고 [NEST] ${MSG.NEST}\n`)
  })
  test("인자가 없거나 빈 문자열이면 경고가 없다", () => {
    assert.deepEqual(read(["--text"]).stdout, "")
    assert.deepEqual(read(["--text", ""]).code, 0)
  })
  test("옵션처럼 보이는 글도 문자열로 본다", () => assert.equal(read(["--text", "--bogus 값 (a (b))"]).stdout, `(문자열)  경고 [NEST] ${MSG.NEST}\n`))
  test("문자열의 물결표 오류는 1 로 끝난다", () => {
    const done = read(["--text", "3~5 와 7~9"])
    assert.equal(done.code, 1)
    assert.equal(done.stdout, `(문자열)  실패 [TILDE] ${MSG.TILDE}${MSG.TILDE_RANGES("3\\~5, 7\\~9")}\n`)
  })
})

describe("여러 파일과 종료 코드", () => {
  test("인자가 없으면 사용법과 2 다", () => {
    const done = read([])
    assert.equal(done.code, 2)
    assert.ok(done.stderr.includes("사용법"))
  })
  test("다루지 않는 옵션은 2 다", () => {
    const path = write(join(tempDir(), "a.md"), "문제가 없는 문장이다.\n")
    for (const args of [["--bogus", path], [path, "--hook"], ["-"], ["--"]]) {
      const done = read(args)
      assert.equal(done.code, 2, args.join(" "))
      assert.ok(done.stderr.includes("다루지 않는 옵션이다"), done.stderr)
    }
  })
  test("없는 경로는 2 이고 앞 파일의 경고는 그대로 낸다", () => {
    const dir = tempDir()
    const gone = read([join(dir, "없다.md")])
    assert.equal(gone.code, 2)
    assert.ok(gone.stderr.includes("파일이 없다"))
    const both = read([write(join(dir, "a.md"), "제목 — 설명\n"), join(dir, "없다.md")])
    assert.equal(both.code, 2)
    assert.ok(both.stdout.includes("[DASH]"))
  })
  test("디렉터리를 넘기면 파일이 없다는 2 다", () => assert.equal(read([tempDir()]).code, 2))
  test("여러 파일은 넘긴 순서대로 낸다", () => {
    const dir = tempDir()
    const a = write(join(dir, "a.md"), "값 (a (b)).\n")
    const b = write(join(dir, "b.md"), "자세한 것은 §3 에 있다.\n")
    const done = read([b, a])
    assert.deepEqual(done.stdout.split("\n").filter(Boolean), [`${b}:1  경고 [SECT] ${MSG.SECT}`, `${a}:1  경고 [NEST] ${MSG.NEST}`])
  })
  test("한 줄의 발견은 NEST, SECT, DASH 순서다", () => {
    const done = on("값 (a (b)) §1 — c.\n")
    assert.deepEqual(
      done.stdout
        .split("\n")
        .filter(Boolean)
        .map((row) => /\[(\w+)\]/.exec(row)?.[1]),
      ["NEST", "SECT", "DASH"],
    )
  })
  test("확장자와 상관없이 직접 넘긴 파일을 검사한다", () => assert.ok(on("값 (a (b)).\n", "a.txt").stdout.includes("[NEST]")))
})

describe("훅 모드", () => {
  const hook = (payload: unknown) => read(["--hook"], { input: typeof payload === "string" ? payload : JSON.stringify(payload) })
  const intro = "방금 편집한 파일에서 가독성 문제를 발견했다. 실패 항목은 고치고, 경고는 문맥을 보고 판단한다.\n"

  test("실패 항목이 있어도 0 이고 JSON 한 줄을 낸다", () => {
    const path = write(join(tempDir(), "a.md"), "고쳤다 — 빠져 있었다.\n")
    const done = hook({ tool_input: { file_path: path } })
    assert.equal(done.code, 0)
    const ctx = `${intro}${path}:1  실패 [DASH] ${MSG.DASH}`
    assert.equal(done.stdout, `{"hookSpecificOutput": {"hookEventName": "PostToolUse", "additionalContext": ${JSON.stringify(ctx)}}}\n`)
  })
  test("편집 후 훅은 TILDE 를 실패로 알리고 종료 코드는 0 이다", () => {
    const path = write(join(tempDir(), "a.md"), "범위 1~2 와 3~4 다.\n")
    const done = hook({ tool_input: { file_path: path } })
    assert.equal(done.code, 0)
    assert.ok(JSON.parse(done.stdout).hookSpecificOutput.additionalContext.includes(`실패 [TILDE] ${MSG.TILDE}`))
  })
  test("경고 여럿은 줄바꿈으로 잇는다", () => {
    const path = write(join(tempDir(), "a.md"), "값 (a (b)).\n\n§ 자세히.\n")
    const out = JSON.parse(hook({ tool_input: { file_path: path } }).stdout)
    assert.deepEqual(out.hookSpecificOutput.additionalContext.split("\n").slice(1), [`${path}:1  경고 [NEST] ${MSG.NEST}`, `${path}:3  경고 [SECT] ${MSG.SECT}`])
  })
  test("경로의 한글과 기호는 \\u 로 이스케이프하지 않는다", () => {
    const path = write(join(tempDir(), "“인용” ☃ 😀.md"), "고쳤다 — 빠졌다.\n")
    const done = hook({ tool_input: { file_path: path } })
    assert.ok(!done.stdout.includes("\\u") && done.stdout.includes("“인용” ☃ 😀.md"), done.stdout)
  })
  test("tool_response.filePath 도 읽고 tool_input 이 먼저다", () => {
    const dir = tempDir()
    const a = write(join(dir, "a.md"), "고쳤다 — 빠졌다.\n")
    const b = write(join(dir, "b.md"), "문제 없다.\n")
    assert.ok(hook({ tool_response: { filePath: a } }).stdout.includes("DASH"))
    assert.equal(hook({ tool_input: { file_path: b }, tool_response: { filePath: a } }).stdout, "")
  })
  test("깨끗한 파일과 .md 가 아닌 파일은 출력이 없다", () => {
    const dir = tempDir()
    for (const file_path of [write(join(dir, "a.md"), "문제가 없는 문장이다.\n"), write(join(dir, "a.txt"), "고쳤다 — 빠졌다.\n")]) {
      const done = hook({ tool_input: { file_path } })
      assert.deepEqual([done.code, done.stdout], [0, ""], file_path)
    }
  })
  test("깨진 입력과 맞지 않는 모양은 0 이고 출력이 없다", () => {
    for (const payload of ["", "{", "{}", '{"tool_input": {}}', '{"tool_input": {"file_path": ""}}']) {
      const done = hook(payload)
      assert.deepEqual([done.code, done.stdout], [0, ""], payload)
    }
  })
  test("없는 .md 는 0 이고 stdout 이 없다", () => {
    const done = hook({ tool_input: { file_path: join(tempDir(), "없다.md") } })
    assert.deepEqual([done.code, done.stdout], [0, ""])
  })
})

describe("링크로 부르기", () => {
  // 사용자 훅이 ~/.claude/scripts/check-readability.ts 링크로 --hook 을 부른다
  const link = () => {
    const path = join(tempDir(), "check-readability.ts")
    symlinkSync(realpathSync(join(SCRIPTS_DIR, "check-readability.ts")), path)
    return path
  }
  test("일반 모드의 stdout 과 종료 코드가 같다", () => {
    const path = write(join(tempDir(), "a.md"), "고쳤다 — 빠졌다.\n\n값 (a (b)).\n")
    const direct = read([path])
    const viaLink = run([process.execPath, link(), path])
    assert.deepEqual([viaLink.code, viaLink.stdout], [direct.code, direct.stdout])
  })
  test("훅 모드는 경고를 additionalContext 에 담고 경고가 없으면 출력이 없다", () => {
    const dir = tempDir()
    const bad = write(join(dir, "a.md"), "고쳤다 — 빠졌다.\n")
    const good = write(join(dir, "b.md"), "문제 없다.\n")
    const call = (file_path: string) => run([process.execPath, link(), "--hook"], { input: JSON.stringify({ tool_input: { file_path } }) })
    const hit = call(bad)
    assert.equal(hit.code, 0)
    assert.ok(JSON.parse(hit.stdout).hookSpecificOutput.additionalContext.includes(`${bad}:1  실패 [DASH]`))
    assert.deepEqual([call(good).code, call(good).stdout], [0, ""])
  })
})
