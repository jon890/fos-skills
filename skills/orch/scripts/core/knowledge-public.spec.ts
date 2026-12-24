// 공개 지식 문서의 꼴, 같은 내용 비교, 공개 가능 판정(core/knowledge-public.ts)을 본다(스펙 REQ2, REQ3, REQ6, REQ8).
// 민감값은 모두 지어낸 가짜다. 판정 사유에 값이 나오지 않는지도 본다.
import assert from "node:assert/strict"
import { test } from "node:test"
import {
  candidatesHash,
  checkAutomatic,
  checkDocFile,
  checkPublic,
  checkText,
  docPath,
  isPublicDelivery,
  keyOfPath,
  linkProblems,
  mergeDoc,
  parseDoc,
  parseEvidence,
  payloadBody,
  privateHost,
  type Payload,
  type PublicDoc,
  readPayload,
  renderDoc,
  replyLine,
  sameContent,
  strictDoc,
  textProblems,
  topicKey,
} from "./knowledge-public.ts"

const REVIEW = { by: "원고 확인 담당", note: "공식 배포처 링크와 공개 화면을 다시 열어 확인했고 값은 남지 않았다", at: "2026-12-16T00:00:00Z" }
const LINK = "https://github.com/openai/codex/blob/main/docs/config.md 설정 문서"
const SCREEN = "공개 화면 2026-12-10: 저장소 Settings 의 Code review 메뉴를 연다"

function doc(over: Partial<PublicDoc> = {}): PublicDoc {
  return { topic: "Codex 리뷰 설정", verified: "2026-12-10", context: ["리뷰 설정은 저장소 설정 화면의 Code review 메뉴에 있다"], evidence: [LINK], ...over }
}

test("주제 키는 정규화한 주제를 공개 폴더 한 층의 안전한 파일 이름으로 바꾼다", () => {
  assert.equal(topicKey("  Codex  리뷰 설정 "), "codex-리뷰-설정")
  assert.equal(topicKey("../../etc/passwd"), "etc-passwd")
  assert.match(topicKey("!!!"), /^topic-[0-9a-f]{8}$/)
  assert.equal(docPath("codex-리뷰-설정"), "docs/knowledge/public/codex-리뷰-설정.md")
  assert.equal(keyOfPath("docs/knowledge/public/codex.md"), "codex")
  for (const bad of ["docs/knowledge/public/sub/a.md", "docs/knowledge/public/../x.md", "docs/knowledge/public/A.md", "docs/knowledge/public/a.txt"]) assert.equal(keyOfPath(bad), null, bad)
})

test("문서를 쓰고 다시 읽으면 같은 주제, 맥락, 근거, 확인 날짜가 나온다", () => {
  const text = renderDoc(doc())
  assert.deepEqual(parseDoc(text), doc())
  assert.equal(parseDoc(text.replace("2026-12-10", "모름"))?.verified, null, "날짜 꼴이 아니면 날짜 모름이다")
  assert.equal(parseDoc("# 머리 없음\n"), null)
})

test("본문과 근거가 같고 날짜만 다른 원고는 같은 내용으로 본다", () => {
  assert.equal(sameContent(doc(), doc({ verified: "2026-12-16" })), true)
  assert.equal(sameContent(doc(), doc({ context: ["리뷰 설정은 조직 설정으로 옮겨졌다"] })), false)
  assert.equal(sameContent(doc(), doc({ evidence: [SCREEN] })), false)
})

test("같은 주제의 새 사실은 기존 문서에 더하고 이미 있는 줄은 다시 넣지 않는다", () => {
  const at = (text: string, date = "2026-12-16") => ({ text, date })
  const merged = mergeDoc(doc(), "Codex 리뷰 설정", [at("리뷰 설정은 저장소 설정 화면의 Code review 메뉴에 있다"), at("조직 설정이 저장소 설정보다 앞선다")], [at(SCREEN)])
  assert.deepEqual(merged.context, ["리뷰 설정은 저장소 설정 화면의 Code review 메뉴에 있다", "조직 설정이 저장소 설정보다 앞선다"])
  assert.deepEqual(merged.evidence, [LINK, SCREEN])
  assert.equal(merged.verified, "2026-12-16", "실제로 더한 줄의 날짜까지 확인 날짜를 올린다")
  const same = mergeDoc(doc(), "Codex 리뷰 설정", [at("리뷰 설정은 저장소 설정 화면의 Code review 메뉴에 있다", "2026-12-20")], [at(LINK, "2026-12-20")])
  assert.equal(same.verified, "2026-12-10", "날짜만 바뀐 같은 내용은 확인 날짜를 바꾸지 않는다")
  assert.equal(mergeDoc(null, "새 주제", [at("사실", "2026-12-11")], [at(SCREEN, "2026-12-11")]).verified, "2026-12-11", "새 문서는 사실 줄의 날짜를 쓴다")
})

