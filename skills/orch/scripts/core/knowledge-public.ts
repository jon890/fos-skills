// 공개 지식 문서(docs/knowledge/public/<주제 키>.md)의 꼴과 공개 가능 판정. 파일과 Git 을 열지 않는 순수 함수다.
// 근거는 docs/features/knowledge/knowledge-public-repo/design.md 의 「저장하는 데이터」 와 「첫 공개와 머지 검사」 다.
// 문서 읽기는 lib/records/knowledge-public-read.ts, 받는 쪽 처리는 lib/records/knowledge-public-review.ts 가 맡는다.
//
// 문서 꼴:
//     ---
//     주제: <주제>
//     마지막 확인: <YYYY-MM-DD>
//     ---
//     # <주제>
//
//     ## 작업 맥락
//     - <다음 작업에 필요한 사실>
//
//     ## 근거
//     - <근거 줄>
//
// 근거 줄(evidenceLine)은 세 가지다.
//     https://...  [설명]                  공식 공개 출처 링크. 경로의 공개 계정 이름은 허용한다
//     공개 화면 <YYYY-MM-DD>: <다시 해 보는 방법>  링크 없이 공개 화면에서 직접 확인한 기록
//     원본 문서: <경로>                       작업 대상 저장소 문서가 원본인 사실. 공개 문서에 옮기지 않고 그 문서로 안내한다
//
// 판정 결과에는 검출한 값을 담지 않는다. 정해진 사유 낱말만 돌려준다(스펙 REQ3).

import { deliveryBundleKey, parseBundleKey } from "./knowledge-bundle-key.ts"
import { createHash } from "node:crypto"
import { findSecret } from "./knowledge-secrets.ts"
import { normTopic } from "./topic.ts"

export const PUBLIC_LAYER = "공개"
export const PUBLIC_DIR = "docs/knowledge/public"
export const PAYLOAD_KIND = "orch-knowledge-public"
export const PAYLOAD_VERSION = 1
// 게시 모듈이 여는 브랜치의 접두. 머지 큐와 상주 루프의 자동 최신화가 이 접두로 공개 PR 을 알아본다
export const PUBLIC_BRANCH_PREFIX = "knowledge-public/"

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/
const KEY_RE = /^[a-z0-9가-힣][a-z0-9가-힣-]{0,79}$/

// Date 는 2026-02-30 을 3월 2일로 읽는다. 다시 적은 날짜가 같아야 있는 날짜다
export function isDate(value: string | null | undefined): value is string {
  if (typeof value !== "string" || !DATE_RE.test(value)) return false
  const time = Date.parse(`${value}T00:00:00Z`)
  return !Number.isNaN(time) && new Date(time).toISOString().startsWith(value)
}

export function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex")
}

// ── 전송 식별자 ──

export function publicDeliveryId(date: string, version: number | "chat"): string {
  return `knowledge-public-${date}-${version}`
}

export function isPublicDelivery(id: string | null | undefined): boolean {
  return deliveryBundleKey(id, "knowledge-public-") !== null
}

export function isPublicBranch(branch: string | null | undefined): boolean {
  return typeof branch === "string" && branch.startsWith(PUBLIC_BRANCH_PREFIX)
}

// ── 주제 키 ──

