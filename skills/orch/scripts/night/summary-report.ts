import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { itemLine, SECTION_ORDER, SECTIONS, type NightRecord } from '../lib/night-log.ts'

const REPORT_DIR = new URL('../../../report/', import.meta.url)
const TITLE = '밤사이 기록 요약'

function escapeText(text: string): string {
  return text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
}

function render(records: NightRecord[]): string {
  const template = readFileSync(new URL('assets/template.html', REPORT_DIR), 'utf8')
  const head = template.match(/^[\s\S]*?<\/head>/)?.[0]
  const script = template.replace(/<!--[\s\S]*?-->/g, '').match(/<script>[\s\S]*?<\/script>/)?.[0]
  if (!head?.includes('<title>') || !script) throw new Error('보고서 틀의 머리나 스크립트를 찾지 못했다')

  const handled = records.flatMap((record) => record.handled)
  const merges = handled.filter(({ text }) => /머지\s*(?:완료|했다|됐다|됨)/u.test(text)).length
  const blockers = handled.filter(({ text }) => /막힘/u.test(text)).length
  const asks = records.reduce((count, record) => count + record.ask.length, 0)
  const details = records.map((record) => {
    const sections = SECTION_ORDER.map((section) => {
      const items = record[section].map((item) => `<li>${escapeText(itemLine(item))}</li>`).join('\n')
      return `<h4>${SECTIONS[section]}</h4>\n${items ? `<ul>\n${items}\n</ul>` : '<p>없음</p>'}`
    })
    return `<details><summary>${record.date}</summary><div class="body">\n${sections.join('\n')}\n</div></details>`
  })
  return `${head.replace(/<title>[^<]*<\/title>/, `<title>${TITLE}</title>`)}
<body>
<main>
<header class="top">
  <h1>${TITLE}</h1>
  <p class="lead">머지 완료 기록 ${merges}건, 막힘 기록 ${blockers}건, 아침에 물을 것 ${asks}건</p>
  <p class="note">머지와 막힘은 처리 기록의 글을 기준으로 센다. 질문은 보드에서 각각 확인할 수 있다.</p>
</header>
<section id="detail">
  <h2>날짜별 기록</h2>
  ${details.join('\n')}
</section>
<footer>원본은 밤사이 기록이다.</footer>
</main>
${script}
</body>
</html>
`
}

export function writeSummaryReport(file: string, records: NightRecord[]): void {
  const body = render(records)
  mkdirSync(dirname(file), { recursive: true })
  const temp = mkdtempSync(join(dirname(file), '.report-'))
  try {
    const draft = join(temp, basename(file))
    writeFileSync(draft, body)
    const checker = fileURLToPath(new URL('scripts/check-report.ts', REPORT_DIR))
    const result = spawnSync(process.execPath, [checker, draft], { encoding: 'utf8', timeout: 5000 })
    if (result.error) throw result.error
    if (result.status !== 0) {
      const finding = result.stdout.trim().split('\n')[0]?.replace(`${draft}:`, '').trim()
      throw new Error(finding || '보고서 구조 검사기를 실행하지 못했다')
    }
    renameSync(draft, file)
  } finally {
    rmSync(temp, { recursive: true, force: true })
  }
}