test("근거 줄은 공식 링크, 공개 화면 확인, 원본 문서 세 꼴만 읽는다", () => {
  assert.deepEqual(parseEvidence(LINK), { kind: "link", url: "https://github.com/openai/codex/blob/main/docs/config.md", note: "설정 문서" })
  assert.deepEqual(parseEvidence(SCREEN), { kind: "screen", date: "2026-12-10", how: "저장소 Settings 의 Code review 메뉴를 연다" })
  assert.deepEqual(parseEvidence("원본 문서: docs/flow.md"), { kind: "repo", path: "docs/flow.md" })
  assert.equal(parseEvidence("동료에게 들었다"), null)
})

test("공식 링크 경로의 공개 계정 이름은 허용하고 사람 확인을 마치면 통과한다", () => {
  assert.deepEqual(checkPublic(doc(), REVIEW), { verdict: "pass" })
  assert.deepEqual(checkPublic(doc({ evidence: [SCREEN] }), REVIEW), { verdict: "pass" }, "링크 없이 공개 화면 재현 방법과 날짜가 있으면 근거다")
})

test("사람 확인이 없으면 자동 규칙을 통과해도 검사 불가로 돌려 승인 카드를 만들지 않는다", () => {
  assert.deepEqual(checkPublic(doc(), null), { verdict: "unknown", reasons: ["원고 확인 필요"] })
  assert.deepEqual(checkPublic(doc(), { ...REVIEW, note: " " }), { verdict: "unknown", reasons: ["원고 확인 필요"] })
})

test("가짜 민감값은 값 없이 사유만 남기고 막는다", () => {
  const cases: Array<[Partial<PublicDoc>, string]> = [
    [{ context: ["담당자 메일 fake.person@example.com 로 묻는다"] }, "비밀값 꼴(email)"],
    [{ context: [`토큰 ghp_${"z".repeat(36)} 를 넣는다`] }, "비밀값 꼴(github-token)"],
    [{ context: ["사내 위키 https://wiki.corp.internal/page 에 있다"] }, "사내 주소"],
    [{ context: ["서버 10.1.2.3 에서 확인한다"] }, "사내 주소"],
    [{ context: ["리뷰어 @fake-person 이 승인한다"] }, "계정 이름"],
    [{ context: ['review_model = "fake-model" 로 둔다'] }, "설정 값"],
    [{ evidence: ["https://fake:pw@example.com/docs"] }, "URL 인증 정보"],
    [{ evidence: ["http://example.com/docs"] }, "비공개 목적지"],
    [{ evidence: ["https://localhost/docs"] }, "비공개 목적지"],
    [{ evidence: ["https://127.0.0.1/docs"] }, "비공개 목적지"],
    [{ evidence: ["https://wiki.lan/docs"] }, "사내 주소"],
    [{ evidence: ["https://example.com/docs?token=abc"] }, "비밀값 꼴(password)"],
    [{ evidence: [] }, "근거 없음"],
    [{ evidence: ["동료에게 들었다"] }, "근거 꼴"],
    [{ evidence: ["원본 문서: docs/flow.md"] }, "원본 문서"],
  ]
  for (const [over, reason] of cases) {
    const verdict = checkPublic(doc(over), REVIEW)
    assert.equal(verdict.verdict, "blocked", reason)
    assert.ok(verdict.verdict === "blocked" && verdict.reasons.includes(reason), `${reason}: ${JSON.stringify(verdict)}`)
    assert.doesNotMatch(JSON.stringify(verdict), /fake|ghp_|10\.1\.2\.3|wiki\.corp/, "사유에 검출한 값을 담지 않는다")
  }
})

