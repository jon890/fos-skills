// 승인 카드의 Markdown 미리보기를 읽기 좋은 HTML 로 바꾼다. 사용처: board/board-approval.ts.
// 렌더러는 새로 만들지 않고 content-preview 의 GitHub 미리보기 틀(marked.js)에 원문을 넣는다. 그 틀은 lib/board/preview-generators.ts 가 찾는다.
// 생성기 CLI 를 부르지 않는다. 생성기는 게시 글의 표기 검사를 함께 돌려, 표기가 걸리는 스펙이 카드에서 원문으로 남는다.
// 승인하는 사람은 원문의 모든 글을 봐야 하므로 틀과 다르게 둔다. 본문은 textarea 에 이스케이프해 넣고(</script>, <!-- 에도 깨지지 않는다),
// 본문의 raw HTML 은 해석하지 않고 글자로 보인다.
import { readFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { findPreviewGenerators } from "./preview-generators.ts"

// 원문을 연결한 채 올렸다는 줄의 머리. 스펙 카드 훅이 이 줄을 사용자에게 보인다
export const PREVIEW_RAW = "미리보기를 HTML 로 만들지 못해 원문을 연결했다"
const MAX_BYTES = 1024 * 1024
const SOURCE_SLOT = '<script type="text/markdown" id="src">{{MD_BODY}}</script>'
// 틀의 렌더 스크립트보다 먼저 돈다. 그 스크립트는 id="src" 의 textContent 를 marked 로 그린다
const SHOW_RAW_HTML = `<script>
  if (window.marked) {
    var shown = function (text) { return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;") }
    marked.use({
      renderer: { html: function (token) { return shown(token.text) } },
      walkTokens: function (token) { if ((token.type === "link" || token.type === "image") && /^\\s*(javascript|data|vbscript):/i.test(token.href)) token.href = "" },
    })
  }
</script>`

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
  const frame = readFileSync(template, "utf8")
    .replace(" — GitHub 미리보기", " — 승인 미리보기")
    .replace(/<div class="gh-note">[\s\S]*?<\/div>\n/, "")
  if (!frame.includes(SOURCE_SLOT)) throw new Error("미리보기 틀에 본문 자리가 없다")
  const values: Record<string, string> = { TITLE: escape(title), REPO: escape(source), TYPE_CLASS: "issue", TYPE_LABEL: "승인 미리보기", MD_BODY: escape(markdown) }
  // 한 번에 바꾼다. 본문에 든 `{{...}}` 는 그대로 남는다
  // textarea 는 여는 태그 바로 뒤의 줄바꿈 하나를 버리므로 하나를 더 둔다
  return frame
    .replace(SOURCE_SLOT, () => `<textarea id="src" hidden>\n{{MD_BODY}}</textarea>\n${SHOW_RAW_HTML}`)
    .replace(/\{\{(TITLE|REPO|TYPE_CLASS|TYPE_LABEL|MD_BODY)\}\}/g, (_, name: string) => values[name])
}