// 바꾸거나 빼도 같은 주제인 표기: 낱말을 나누는 기호와 괄호, 따옴표, 강조 표시, 줄임표, 폭 없는 빈칸, 문장 끝의 부호, 낱말 사이의 점(Node.js).
// 여기에 없는 기호(C++, C#, .NET 의 점)는 주제를 가른다
const NOTATION = /[\s\p{Cf}\p{Pd}\p{Ps}\p{Pe}\p{Pi}\p{Pf}_/·ㆍ・•*…‥|,:;，、：；"'`]+|[.!?。！？]+(?![a-z0-9가-힣])|(?<=[a-z0-9가-힣])\.(?=[a-z0-9가-힣])/gu

// 표기만 다른 주제가 같아지는 값. 주제를 가르는 기호 옆의 빈칸도 표기로 본다(C++ 빌드, C++빌드). 표기뿐인 주제는 정규화한 주제 그대로다
function topicId(topic: string): string {
  const norm = normTopic(topic)
  const words = norm.replace(NOTATION, " ").replace(/ +/g, " ").trim()
  return words.replace(/ ?([^a-z0-9가-힣 ]) ?/g, "$1") || norm
}

export function sameSubject(a: string, b: string): boolean {
  return topicId(a) === topicId(b)
}

const withHash = (slug: string, topic: string): string => `${slug}-${sha256(topicId(topic)).slice(0, 8)}`

// 정규화한 주제에서 한글, 영문 소문자, 숫자 밖의 글자를 `-` 로 바꾼 60자
const slugOf = (topic: string): string =>
  normTopic(topic)
    .replace(/[^a-z0-9가-힣]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 60)
    .replace(/-+$/, "")

// 주제를 안전한 파일 이름으로 옮긴다. 남는 글자가 없으면 주제의 해시를 쓴다. 다른 주제와 이름이 같을 수 있다. 새 문서의 이름은 topicKey 가 정한다
function plainKey(topic: string): string {
  return slugOf(topic) || `topic-${sha256(normTopic(topic)).slice(0, 8)}`
}

// 새 문서의 이름. 주제를 가르는 기호나 60자 뒤의 글이 빠지면 해시를 붙인다. 다른 후보와 견주지 않고 주제만으로 정해,
// 후보를 빼거나 순서가 바뀌어도 이름이 그대로다. 기존 문서를 갱신할 때는 이 값 대신 기존 키를 그대로 쓴다(keyForTopic)
export function topicKey(topic: string): string {
  const slug = slugOf(topic)
  return slug === "" || slug === topicId(topic).replaceAll(" ", "-") ? plainKey(topic) : withHash(slug, topic)
}

type KnownDoc = { key: string; doc: Pick<PublicDoc, "topic"> | null }

// 꼴을 읽지 못해 주제를 모르는 문서는 파일 이름으로만 찾는다. 해시를 붙이지 않던 때에 만든 이름일 수도 있다
const unreadSame = (file: KnownDoc, topic: string): boolean => file.doc === null && [plainKey(topic), topicKey(topic)].includes(file.key)

// 주제를 담을 문서의 키. 같은 주제의 기존 문서가 있으면 그 키를, 없으면 새 키를 쓴다. 새 키를 다른 주제의 문서가 쓰고 있으면 해시를 붙인다
export function keyForTopic(topic: string, files: readonly KnownDoc[]): string {
  const same =
    files.find((f) => f.doc !== null && normTopic(f.doc.topic) === normTopic(topic)) ?? files.find((f) => f.doc !== null && sameSubject(f.doc.topic, topic)) ?? files.find((f) => unreadSame(f, topic))
  if (same) return same.key
  const key = topicKey(topic)
  return files.some((f) => f.key === key) ? withHash(plainKey(topic), topic) : key
}

export function docPath(key: string): string {
  return `${PUBLIC_DIR}/${key}.md`
}

// 공개 폴더 바로 아래의 안전한 키 이름인지. 아니면 null 이다
export function keyOfPath(path: string): string | null {
  const m = /^docs\/knowledge\/public\/([^/]+)\.md$/.exec(path)
  return m && KEY_RE.test(m[1]) ? m[1] : null
}

export function underPublic(path: string): boolean {
  return path === PUBLIC_DIR || path.startsWith(`${PUBLIC_DIR}/`)
}

// 주제가 같거나 한쪽이 다른 쪽을 품으면 맞는 문서다. 파일 이름(주제 키)도 같은 기준으로 본다
export function matchesTopic(file: KnownDoc, topic: string): boolean {
  const want = normTopic(topic)
  if (!want) return false
  const have = file.doc ? normTopic(file.doc.topic) : ""
  if (have && (have.includes(want) || want.includes(have) || sameSubject(have, want))) return true
  return file.key === topicKey(topic) || unreadSame(file, topic)
}

// ── 근거 ──

export type Evidence = { kind: "link"; url: string; note: string } | { kind: "screen"; date: string; how: string } | { kind: "repo"; path: string }

// 후보 사실 줄의 출처나 문서의 근거 줄을 읽는다. 세 꼴이 아니면 null 이다
export function parseEvidence(text: string): Evidence | null {
  const value = text.trim()
  const link = /^(https?:\/\/\S+)(?:\s+(.*))?$/.exec(value)
  if (link) return { kind: "link", url: link[1], note: (link[2] ?? "").trim() }
  const screen = /^공개 화면\s+(\d{4}-\d{2}-\d{2})\s*[:：]\s*(.+)$/.exec(value)
  if (screen) return { kind: "screen", date: screen[1], how: screen[2].trim() }
  const repo = /^원본 문서\s*[:：]\s*(\S.*)$/.exec(value)
  if (repo) return { kind: "repo", path: repo[1].trim() }
  return null
}

export function evidenceLine(e: Evidence): string {
  if (e.kind === "link") return e.note ? `${e.url} ${e.note}` : e.url
  if (e.kind === "screen") return `공개 화면 ${e.date}: ${e.how}`
  return `원본 문서: ${e.path}`
}

// ── 문서 ──

export type PublicDoc = { topic: string; verified: string | null; context: string[]; evidence: string[] }

const SECTION_CONTEXT = "## 작업 맥락"
const SECTION_EVIDENCE = "## 근거"

// 꼴이 다르면 null 이다. 마지막 확인 날짜가 없거나 날짜 꼴이 아니면 verified 는 null(날짜 모름)이다
export function parseDoc(text: string): PublicDoc | null {
  const lines = text.split(/\r?\n/)
  if (lines[0]?.trim() !== "---") return null
  const end = lines.findIndex((line, i) => i > 0 && line.trim() === "---")
  if (end < 0) return null
  let topic: string | null = null
  let verified: string | null = null
  for (const line of lines.slice(1, end)) {
    const m = /^([^:]+):(.*)$/.exec(line)
    if (!m) continue
    if (m[1].trim() === "주제") topic = m[2].trim()
    if (m[1].trim() === "마지막 확인") verified = isDate(m[2].trim()) ? m[2].trim() : null
  }
  if (!topic) return null
  const context: string[] = []
  const evidence: string[] = []
  let into: string[] | null = null
  for (const line of lines.slice(end + 1)) {
    if (line.startsWith("## ")) into = line.trim() === SECTION_CONTEXT ? context : line.trim() === SECTION_EVIDENCE ? evidence : null
    else if (into && line.startsWith("- ")) into.push(line.slice(2).trim())
  }
  return { topic, verified, context, evidence }
}

export function renderDoc(doc: PublicDoc): string {
  return [
    "---",
    `주제: ${doc.topic}`,
    `마지막 확인: ${doc.verified ?? ""}`.trimEnd(),
    "---",
    `# ${doc.topic}`,
    "",
    SECTION_CONTEXT,
    "",
    ...doc.context.map((line) => `- ${line}`),
    "",
    SECTION_EVIDENCE,
    "",
    ...doc.evidence.map((line) => `- ${line}`),
    "",
  ].join("\n")
}

// 정해진 칸만 있는 문서만 받는다. parseDoc 이 버리는 줄(다른 절, 일반 문단, 머리의 다른 키)이 있으면 null 이다.
// 버린 줄은 공개 검사를 거치지 않으므로, 게시와 머지 검사는 이 함수로 읽는다
export function strictDoc(text: string): PublicDoc | null {
  const doc = parseDoc(text)
  if (!doc) return null
  const norm = text.replace(/\r\n/g, "\n").replace(/\n*$/, "\n")
  return renderDoc(doc) === norm ? doc : null
}

// 문서를 다시 쓰면(renderDoc) 사라질 첫 줄의 번호. 없으면 null 이다.
// 빈 줄처럼 꼴만 다른 것과, 날짜 칸이 비었거나 `모름` 이거나 있지 않은 날짜뿐인 것은 잃을 내용이 아니라서 세지 않는다. 날짜 칸에 적은 다른 글은 센다
export function lostLine(text: string): number | null {
  const doc = parseDoc(text)
  if (!doc) return 1
  const kept = new Set(renderDoc(doc).split("\n").map(squash))
  const lines = text.split(/\r?\n/)
  const end = lines.findIndex((line, i) => i > 0 && line.trim() === "---")
  const at = lines.findIndex((line, i) => !kept.has(squash(line)) && !(i < end && /^\s*마지막 확인\s*:\s*(?:모름|[\d./-]*)\s*$/.test(line)))
  return at < 0 ? null : at + 1
}

// 파일 하나를 공개 문서로 검사한다. 원문 전체의 비밀값 검사도 함께 한다
export function checkDocFile(text: string, path: string): Verdict {
  const doc = strictDoc(text)
  if (!doc) return { verdict: "blocked", reasons: ["문서 꼴"] }
  const auto = checkAutomatic({ ...doc, path })
  const raw = checkText(text)
  const reasons = uniq([...(auto.verdict === "blocked" ? auto.reasons : []), ...(raw.verdict === "blocked" ? raw.reasons : [])])
  if (reasons.length) return { verdict: "blocked", reasons }
  return auto
}

const squash = (line: string) => line.normalize("NFC").replace(/\s+/g, " ").trim()

// 본문과 근거가 같으면 같은 내용이다. 마지막 확인 날짜는 보지 않는다(날짜만 바뀐 원고로 새 변경을 만들지 않는다)
export function sameContent(a: PublicDoc, b: PublicDoc): boolean {
  const same = (x: string[], y: string[]) => x.length === y.length && x.every((line, i) => squash(line) === squash(y[i]))
  return normTopic(a.topic) === normTopic(b.topic) && same(a.context, b.context) && same(a.evidence, b.evidence)
}

// 기존 문서에 새 맥락과 근거를 더한다. 이미 있는 줄은 다시 넣지 않는다.
// 마지막 확인 날짜는 실제로 더한 줄의 날짜(후보 사실 줄의 날짜)까지만 올린다. 같은 내용이 날짜만 바뀌어 오면 날짜도 그대로다
export type Line = { text: string; date: string }

export function mergeDoc(base: PublicDoc | null, topic: string, context: readonly Line[], evidence: readonly Line[]): PublicDoc {
  const doc: PublicDoc = base ? { ...base, context: [...base.context], evidence: [...base.evidence] } : { topic, verified: null, context: [], evidence: [] }
  const dates: string[] = []
  const add = (into: string[], line: Line) => {
    if (into.some((x) => squash(x) === squash(line.text))) return
    into.push(line.text.trim())
    if (isDate(line.date)) dates.push(line.date)
  }
  for (const line of context) add(doc.context, line)
  for (const line of evidence) add(doc.evidence, line)
  const latest = [...dates, ...(doc.verified ? [doc.verified] : [])].sort().at(-1) ?? null
  doc.verified = latest
  return doc
}

// ── 공개 가능 판정 ──

export type Verdict = { verdict: "pass" } | { verdict: "blocked"; reasons: string[] } | { verdict: "unknown"; reasons: string[] }

// 받는 쪽 원고 확인 담당자가 남긴 확인. 자동으로 정할 수 없는 두 가지(공식 공개 출처인지, 본문에 개인 정보와 설정 값이 남지 않았는지)를 사람이 확인한다
export type ReviewNote = { by: string; note: string; at: string }

// 사내 주소 규칙. 링크와 본문이 모두 privateHost 하나로 판정한다. 대역이나 이름을 더할 때는 여기만 고친다
const INTERNAL_LABELS = "local|internal|corp|lan|intra|intranet|localdomain"
const INTERNAL_SUFFIX = new RegExp(`\\.(?:${INTERNAL_LABELS}|home|home\\.arpa)$`)
// 본문에서는 git.corp.example.com 처럼 가운데에 든 것도 사내 이름으로 본다. 근거 링크는 공개 출처의 도메인이라 끝만 본다
const INTERNAL_INSIDE = new RegExp(`[\\w-]\\.(?:${INTERNAL_LABELS})\\b`, "i")
const PRIVATE_RANGES = ["10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16", "169.254.0.0/16", "100.64.0.0/10", "fc00::/7", "fe80::/10"]
// 읽는 사람 자신의 컴퓨터를 가리키는 주소. 사내 주소는 아니지만 공개 출처도 될 수 없다
const OWN_RANGES = ["127.0.0.0/8", "0.0.0.0/8", "::1/128", "::/128"]

type Ip = { size: 32 | 128; value: bigint }

// 주소 꼴이 아니면 null 이다. IPv4 를 담은 IPv6(::ffff:a.b.c.d)는 그 IPv4 로 본다
function parseIp(text: string): Ip | null {
  const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(text)
  if (v4) {
    const parts = v4.slice(1).map(Number)
    return parts.every((n) => n <= 255) ? { size: 32, value: parts.reduce((sum, n) => sum * 256n + BigInt(n), 0n) } : null
  }
  if (!text.includes(":")) return null
  let host: string
  try {
    host = new URL(`http://[${text}]/`).hostname.slice(1, -1)
  } catch {
    return null
  }
  const [head, tail] = host.split("::").map((side) => (side ? side.split(":") : []))
  const groups = tail ? [...head, ...Array<string>(8 - head.length - tail.length).fill("0"), ...tail] : head
  const value = groups.reduce((sum, group) => sum * 65536n + BigInt(`0x${group}`), 0n)
  return value >> 32n === 0xffffn ? { size: 32, value: value & 0xffffffffn } : { size: 128, value }
}

function inRanges(ip: Ip, ranges: readonly string[]): boolean {
  return ranges.some((range) => {
    const [net, length] = range.split("/")
    const base = parseIp(net)
    if (!base || base.size !== ip.size) return false
    const shift = BigInt(base.size - Number(length))
    return ip.value >> shift === base.value >> shift
  })
}

// 대괄호, IPv6 의 인터페이스 이름(%en0), 이름 끝의 점을 떼고 소문자로 맞춘다
const plainHost = (host: string): string =>
  host
    .toLowerCase()
    .replace(/^\[|\]$/g, "")
    .replace(/%.*$/, "")
    .replace(/\.$/, "")

function ownHost(host: string): boolean {
  const h = plainHost(host)
  const ip = parseIp(h)
  return ip ? inRanges(ip, OWN_RANGES) : h === "localhost" || h.endsWith(".localhost")
}

export function privateHost(host: string): boolean {
  const h = plainHost(host)
  if (ownHost(h)) return false
  const ip = parseIp(h)
  if (ip) return inRanges(ip, PRIVATE_RANGES)
  return INTERNAL_SUFFIX.test(h) || !/[.:]/.test(h)
}

const URL_IN_TEXT = /\b[a-z][a-z0-9+.-]*:\/\/(?:\[[0-9a-f:.]+\][^\s)>\]`]*|[^\s)>\]`]+)/gi
const CONFIG_VALUE = [
  /(?:^|[\s(`])[A-Za-z_][\w.-]*\s*=\s*\S/,
  /"[\w.-]+"\s*:\s*[^\s,}]/,
  // 옵션 앞이 줄 처음이나 빈칸이면 `=` 뒤의 어떤 글도 값이다
  /(?:^|\s)--[A-Za-z][\w-]*=\S/,
  // 괄호나 따옴표 뒤의 옵션. 이름만 적고 닫은 것(`(--format=)`)은 값이 없다
  /(?<![\w/=`-])--[A-Za-z][\w-]*=[^\s)\]]/,
  // 백틱 안의 옵션. `=` 뒤의 백틱은 값의 시작이 아니라 닫는 표시다
  /`--[A-Za-z][\w-]*=[^\s`]/,
  // 이름만 백틱으로 감싼 옵션(`--path`=값)
  /`--[A-Za-z][\w-]*`=\S/,
]
// 앞에 영문이나 숫자가 붙으면 메일 주소나 패키지 버전(fake@1.2.3), `/` 나 `=` 이 붙으면 링크의 경로와 쿼리다. 그 밖의 자리는 모두 본다.
// 뒤에 `/` 가 오면 패키지 이름(@scope/name)이다. `/` 뒤가 `@` 나 한글이면 이름을 나열한 것이라 계정이다
const ACCOUNT = /(?<![A-Za-z0-9/=])@[A-Za-z0-9](?![\w-]*\/(?![@가-힣]))/