test("정해진 칸 밖에 줄이 있는 문서는 검사하지 않는 내용이 생기므로 문서 꼴로 막고, 원문 전체에도 비밀값 검사를 한다", () => {
  const text = renderDoc(doc())
  assert.deepEqual(strictDoc(text), doc(), "쓴 그대로의 문서는 받는다")
  assert.deepEqual(strictDoc(text.replace(/\n/g, "\r\n")), doc(), "줄 끝만 다른 문서도 받는다")
  const extra = `${text}\n## 메모\n\npassword: synthetic-only\n`
  assert.ok(parseDoc(extra), "parseDoc 은 다른 절을 버리고 읽는다")
  assert.equal(strictDoc(extra), null)
  assert.deepEqual(checkDocFile(extra, docPath("codex-리뷰-설정")), { verdict: "blocked", reasons: ["문서 꼴"] })
  const head = text.replace("---\n# ", "메모: password=synthetic-only\n---\n# ")
  assert.equal(strictDoc(head), null, "머리의 다른 키도 받지 않는다")
  assert.equal(checkDocFile(text, docPath("codex-리뷰-설정")).verdict, "pass")
})

test("근거 없이 공식 출처라고 주장한 원고는 사람 확인이 있어도 통과하지 않는다", () => {
  const verdict = checkPublic(doc({ evidence: ["공식 문서에서 확인했다"] }), REVIEW)
  assert.equal(verdict.verdict, "blocked")
})

test("공개 폴더 밖이나 하위 폴더 경로는 파일 경로 사유로 막는다", () => {
  const verdict = checkAutomatic({ ...doc(), path: "docs/knowledge/public/../secret.md" })
  assert.ok(verdict.verdict === "blocked" && verdict.reasons.includes("파일 경로"))
  assert.deepEqual(checkAutomatic({ ...doc(), path: "docs/knowledge/public/codex.md" }), { verdict: "pass" })
})

test("커밋 메시지와 PR 문구도 같은 본문 규칙으로 본다", () => {
  assert.deepEqual(checkText("docs(knowledge): 공개 지식 문서를 더한다"), { verdict: "pass" })
  assert.equal(checkText("요청 출처 fake.person@example.com").verdict, "blocked")
})

test("공개 전송 데이터는 지문이 맞고 버전을 아는 것만 읽는다", () => {
  const candidates = [{ id: "2026-12-16-aaaaaaaa", layer: "공개", topic: "Codex 리뷰 설정", kind: "새 사실", fix: "", facts: [{ date: "2026-12-16", fact: "설정 화면 위치", source: LINK }] }]
  const payload: Payload = {
    kind: "orch-knowledge-public",
    version: 1,
    bundle: "2026-12-16",
    deliveryId: "knowledge-public-2026-12-16-3",
    source: { repo: "/r", run: "run_1" },
    candidates,
    hash: candidatesHash(candidates),
  }
  const read = readPayload(payloadBody(payload))
  assert.ok(read.ok)
  assert.deepEqual(read.ok && read.payload, payload)
  const forged = payloadBody(payload).replace("설정 화면 위치", "다른 사실")
  assert.deepEqual(readPayload(forged), { ok: false, reason: "공개 데이터 지문이 맞지 않는다" })
  assert.deepEqual(readPayload(payloadBody({ ...payload, version: 2 })), { ok: false, reason: "모르는 공개 데이터 버전 2" })
  assert.equal(readPayload("# 일반 요청").ok, false)
  assert.equal(isPublicDelivery("knowledge-public-2026-12-16-3"), true)
  assert.equal(isPublicDelivery("knowledge-2026-12-16-3"), false)
  const second = { ...payload, bundle: "2026-12-16-2", deliveryId: "knowledge-public-2026-12-16-2-chat" }
  assert.equal(isPublicDelivery(second.deliveryId), true)
  assert.equal(readPayload(payloadBody(second)).ok, true)
  assert.equal(readPayload(payloadBody({ ...second, deliveryId: payload.deliveryId })).ok, false)
})

test("후보 결과는 보내는 쪽 회신 꼴의 넘김, 뺌, 미반영 줄로 바뀐다", () => {
  assert.equal(replyLine("a", { status: "merged", note: "https://github.com/o/r/pull/1" }), "a\t넘김\thttps://github.com/o/r/pull/1")
  assert.equal(replyLine("a", { status: "existing", note: "docs/knowledge/public/x.md" }), "a\t넘김\t이미 반영: docs/knowledge/public/x.md")
  assert.equal(replyLine("a", { status: "excluded", note: "공개 검사: 설정 값" }), "a\t뺌\t공개 검사: 설정 값")
  assert.equal(replyLine("a", { status: "unmerged", note: "PR 이 머지 없이 닫혔다" }), "a\t미반영\tPR 이 머지 없이 닫혔다")
})

