// 미리보기 생성기가 공유하는 출력 파일 처리와 HTML 이스케이프.
//
// 생성기가 실패했을 때 이전 미리보기가 남아 새 본문으로 오인되지 않게 한다.
// 호출하는 쪽이 `rm -f` 로 미리 지우지 않아도 되도록 생성기가 직접 처리한다.

import { renameSync, statSync, unlinkSync, writeFileSync } from "node:fs"
import { basename, dirname, join } from "node:path"

function unlinkIfExists(path: string): void {
  try {
    unlinkSync(path)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error
  }
}

// 출력 경로가 본문 파일과 같은지 본다. 같으면 clearOutput 이 본문을 지운다. 심볼릭 링크와 다르게 적은 경로도 같은 파일로 본다
export function isSameFile(out: string, mdFile: string): boolean {
  if (mdFile === "-") return false
  const a = statSync(out, { throwIfNoEntry: false })
  const b = statSync(mdFile, { throwIfNoEntry: false })
  return a !== undefined && b !== undefined && a.dev === b.dev && a.ino === b.ino
}

// 시작할 때 이전 산출물을 지운다. 이후 어느 단계에서 실패해도 낡은 파일이 남지 않는다
export function clearOutput(out: string): void {
  unlinkIfExists(out)
}

// 같은 폴더의 임시 파일에 쓴 뒤 이름을 바꿔 덮어쓴다. 쓰다 실패해도 반쪽 파일이 남지 않는다
export function writeOutput(out: string, text: string): void {
  const tmp = join(dirname(out), `.${basename(out)}.tmp-${process.pid}`)
  try {
    writeFileSync(tmp, text, "utf8")
    renameSync(tmp, out)
  } finally {
    unlinkIfExists(tmp)
  }
}

// 본문은 템플릿의 <script> 블록에 그대로 들어간다. 그 블록을 일찍 끝내거나 끝나지 않게 하는 글자를 찾고, 없으면 null 이다.
// 브라우저는 닫는 태그의 대소문자를 가리지 않고 이름 뒤의 공백, `/`, `>` 를 모두 받는다.
// 닫지 않은 `<!--` 뒤에 `<script` 가 있으면 템플릿의 `</script>` 가 블록을 닫지 못한다
export function scriptBreak(md: string): string | null {
  if (/<\/script[\s/>]/i.test(`${md}\n`)) return "'</script>'"
  const open = md.replace(/<!--(?:-*>|[^]*?-->)/g, "")
  return /<!--[^]*?<script[\s/>]/i.test(`${open}\n`) ? "닫지 않은 '<!--' 와 '<script>'" : null
}

// Python 의 html.escape(text, quote=True) 와 같은 치환이다.
// 한 글자씩 한 번에 바꾼다. 바꾼 결과에 `&` 가 있어도 다시 치환하지 않는다.
const HTML_ESCAPE: Record<string, string> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&#x27;",
}

export function escapeHtml(text: string): string {
  let out = ""
  for (const ch of text) out += HTML_ESCAPE[ch] ?? ch
  return out
}
