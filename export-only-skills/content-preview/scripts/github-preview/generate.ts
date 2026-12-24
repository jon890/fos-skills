#!/usr/bin/env node
// GitHub issue/PR 본문 미리보기 HTML 생성기.
//
// GitHub 은 본문을 GitHub Flavored Markdown 으로 렌더링한다. 같은 모양을 재현하기 위해
// github-markdown-css 와 marked.js 를
// 쓰는 템플릿에 markdown 을 흘려 넣어 등록 전 본문을 실제 화면과 비슷하게 검토한다.
//
// Dooray 미리보기(scripts/dooray-preview/) 와 같은 구조이고 viewer 엔진만 다르다.
//
// 사용 예:
//     node scripts/github-preview/generate.ts \
//         --type issue \
//         --repo "<owner>/<repo>" \
//         --title "<issue 또는 PR 제목>" \
//         --md-file "$PREVIEW_DIR/body.md" \
//         --out "$PREVIEW_DIR/preview.html"
//     node scripts/show-preview.ts "$PREVIEW_DIR/preview.html"
//
// 옵션: --type {issue,pr}(기본 issue), --repo, --title(필수), --md-file(필수, '-' 는 stdin), --out(필수)
// HTML 을 쓰기 전에 style-check.ts 와 같은 표기 검사를 본문에 돌린다. 검사를 끄는 옵션은 없다.
// 종료 코드:
//   0  성공
//   1  표기 검사 위반이거나 본문에 '</script>' 가 있거나 읽지 못함. 위반이면 걸린 줄을 stderr 에 내고 HTML 을 만들지 않는다
//   2  사용법 오류, 또는 표기 검사기가 돌지 못함. 검사기가 돌지 못하면 stderr 에 이유를 알리고 HTML 을 만들지 않는다
//
// 주의:
// - markdown 본문에 '</script>' 문자열이 있으면 안 된다 (text/markdown 블록이 깨진다).
// - CDN 로드라 오프라인에서는 스타일이 빠진 채 보인다.
// - GitHub 고유 자동링크(#번호)·@mention·:emoji: 코드는 marked.js 가 GitHub 처럼 변환하지
//   않는다 (유니코드 emoji 는 그대로 표시됨). 정확한 GFM 은 등록 후 GitHub 에서 확인.

import { createHash } from "node:crypto"
import { join } from "node:path"
import { parseCli, type Spec } from "../cli.ts"
import { isMain, readStdin, write } from "../io.ts"
import { pyReadText } from "../kit/py.ts"
import { clearOutput, escapeHtml, isSameFile, scriptBreak, writeOutput } from "../preview_output.ts"
import { gatePreviewBody } from "../style-check.ts"

const TEMPLATE = join(import.meta.dirname, "template.html")

const TYPE_MAP: Record<string, [string, string]> = {
  issue: ["issue", "Issue"],
  pr: ["pr", "Pull Request"],
}

const PROG = "generate.ts"
const USAGE = `usage: ${PROG} [-h] [--type {issue,pr}] [--repo REPO] --title TITLE
                   --md-file MD_FILE --out OUT
`
const SPEC: Spec = {
  prog: PROG,
  usage: USAGE,
  help: `${USAGE}
GitHub issue/PR 본문 미리보기 HTML 생성

options:
  -h, --help         show this help message and exit
  --type {issue,pr}  본문 종류
  --repo REPO        저장소 (예: <owner>/<repo>)
  --title TITLE      issue/PR 제목
  --md-file MD_FILE  본문 markdown 파일 경로 ('-' 는 stdin)
  --out OUT          출력 HTML 경로
`,
  options: {
    type: { type: "string", choices: ["issue", "pr"] },
    repo: { type: "string" },
    title: { type: "string", required: true },
    "md-file": { type: "string", required: true },
    out: { type: "string", required: true },
  },
}

// str.replace 처럼 모두 바꾼다. 바꿀 글자의 $& 같은 표기를 해석하지 않는다
const replaceAll = (text: string, from: string, to: string) => text.split(from).join(to)

const CHARSET = '<meta charset="utf-8">'

// 본문의 raw HTML 에 든 onerror 같은 스크립트와 javascript: 주소가 돌지 않게 틀의 스크립트만 허용한다. GitHub 도 이런 스크립트를 지운다.
// 틀 파일에 적지 않는 이유는 같은 틀을 쓰는 보드 승인 카드가 자기 스크립트와 CSP 를 따로 넣기 때문이다
export function withPolicy(frame: string): string {
  const inline = [...frame.matchAll(/<script>([\s\S]*?)<\/script>/g)].map(([, code]) => `'sha256-${createHash("sha256").update(code).digest("base64")}'`)
  const external = [...frame.matchAll(/<script src="([^"]+)"/g)].map(([, url]) => url)
  return frame.replace(CHARSET, () => `${CHARSET}\n<meta http-equiv="Content-Security-Policy" content="script-src ${[...inline, ...external].join(" ")}; object-src 'none'; base-uri 'none'">`)
}

export function main(argv: string[]): number {
  const parsed = parseCli(argv, SPEC)
  if ("exit" in parsed) return parsed.exit
  const args = parsed.values as { type?: string; repo?: string; title: string; "md-file": string; out: string }
  if (isSameFile(args.out, args["md-file"])) {
    write(2, `오류: --out 이 본문 파일과 같다. 본문을 덮지 않게 다른 경로를 준다: ${args.out}\n`)
    return 2
  }
  clearOutput(args.out)

  const md = args["md-file"] === "-" ? readStdin() : pyReadText(args["md-file"])

  const gated = gatePreviewBody(md, "github")
  if (gated.code !== 0) return gated.code

  const breaking = scriptBreak(md)
  if (breaking) {
    write(2, `오류: 본문에 ${breaking} 가 포함되어 미리보기가 깨진다. 본문을 수정하라.\n`)
    return 1
  }

  const [typeClass, typeLabel] = TYPE_MAP[args.type ?? "issue"]

  // 앞 단계가 넣은 글자도 뒤 단계가 다시 바꾼다(옛 구현의 연쇄 replace). 본문은 마지막에 넣어 표기가 그대로 남는다
  let out = withPolicy(pyReadText(TEMPLATE))
  out = replaceAll(out, "{{TITLE}}", escapeHtml(args.title))
  out = replaceAll(out, "{{REPO}}", escapeHtml(args.repo ?? ""))
  out = replaceAll(out, "{{TYPE_CLASS}}", typeClass)
  out = replaceAll(out, "{{TYPE_LABEL}}", typeLabel)
  out = replaceAll(out, "{{MD_BODY}}", md)
  writeOutput(args.out, out)
  write(1, `생성 완료: ${args.out}\n`)
  return 0
}

if (isMain(import.meta.url, import.meta.main)) process.exitCode = main(process.argv.slice(2))
