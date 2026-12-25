// 승인 카드의 미리보기 옆에 있는 *.md 가 그 미리보기의 본문인지 가린다. 파일은 읽지 않고 이름과 글만 받는다. 사용처: lib/board/approvals.ts 의 keepPreview.
// 세션 임시 폴더에는 다른 일의 메모와 지시문이 함께 있어, 관계를 아는 것만 본문으로 본다. 기준 셋은 실제 사용에서 골랐다.
//   이름이 짝이다: preview.html 과 body.md(content-preview 스킬이 정한 이름), 확장자만 다른 이름. 번호나 작업 이름이 붙어도 같다(preview.2.html 과 body.2.md)
//   미리보기가 링크한다: 스펙 카드의 spec.md 가 여는 design.md. 글에 이름만 적힌 것은 관계로 보지 않는다
//   미리보기가 글을 담는다: content-preview 생성기는 --md-file 의 글을 HTML 의 script 블록에 그대로 넣는다. 본문 여럿을 이어 붙인 미리보기도 각 본문을 담는다
// 메신저 미리보기는 본문을 다른 꼴로 바꿔 넣고 원문을 남기지 않아 이름과 링크로만 안다.
import { extname, resolve } from "node:path"
import { isMarkdown } from "./approval-preview.ts"

const LINKS = [/\]\(\s*(?:<([^>\n]+)>|([^)\s]+))/g, /^ {0,3}\[[^\]\n]+\]:\s*(?:<([^>\n]+)>|(\S+))/gm, /\s(?:href|src)\s*=\s*(?:"([^"]+)"|'([^']+)')/gi]
// github-preview 틀의 id="src" 와 dooray-preview 틀의 id="md"
const SOURCE = /<script type="text\/(?:markdown|plain)" id="(?:src|md)">([\s\S]*?)<\/script>/

const lines = (text: string) => text.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n")

function pairNames(preview: string): Set<string> {
  const stem = preview.slice(0, preview.length - extname(preview).length)
  return new Set([`${stem}.md`, `${stem.replace("preview", "body")}.md`])
}

function linkedPaths(text: string, dir: string): Set<string> {
  const found = new Set<string>()
  for (const pattern of LINKS)
    for (const match of text.matchAll(pattern)) {
      const target = (match[1] ?? match[2]).replace(/[?#].*$/, "")
      if (!target) continue
      try {
        found.add(resolve(dir, decodeURIComponent(target)).normalize("NFC"))
      } catch {
        found.add(resolve(dir, target).normalize("NFC"))
      }
    }
  return found
}

export type BodyRelation = {
  // 이름이나 링크로 관계를 안다. 글을 읽지 않고 정한다
  named: (name: string) => boolean
  // 미리보기가 이 글을 줄 단위로 그대로 담는다
  embeds: (body: string) => boolean
}

export function bodyRelation(preview: { dir: string; name: string; text: string }): BodyRelation {
  const text = lines(preview.text)
  const pairs = pairNames(preview.name)
  const linked = linkedPaths(text, preview.dir)
  const source = isMarkdown(preview.name) ? text : (SOURCE.exec(text)?.[1] ?? "")
  const framed = `\n${source}\n`
  return {
    named: (name) => pairs.has(name) || linked.has(resolve(preview.dir, name).normalize("NFC")),
    embeds: (body) => {
      const own = lines(body).replace(/^\n+|\n+$/g, "")
      return own.trim() !== "" && framed.includes(`\n${own}\n`)
    },
  }
}