test("사설 IPv6 접두로 시작하는 공개 도메인은 사내 주소가 아니다", () => {
  for (const host of ["fcm.googleapis.com", "fd.io", "fe80.example.com"]) assert.equal(privateHost(host), false, host)
  for (const host of ["[fd00::1]", "fc00::1", "[fe80::1]", "[febf::1]"]) assert.equal(privateHost(host), true, host)
})

test("본문에 주소 없이 적은 사설 IP 와 사내 도메인도 막고, 공개 IP 와 버전 글은 막지 않는다", () => {
  for (const text of [
    "서버 172.16.3.4 에서 확인한다",
    "서버 172.31.0.1 이다",
    "169.254.169.254 로 묻는다",
    "100.64.0.1 이다",
    "nas.lan 에 둔다",
    "wiki.intra 를 본다",
    "host.localdomain 이다",
    "https://[fd00::1]/docs 를 연다",
    "https://[링크](https://wiki/a) 를 연다",
  ])
    assert.deepEqual(textProblems(text), ["사내 주소"], text)
  for (const text of ["서버 172.32.0.1 이다", "공개 DNS 8.8.8.8 이다", "버전 0.1.2.3 이다", "100.128.0.1 이다", "user.home 속성을 읽는다"]) assert.deepEqual(textProblems(text), [], text)
})

// 주소는 모두 지어낸 값이다. 같은 표를 본문, 링크, 코드 블록 자리에 넣어 세 자리가 같은 규칙을 쓰는지 본다
const BLOCKED_HOSTS = [
  "10.1.2.3",
  "172.16.3.4",
  "172.31.255.254",
  "192.168.7.8",
  "169.254.10.1",
  "100.64.0.1",
  "100.127.255.254",
  "fc00::1",
  "fd12:3456::1",
  "fe80::1",
  "febf::1",
  "wiki.lan",
  "WIKI.LAN",
  "printer.local",
  "api.internal",
  "hr.intranet",
  "git.corp",
  "nas.home.arpa",
]
const ALLOWED_HOSTS = [
  "127.0.0.1",
  "localhost",
  "0.0.0.0",
  "::1",
  "192.0.2.1",
  "198.51.100.7",
  "203.0.113.9",
  "example.com",
  "172.15.0.1",
  "172.32.0.1",
  "100.63.255.255",
  "100.128.0.1",
  "169.253.1.1",
  "192.169.1.1",
  "11.0.0.1",
  "2001:db8::1",
  "fec0::1",
]
const inUrl = (host: string) => (host.includes(":") ? `[${host}]` : host)
const PLACES: Array<[string, (host: string) => string[]]> = [
  ["본문", (host) => textProblems(`서버 ${host} 에서 확인한다`)],
  ["본문의 조사", (host) => textProblems(`${host}를 연다`)],
  ["본문의 문장 끝", (host) => textProblems(`주소는 ${host}.`)],
  ["본문의 이름표", (host) => textProblems(`주소:${host}: 설명`)],
  ["본문 링크", (host) => textProblems(`https://${inUrl(host)}/docs 를 연다`)],
  ["본문 링크의 포트와 조사", (host) => textProblems(`https://${inUrl(host)}:8443를 연다`)],
  ["마크다운 링크", (host) => textProblems(`[안내](https://${inUrl(host)}/docs)를 연다`)],
  ["근거 링크", (host) => linkProblems(`https://${inUrl(host)}/docs`).filter((p) => p !== "비공개 목적지")],
  ["인라인 코드", (host) => textProblems(`\`${host}\` 를 쓴다`)],
  ["인라인 코드의 링크", (host) => textProblems(`\`https://${inUrl(host)}:8443\` 를 쓴다`)],
  [
    "코드 블록",
    (host) => {
      const verdict = checkText(["```bash", `curl https://${inUrl(host)}:8443`, `ping ${host}`, "```"].join("\n"))
      return verdict.verdict === "pass" ? [] : verdict.reasons
    },
  ],
]

