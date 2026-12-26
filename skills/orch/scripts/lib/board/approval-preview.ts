// 승인 카드의 Markdown 미리보기를 읽기 좋은 HTML 로 바꾼다. 사용처: board/board-approval.ts.
// 렌더러는 새로 만들지 않고 content-preview 의 GitHub 미리보기 틀(marked.js)에 원문을 넣는다. 그 틀은 lib/board/preview-generators.ts 가 찾는다.
// 생성기 CLI 를 부르지 않는다. 생성기는 게시 글의 표기 검사를 함께 돌려, 표기가 걸리는 스펙이 카드에서 원문으로 남는다.
// 승인하는 사람은 원문의 모든 글을 봐야 하고, 스펙은 worker 도 쓰므로 틀과 다르게 둔다(틀 파일은 바꾸지 않고 만든 HTML 에만 넣는다).
//   본문은 textarea 에 이스케이프해 넣는다(</script>, <!-- 에도 깨지지 않는다)
//   raw HTML, 참조 정의 줄, 막은 링크와 이미지는 원문 글자로 보인다. 주소는 http, https, mailto, 상대 경로, # 만 연다
//   mermaid 그림 아래에는 원문 코드를 펼쳐 둔다. `%%` 주석이나 style 로 감춘 라벨처럼 그림에 보이지 않는 글이 있다. 그림은 틀의 스크립트가 브라우저에서 그린다
//   CSP 는 틀과 여기서 넣은 스크립트만 해시로 허용해 인라인 이벤트와 javascript: 주소를 막는다
import { createHash } from "node:crypto"
import { readFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { findPreviewGenerators } from "./preview-generators.ts"

// 원문을 연결한 채 올렸다는 줄의 머리. 스펙 카드 훅이 이 줄을 사용자에게 보인다
export const PREVIEW_RAW = "미리보기를 HTML 로 만들지 못해 원문을 연결했다"
// 본문 문서를 카드에 담지 못했다는 줄의 머리. 같은 훅이 이 줄도 보인다
export const BODY_SKIPPED = "본문 후보를 복사하지 않았다"
const MAX_BYTES = 1024 * 1024
const SOURCE_SLOT = '<script type="text/markdown" id="src">{{MD_BODY}}</script>'
// 머리에 모양을 적지 않은 그림은 손그림으로 그리고(사용자의 다이어그램 규칙) 그림 아래에 원문을 펼쳐 둔다. 틀의 mermaid 스크립트가 읽는다
const MERMAID_SLOT = '<template id="mermaid-script">'
const MERMAID_OPTIONS = '<template id="mermaid-script" data-look="handDrawn" data-source="keep">'
// 틀의 렌더 스크립트보다 먼저 돈다. 그 스크립트는 id="src" 의 textContent 를 marked 로 그린다.
// marked 를 내려받지 못하면 틀이 원문을 글자로 넣으므로 줄바꿈만 살린다.
// walkTokens 의 escaped: marked 는 닫지 않은 <code>, <script> 뒤의 글을 이스케이프하지 않아 그 뒤의 <이름> 이 사라진다.
// def: 참조 정의 줄을 정의로 읽지 않아 그 줄이 글자로 남는다
const PAGE_RULES = String.raw`<script>
  (function () {
    if (!window.marked) {
      document.getElementById("content").style.whiteSpace = "pre-wrap"
      return
    }
    var shown = function (text) {
      return String(text).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;")
    }
    // &amp; 와 숫자 문자 참조만 푼다. 푼 값을 검사하고 다시 이스케이프하므로 남은 참조는 글자 그대로다
    var decoded = function (text) {
      return String(text).replace(/&(?:amp|#(\d+)|#[xX]([0-9a-fA-F]+));/g, function (ref, dec, hex) {
        var code = dec ? Number(dec) : hex ? parseInt(hex, 16) : 38
        return code <= 0x10ffff ? String.fromCodePoint(code) : ref
      })
    }
    // 스킴 자리에 ':' 나 이름 문자 참조(&colon; 등)가 있으면 http, https, mailto 만 연다
    var allowed = function (url) {
      var bare = url.replace(/[\u0000-\u0020]/g, "")
      return /^(https?|mailto):/i.test(bare) || !/:|&[a-z][a-z0-9]*;/i.test(bare.split(/[\/?#]/)[0])
    }
    var asWritten = function (raw) {
      return '<pre style="white-space:pre-wrap;overflow-wrap:anywhere">' + shown(raw) + "</pre>"
    }
    // marked 는 머리글보다 많은 칸을 버린다(인라인 코드 안의 | 도 칸을 나눈다). 칸은 marked 처럼 이스케이프하지 않은 | 로 센다
    var cellCount = function (line) {
      var cells = line.trim().replace(/\\[\s\S]/g, "x").split("|")
      if (!cells[0].trim()) cells.shift()
      if (cells.length && !cells[cells.length - 1].trim()) cells.pop()
      return cells.length
    }
    var titled = function (token) {
      return token.title ? ' title="' + shown(decoded(token.title)) + '"' : ""
    }
    marked.use({
      tokenizer: {
        def: function () {},
        // ~~ 만 취소선으로 읽는다. 하나짜리는 REQ1~REQ4 같은 범위다. false 는 marked 의 원래 읽기를 쓴다
        del: function (src) {
          return /^~~(?!~)/.test(src) ? false : undefined
        },
      },
      renderer: {
        html: function (token) {
          return token.block ? asWritten(token.text) : shown(token.text)
        },
        // false 는 marked 의 원래 모양으로 그린다
        table: function (token) {
          var over = token.raw.split("\n").some(function (line) {
            return cellCount(line) > token.header.length
          })
          return over ? asWritten(token.raw) : false
        },
        code: function (token) {
          return /\S\s+\S/.test(token.lang || "") ? asWritten(token.raw) : false
        },
        link: function (token) {
          var url = decoded(token.href)
          if (!allowed(url) || !token.text.trim()) return shown(token.raw)
          return '<a href="' + shown(url) + '"' + titled(token) + ">" + this.parser.parseInline(token.tokens) + "</a>"
        },
        image: function (token) {
          var url = decoded(token.href)
          if (!allowed(url)) return shown(token.raw)
          return '<img src="' + shown(url) + '" alt="' + shown(decoded(token.text)) + '"' + titled(token) + ">"
        },
      },
      walkTokens: function (token) {
        if (token.type === "text") token.escaped = false
      },
    })
  })()
</script>`

// 틀과 PAGE_RULES 의 스크립트만 허용한다. 본문을 넣기 전의 틀에서 만든다
function policy(frame: string): string {
  const inline = [...frame.matchAll(/<script>([\s\S]*?)<\/script>/g)].map(([, code]) => `'sha256-${createHash("sha256").update(code).digest("base64")}'`)
  const external = [...frame.matchAll(/<script src="([^"]+)"/g)].map(([, url]) => url)
  const rules = [
    "default-src 'none'",
    `script-src ${[...inline, ...external].join(" ")}`,
    "style-src 'unsafe-inline' https://cdnjs.cloudflare.com",
    "img-src 'self' file: data: https: http:",
    "base-uri 'none'",
    "form-action 'none'",
  ]
  return `<meta http-equiv="Content-Security-Policy" content="${rules.join("; ")}">`
}

export function isMarkdown(path: string): boolean {
  return /\.(md|markdown)$/i.test(path)
}

const escape = (text: string) => text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;")

function templateFile(): string {
  const found = findPreviewGenerators()
  if (!found) throw new Error("content-preview 의 미리보기 틀이 없다")
  return join(dirname(found.github), "template.html")
}

// 만들지 못하면 던진다. source 는 화면에 적는 원문 경로다
export function renderApprovalPreview(markdown: string, title: string, source: string, template = templateFile()): string {
  if (Buffer.byteLength(markdown) > MAX_BYTES) throw new Error("본문이 1MB 를 넘는다")
  // 브라우저는 줄바꿈을 LF 로 바꾼 스크립트를 해시한다. CRLF 틀이면 CSP 가 렌더 스크립트를 막으므로 먼저 맞춘다
  const frame = readFileSync(template, "utf8")
    .replace(/\r\n?/g, "\n")
    .replace(" — GitHub 미리보기", " — 승인 미리보기")
    .replace(/<div class="gh-note">[\s\S]*?<\/div>\n/, "")
  const charset = '<meta charset="utf-8">'
  if (!frame.includes(SOURCE_SLOT) || !frame.includes(charset)) throw new Error("미리보기 틀에 본문 자리가 없다")
  if (!frame.includes(MERMAID_SLOT)) throw new Error("미리보기 틀에 mermaid 자리가 없다")
  const values: Record<string, string> = { TITLE: escape(title), REPO: escape(source), TYPE_CLASS: "issue", TYPE_LABEL: "승인 미리보기", MD_BODY: escape(markdown) }
  // textarea 는 여는 태그 바로 뒤의 줄바꿈 하나를 버리므로 하나를 더 둔다
  const page = frame.replace(MERMAID_SLOT, MERMAID_OPTIONS).replace(SOURCE_SLOT, () => `<textarea id="src" hidden>\n{{MD_BODY}}</textarea>\n${PAGE_RULES}`)
  // 한 번에 바꾼다. 본문에 든 `{{...}}` 는 그대로 남는다
  return page.replace(charset, () => `${charset}\n${policy(page)}`).replace(/\{\{(TITLE|REPO|TYPE_CLASS|TYPE_LABEL|MD_BODY)\}\}/g, (_, name: string) => values[name])
}
