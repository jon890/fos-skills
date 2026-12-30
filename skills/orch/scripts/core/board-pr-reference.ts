export type PrReference = { number: string; repo?: string; host?: string }
export type PrRepository = { host: string; repo: string }
export type ScopedPr = PrRepository & { number: string }

const slug = String.raw`[\w.-]+/[\w.-]+`
const host = String.raw`[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?`
const number = String.raw`[1-9]\d*`
const address = String.raw`https?://(${host})/(${slug})/pull/(${number})(?:/(?:files|commits|checks|changes))?/?(?:[?#][^\s<>()\[\]\x60"']+)?`
const short = String.raw`(?:(${host})/)?(${slug})#(${number})`
const token = String.raw`(?:${address}|${short}|#(${number}))`
const references = new RegExp(String.raw`(?<![\w./#@:-])(?:${address}|${short}|(?:PR|issue)?#(${number}))(?![\w/#?&=-])`, "gi")
const wait = new RegExp(String.raw`^(?:PR\s+)?${token}\s+(?:머지|merge)$`, "i")

function fromMatch(match: RegExpMatchArray): PrReference {
  const [, urlHost, urlRepo, urlNumber, shortHost, shortRepo, shortNumber, bareNumber] = match
  const server = (urlHost ?? shortHost)?.toLowerCase()
  return {
    number: urlNumber ?? shortNumber ?? bareNumber,
    ...(urlRepo || shortRepo ? { repo: (urlRepo ?? shortRepo).toLowerCase() } : {}),
    ...(server ? { host: server.endsWith(".github.com") ? "github.com" : server } : {}),
  }
}

export function mergeWaitReference(condition: string | null): PrReference | null {
  const match = wait.exec(condition ?? "")
  return match ? fromMatch(match) : null
}

export function prReferences(text: string): PrReference[] {
  return [
    ...new Map(
      [...text.matchAll(references)].map((match) => {
        const ref = fromMatch(match)
        return [`${ref.host ?? ""}/${ref.repo ?? ""}#${ref.number}`, ref] as const
      }),
    ).values(),
  ]
}

export function mergeTaskReference(task: string): PrReference | null {
  const tail = /\s*(?:[을를]\s*)?(?:머지(?:한다|하기)?|merge)\.?$/i
  const head = /^(?:PR\s+)?(?:머지|merge)\s+/i
  if (tail.test(task)) {
    const text = task.replace(tail, "")
    const match = [...text.matchAll(references)].at(-1)
    return match && match.index! + match[0].length === text.length ? fromMatch(match) : null
  }
  return head.test(task) ? mergeWaitReference(task.replace(head, "") + " merge") : null
}

export function prRepositoryKey(repo: PrRepository): string {
  return `${repo.host.toLowerCase()}/${repo.repo.toLowerCase()}`
}

export function scopedPrKey(pr: ScopedPr): string {
  return `${prRepositoryKey(pr)}#${pr.number}`
}