for (const [place, problems] of PLACES) {
  test(`${place} 자리에서 밖에서 접속할 수 없는 주소를 막고 나머지는 통과시킨다`, () => {
    for (const host of BLOCKED_HOSTS) assert.deepEqual(problems(host), ["사내 주소"], host)
    for (const host of ALLOWED_HOSTS) assert.deepEqual(problems(host), [], host)
  })
}

test("점으로 시작하는 도메인과 가운데에 사내 라벨이 든 호스트를 본문에서 막는다", () => {
  for (const text of [
    "쿠키 도메인은 .wiki.corp 다",
    "NO_PROXY 에 .svc.lan 을 넣는다",
    "(.wiki.lan)",
    "`.team.internal` 을 쓴다",
    "`.a.wiki.local` 을 쓴다",
    "쿠키 도메인은 .wiki.local 다",
    "`.wiki.local` 을 쓴다",
    "git.corp.example.com.conf 를 고친다",
    "`sites/git.corp.example.com.conf` 를 고친다",
    "a.wiki.lan.yaml 을 고친다",
    "git.corp.example.com 을 연다",
    "wiki.internal.example.com 을 연다",
    "wiki.lan.example.com 을 연다",
    "`git.corp.example.com` 을 연다",
    "https://git.corp.example.com/a 를 연다",
    "`https://git.corp.example.com:8443` 을 연다",
    "https://settings.local.json/ 을 연다",
    "wiki.lan.home 을 연다",
    "subversion 10.1.2.3 에 접속한다",
    "확인한다.10.1.2.3 이다",
  ])
    assert.deepEqual(textProblems(text), ["사내 주소"], text)
  assert.deepEqual(checkText("```\ngit clone git.corp.example.com\n```"), { verdict: "blocked", reasons: ["사내 주소"] })
  assert.deepEqual(linkProblems("https://git.corp.example.com/a"), [], "근거 링크는 도메인의 끝만 본다")
})

test("버전 번호, 파일 이름, 속성 이름은 사내 주소로 보지 않는다", () => {
  for (const text of [
    "버전 10.1.2.3 을 쓴다",
    "버전은 10.1.2.3 이다",
    "version: 10.1.2.3",
    "v10.1.2.3 을 쓴다",
    "10.1.2.3 버전을 쓴다",
    "1.10.1.2.3 을 쓴다",
    "settings.local.json 을 고친다",
    "`.claude/settings.local.json` 을 고친다",
    "CLAUDE.local.md 를 읽는다",
    "`.env.local` 을 만든다",
    "config/.env.local 을 만든다",
    "application.local.properties 와 app.internal.yaml 을 읽는다",
    "~/.local/bin 에 둔다",
    "user.home 속성을 읽는다",
    "시각은 12:30:45 이다",
    "http://localhost:3000 을 연다",
    "`http://127.0.0.1:8080/health` 를 부른다",
  ])
    assert.deepEqual(textProblems(text), [], text)
})

test("표준 사설 대역 자체의 설명은 통과시키고 더 잘게 나눈 대역과 다른 꼴로 적은 주소는 막는다", () => {
  for (const range of ["10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16", "169.254.0.0/16", "100.64.0.0/10", "fc00::/7", "fe80::/10"]) {
    for (const text of [`${range} 는 사설 대역이다`, `\`${range}\`은 밖에서 접속할 수 없다`]) assert.deepEqual(textProblems(text), [], text)
  }
  for (const text of [
    "10.20.0.0/16 을 쓴다",
    "10.0.0.0/24 를 쓴다",
    "10.0.0.0 을 쓴다",
    "fd12:3456::/48 을 쓴다",
    "10.0.0.0/8 안의 10.1.2.3 이다",
    "10.1.2.3-10.1.2.9 를 쓴다",
    "deploy@10.1.2.3 에 접속한다",
    "`*.wiki.corp` 를 쓴다",
    "fe80::1%en0 이다",
    "::ffff:10.1.2.3 이다",
  ])
    assert.deepEqual(textProblems(text), ["사내 주소"], text)
  // URL 은 같은 주소를 숫자 하나, 이름 끝의 점, IPv4 를 담은 IPv6 로도 받는다
  for (const url of ["https://2886730500/", "https://wiki.lan./", "https://[::ffff:10.1.2.3]/", "https://wiki/", "https://nas.home/"]) assert.deepEqual(linkProblems(url), ["사내 주소"], url)
})