// 링크 하나의 판정 사유. 경로의 계정 이름은 보지 않는다. 인증 정보, 비공개 목적지, 쿼리의 비밀값은 본다
export function linkProblems(raw: string): string[] {
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    return ["링크 꼴"]
  }
  const out: string[] = []
  if (url.protocol !== "https:" || ownHost(url.hostname)) out.push("비공개 목적지")
  if (url.username || url.password) out.push("URL 인증 정보")
  if (privateHost(url.hostname)) out.push("사내 주소")
  const secret = findSecret(`${url.search}${url.hash}`)
  if (secret) out.push(`비밀값 꼴(${secret})`)
  return out
}

// 본문에서 privateHost 에 물어볼 주소를 찾는다. 여기서는 주소로 읽을 글자만 고르고 대역은 판정하지 않는다.
// IPv4: v10.1.2.3 처럼 글자가 붙었거나 앞뒤에 "버전" 이 있으면 버전 번호로 본다
const IPV4_IN_TEXT = /(?<!\w|\d\.)(?<!(?:버전|\bversion)[은는이가을를]?\s*:?\s*)\d{1,3}(?:\.\d{1,3}){3}(?:\/\d{1,2}(?!\d))?(?!\w|\.\d|\s*버전)/gi
const IPV6_IN_TEXT = /(?:(?<![\w:.])|(?<=[a-z]:))(?:[0-9a-f]{0,4}:){2,}[0-9a-f]{0,4}(?:\/\d{1,3}(?!\d))?(?!\w)/gi
const NAME_IN_TEXT = /(?<![\w-])[\w-]*\w(?:\.[\w-]*\w)+/g
// 파일 이름으로 보는 꼴은 둘뿐이다. .env.local 과, settings.local.json 처럼 <이름>.<사내 라벨>.<확장자> 세 라벨인 것이다.
// 라벨이 더 많으면 git.corp.example.com.conf 처럼 호스트 이름을 그대로 쓴 파일이라 확장자를 떼고 판정한다
const DOT_FILE = /(?<![^\s`'"(/])\.env\.local(?![\w-]|\.\w)/gi
const FILE_EXT = /\.(?:jsonc?|json5|mdx?|ya?ml|toml|properties|xml|ini|conf|cfg|txt|[cm]?[jt]s|[jt]sx|py|java|kts?|gradle|sql|log|lock|html|css|csv)$/i
const FILE_NAME = new RegExp(`^[\\w-]+\\.(?:${INTERNAL_LABELS})${FILE_EXT.source}`, "i")
// 한글이 든 이름표(위키.corp). 띄우지 않은 문장 끝(확인한다.local)은 이름이 아니라서 문장을 끝내는 글자 뒤는 보지 않는다.
// 낱말의 처음에서만 찾기 시작한다. 가운데에서도 시작하면 띄우지 않은 긴 글에서 시간이 길이의 제곱으로 는다
const KOREAN_LABEL = new RegExp(`(?<![\\w가-힣-])[\\w-]*[가-힣][\\w가-힣-]*(?<![다요죠까])(?=\\.(?:${INTERNAL_LABELS}|home\\.arpa)(?![\\w-]))`, "gi")

function hostsInText(text: string): string[] {
  const ips = [...(text.match(IPV4_IN_TEXT) ?? []), ...(text.match(IPV6_IN_TEXT) ?? [])]
    .map((ip) => ip.toLowerCase().replace(/^:(?!:)|(?<!:):$/g, ""))
    // 표에 있는 대역 그대로(10.0.0.0/8)는 누구나 아는 표준 설명이다. 더 잘게 나눈 대역은 사내 망의 모양이라 앞 주소로 판정한다
    .filter((ip) => !PRIVATE_RANGES.includes(ip))
    .map((ip) => ip.replace(/\/.*$/, ""))
  // user.home 같은 속성 이름과 구분되지 않아 라벨이 둘인 .home 은 링크에서만 본다. 숫자뿐인 것은 위에서 봤다
  // 한글 이름표는 영문 이름표로 바꿔 같은 규칙으로 본다. 맥에서 복사한 글은 한글이 자모로 풀려 있어 먼저 합친다.
  // 바꾸면 앞뒤의 영문 이름이 이어질 수 있어(git.corp위키.home.arpa) 바꾸기 전의 글도 본다
  const plain = text.replace(DOT_FILE, " ")
  const latin = plain.normalize("NFC").replace(KOREAN_LABEL, "x")
  const names = [plain, latin].flatMap((t) => t.match(NAME_IN_TEXT) ?? []).filter((name) => !/^[\d.]+$|^[\w-]+\.home$/i.test(name) && !FILE_NAME.test(name))
  return [...ips.filter((ip) => parseIp(ip) !== null), ...names.map((name) => name.replace(FILE_EXT, "")).filter((name) => name.includes("."))]
}

// 본문 URL 뒤에 붙은 문장 부호와 조사를 뗀다. 남겨 두면 포트를 읽지 못해 검사를 건너뛴다
const trimUrl = (raw: string): string => raw.replace(/[.,:;!?'"*]+$/, "").replace(/(?<=[a-z0-9\]])[가-힣]+$/i, "")

const PLACEHOLDER_HOST = /:\/\/(?:host|hostname|server|호스트|서버|도메인|주소|\$?\{[^}]*\}|\$\w+)(?=[/?#]|$)/i

// 읽지 못한 링크에서 포트를 뺀다. `https://wiki:포트/a` 처럼 포트를 글로 적어도 호스트는 같은 규칙으로 본다.
// 주소의 꼴을 설명하는 글(https://호스트:포트)은 읽지 못한 링크로 둔다
function withoutPort(url: string): string {
  const bare = url.replace(/^([a-z][a-z0-9+.-]*:\/\/[^/?#]*?)[:：][^/?#:：@\]]*(?=[/?#]|$)/i, "$1")
  return PLACEHOLDER_HOST.test(bare) ? url : bare
}

// 본문 한 줄의 판정 사유. 이메일과 비밀값, 사내 주소, 계정 이름, 구체적인 설정 값을 본다
export function textProblems(text: string): string[] {
  const out: string[] = []
  const secret = findSecret(text)
  if (secret) out.push(`비밀값 꼴(${secret})`)
  for (const m of text.matchAll(URL_IN_TEXT)) {
    const trimmed = trimUrl(m[0])
    const url = URL.canParse(trimmed) ? trimmed : withoutPort(trimmed)
    // 자기 컴퓨터 주소는 출처로는 쓸 수 없지만 본문의 설명으로는 쓸 수 있다
    const host = URL.parse(url)?.hostname ?? ""
    const own = ownHost(host)
    if (INTERNAL_INSIDE.test(host)) out.push("사내 주소")
    for (const p of linkProblems(url)) if (p !== "링크 꼴" && !(own && p === "비공개 목적지")) out.push(p)
  }
  if (hostsInText(text).some((host) => privateHost(host) || INTERNAL_INSIDE.test(host))) out.push("사내 주소")
  if (ACCOUNT.test(text)) out.push("계정 이름")
  if (CONFIG_VALUE.some((re) => re.test(text))) out.push("설정 값")
  return uniq(out)
}

function uniq(list: string[]): string[] {
  return [...new Set(list)]
}

export type CheckInput = { topic: string; context: readonly string[]; evidence: readonly string[]; path?: string }

// 자동 규칙만 본다. 머지할 내용과 게시할 커밋 문구는 이 판정을 쓴다(사람 확인은 게시 승인 전에 끝났다)
export function checkAutomatic(input: CheckInput): Verdict {
  const reasons: string[] = []
  if (input.path !== undefined && keyOfPath(input.path) === null) reasons.push("파일 경로")
  for (const p of textProblems(input.topic)) reasons.push(p)
  for (const line of input.context) for (const p of textProblems(line)) reasons.push(p)
  if (input.evidence.length === 0) reasons.push("근거 없음")
  for (const line of input.evidence) {
    const e = parseEvidence(line)
    if (e === null) {
      reasons.push("근거 꼴")
      continue
    }
    if (e.kind === "link") {
      for (const p of linkProblems(e.url)) reasons.push(p)
      for (const p of textProblems(e.note)) reasons.push(p)
    } else if (e.kind === "screen") {
      if (!isDate(e.date)) reasons.push("확인 날짜 없음")
      if (e.how.trim() === "") reasons.push("공개 재현 방법 없음")
      for (const p of textProblems(e.how)) reasons.push(p)
    } else reasons.push("원본 문서")
  }
  return reasons.length ? { verdict: "blocked", reasons: uniq(reasons) } : { verdict: "pass" }
}

// 게시 전 판정. 자동 규칙에 걸리면 blocked, 통과했어도 사람 확인이 없으면 unknown 이다(스펙 DECISION24).
// 확인이 없으면 승인 카드를 만들지 않는다. 확인 담당자는 공식 공개 링크 또는 공개 화면의 확인 근거와 값이 제거됐다는 확인을 남긴다
export function checkPublic(input: CheckInput, review: ReviewNote | null): Verdict {
  const auto = checkAutomatic(input)
  if (auto.verdict !== "pass") return auto
  if (review === null || review.by.trim() === "" || review.note.trim() === "") return { verdict: "unknown", reasons: ["원고 확인 필요"] }
  return { verdict: "pass" }
}

// 공개 쓰기로 나가는 짧은 글(커밋 메시지, PR 제목과 본문). 자동 규칙의 본문 검사만 본다
export function checkText(text: string): Verdict {
  const reasons = uniq(text.split(/\r?\n/).flatMap(textProblems))
  return reasons.length ? { verdict: "blocked", reasons } : { verdict: "pass" }
}

// ── 공개 전송 데이터 ──

export type PayloadFact = { date: string; fact: string; source: string }
export type PayloadCandidate = { id: string; layer: string; topic: string; kind: string; fix: string; facts: PayloadFact[] }
export type Payload = { kind: typeof PAYLOAD_KIND; version: number; bundle: string; deliveryId: string; source: { repo: string; run: string }; candidates: PayloadCandidate[]; hash: string }

// 후보 목록의 지문. 첫 승인 때 고정하고 받는 쪽이 보낸 쪽 고정본과 대조한다
export function candidatesHash(candidates: readonly PayloadCandidate[]): string {
  return sha256(JSON.stringify(candidates.map((c) => [c.id, c.layer, normTopic(c.topic), c.kind, c.fix, c.facts.map((f) => [f.date, f.fact, f.source])])))
}

// 후보 하나의 지문. 같은 출처의 같은 후보 id 가 다른 내용으로 다시 오면 충돌이다
export function candidateHash(c: PayloadCandidate): string {
  return candidatesHash([c])
}

const FENCE = "```orch-knowledge-public"

export function payloadBody(p: Payload): string {
  return [`# 공개 지식 묶음 ${p.bundle}`, "", "받는 fos-skills 메인의 공개 지식 처리가 이 요청을 맡는다. 일반 업무로 옮기지 않는다.", "", FENCE, JSON.stringify(p), "```", ""].join("\n")
}

export type PayloadRead = { ok: true; payload: Payload } | { ok: false; reason: string }

const isStr = (v: unknown): v is string => typeof v === "string"

// 본문의 공개 데이터 블록을 읽는다. 버전이 낯설거나 꼴이 깨졌으면 사유를 돌려준다(공개 처리를 보류한다)
export function readPayload(body: string): PayloadRead {
  const start = body.indexOf(`${FENCE}\n`)
  if (start < 0) return { ok: false, reason: "공개 데이터 블록이 없다" }
  const rest = body.slice(start + FENCE.length + 1)
  const end = rest.indexOf("\n```")
  if (end < 0) return { ok: false, reason: "공개 데이터 블록이 닫히지 않았다" }
  let value: unknown
  try {
    value = JSON.parse(rest.slice(0, end))
  } catch {
    return { ok: false, reason: "공개 데이터가 JSON 이 아니다" }
  }
  const p = value as Partial<Payload> | null
  if (!p || typeof p !== "object" || p.kind !== PAYLOAD_KIND) return { ok: false, reason: "공개 데이터 종류가 다르다" }
  if (p.version !== PAYLOAD_VERSION) return { ok: false, reason: `모르는 공개 데이터 버전 ${String(p.version)}` }
  const okFact = (f: unknown) => !!f && typeof f === "object" && isStr((f as PayloadFact).date) && isStr((f as PayloadFact).fact) && isStr((f as PayloadFact).source)
  const okCandidate = (c: unknown) => {
    const x = c as PayloadCandidate
    return !!x && typeof x === "object" && isStr(x.id) && isStr(x.layer) && isStr(x.topic) && isStr(x.kind) && isStr(x.fix) && Array.isArray(x.facts) && x.facts.every(okFact)
  }
  if (!isStr(p.bundle) || !isStr(p.deliveryId) || !isStr(p.hash) || !p.source || !isStr(p.source.repo) || !isStr(p.source.run) || !Array.isArray(p.candidates) || !p.candidates.every(okCandidate)) {
    return { ok: false, reason: "공개 데이터 꼴이 깨졌다" }
  }
  if (!parseBundleKey(p.bundle) || deliveryBundleKey(p.deliveryId, "knowledge-public-") !== p.bundle) return { ok: false, reason: "공개 묶음과 전송 ID가 다르다" }
  if (candidatesHash(p.candidates) !== p.hash) return { ok: false, reason: "공개 데이터 지문이 맞지 않는다" }
  return { ok: true, payload: p as Payload }
}

// ── 후보별 결과와 회신 ──

// merged     새 내용을 담은 PR 이 머지됐다. note 는 PR 주소
// existing   내용이 이미 머지돼 있다. note 는 기존 문서나 기존 반영 PR
// excluded   공개 검사에 걸렸거나 사용자가 뺐다. note 는 값 없는 이유
// unmerged   문서 PR 이 머지 없이 닫혔다. note 는 이유
export type ResultStatus = "merged" | "existing" | "excluded" | "unmerged"
export type CandidateResult = { status: ResultStatus; note: string }

// 받는 쪽 회신 요약 한 줄. 보내는 쪽 parseReplySummary 가 넘김, 뺌을 읽고 공개 요청에서만 미반영을 더 읽는다
export function replyLine(id: string, r: CandidateResult): string {
  const word = r.status === "merged" || r.status === "existing" ? "넘김" : r.status === "excluded" ? "뺌" : "미반영"
  const note = r.status === "existing" ? `이미 반영: ${r.note}` : r.note
  return `${id}\t${word}\t${note.replace(/[\t\r\n]+/g, " ")}`
}
