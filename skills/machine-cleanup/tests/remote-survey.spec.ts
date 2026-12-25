// remote_survey.ts 가 서버의 후보를 읽기 전용으로 모으는지 본다(스펙 REQ5, REQ8, REQ9, REQ10).
// 옛 서버 정리 스킬의 판정 사례(이미지 이름 풀기, 설정 이미지, 백업 규칙)를 옮겼다. 값은 모두 가상이다.

import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { describe, test } from "node:test"
import { Repo, Sandbox, write } from "./helpers.ts"
import { DAY, fakeProc, hermesDb, nowSec, sampleConfig } from "./server-samples.ts"
import { backupRules, configuredImages, parseLinked, ruleFor, sectionProblem, slashless } from "../scripts/remote_survey.ts"
import { isConfigured, parseRef } from "../scripts/lib/image_refs.ts"

describe("이미지 판정", () => {
  test("레지스트리 포트의 콜론은 태그로 읽지 않고, 태그와 digest 를 나눈다", () => {
    assert.deepEqual(parseRef("localhost:5000/app"), ["localhost:5000/app", null, null])
    assert.deepEqual(parseRef("node:22-slim@sha256:abc"), ["node", "22-slim", "sha256:abc"])
  })

  test("Compose 기본값, Dockerfile 의 FROM, settings 의 image, 내용 해시 태그를 지금 쓰는 이미지로 본다", () => {
    const box = new Sandbox("hss-")
    const root = join(box.root, "checkout")
    write(
      join(root, "services/app/compose.yaml"),
      "services:\n  app:\n    image: ${APP_IMAGE:-ghcr.io/me/app:1}\n  job:\n    image: ghcr.io/me/job:${JOB_TAG:?태그}\n  gone:\n    image: ${GONE_IMAGE:?없음}\n",
    )
    write(join(root, "services/app/.env"), "JOB_TAG=abc\n")
    write(join(root, "services/app/Dockerfile"), "FROM --platform=linux/amd64 python:3.12@sha256:aaa AS base\n")
    write(join(root, "services/app/settings.json"), '{"image": "browser:v2"}')
    write(join(root, "services/ci/Dockerfile"), "FROM alpine\n")
    write(join(root, "services/ci/start.sh"), "a\n")
    const { refs, unresolved, problems } = configuredImages(root, {
      compose: ["services/*/compose.yaml"],
      dockerfile: ["services/*/Dockerfile"],
      settings: ["services/*/settings.json"],
      content_tags: [{ name: "ci-image", files: ["services/ci/Dockerfile", "services/ci/start.sh"], length: 12 }],
    })
    const ci = createHash("sha256").update("FROM alpine\na\n").digest("hex").slice(0, 12)
    assert.deepEqual([unresolved, problems], [["${GONE_IMAGE:?없음}"], []])
    assert.deepEqual([...refs].sort(), ["alpine", "browser:v2", `ci-image:${ci}`, "ghcr.io/me/app:1", "ghcr.io/me/job:abc", "python:3.12@sha256:aaa"].sort())
  })

  test("digest 로 고정한 설정은 태그가 없는 이미지와도 맞고, 태그만 같고 digest 가 다르면 맞지 않는다", () => {
    const refs = ["python:3.12@sha256:aaa"]
    assert.ok(isConfigured([], ["python@sha256:aaa"], refs))
    assert.ok(!isConfigured(["python:3.12"], ["python@sha256:bbb"], refs))
  })
})

describe("백업 규칙", () => {
  const md =
    "## 백업\n\n| 용도 | 무엇을 담나 | 만드는 것 | 보관 |\n| --- | --- | --- | --- |\n" +
    "| `db/` | 덤프 | backup-db.sh | 최신 7개 |\n| `deploy-{서비스}/` | 구성 | deploy.sh | 서비스별 최신 5개 |\n" +
    "| `deploy-web/` | 구성 | deploy-web.sh | 매일 정리가 최신 5개 |\n| `{서비스}-full-upgrade/` | 사본 | 사람 | 사람이 지운다 |\n\n## 다음 절\n| `other/` | a | b | c |\n"

  test("`{서비스}` 자리는 아무 이름과 맞고 자리가 없는 용도를 먼저 본다. 표에 없는 용도는 규칙이 없다", () => {
    const rules = backupRules(md, "백업")
    assert.equal(ruleFor("db", rules)?.keep, "최신 7개")
    assert.equal(ruleFor("deploy-web", rules)?.keep, "매일 정리가 최신 5개")
    assert.equal(ruleFor("deploy-npm", rules)?.keep, "서비스별 최신 5개")
    assert.equal(ruleFor("mysql-full-upgrade", rules)?.keep, "사람이 지운다")
    assert.equal(ruleFor("other", rules), null)
    assert.equal(ruleFor("dbx", rules), null)
    assert.ok(slashless("\n## 백업\n| `dbx` | a | b | 최신 1개 |\n## 끝\n| `y` |\n", "백업", "dbx"))
    assert.ok(!slashless("\n## 백업\n| `dbx` | a | b | 최신 1개 |\n## 끝\n| `y` |\n", "백업", "y"))
  })

  test("보관 규칙 표의 한글이나 설정의 절 이름이 풀려(NFD) 있어도 규칙을 읽는다", () => {
    const nfd = backupRules(md.normalize("NFD"), "백업")
    assert.equal(ruleFor("db", nfd)?.keep, "최신 7개")
    assert.equal(ruleFor("사진", backupRules(md.replace("`db/`", "`사진/`".normalize("NFD")), "백업"))?.keep, "최신 7개")
    assert.equal(ruleFor("사진".normalize("NFD"), backupRules(md.replace("`db/`", "`사진/`"), "백업"))?.keep, "최신 7개")
    assert.equal(backupRules(md, "백업".normalize("NFD")).length, nfd.length, "절 이름도 맞춰 읽는다")
    const bare = "\n## 백업\n| `사진` | a | b | 최신 1개 |\n"
    assert.ok(slashless(bare.normalize("NFD"), "백업", "사진") && slashless(bare, "백업".normalize("NFD"), "사진".normalize("NFD")))
  })

  const table = (key: string, keep: string): string => `| 용도 | a | b | 보관 |\n| --- | --- | --- | --- |\n| \`${key}/\` | a | b | ${keep} |\n`

  test("다음 `## ` 절의 표를 이 절의 규칙으로 읽지 않는다", () => {
    const text = `## 백업\n\n${table("{서비스}", "최신 7개")}\n## 예전\n\n${table("ops", "명시적 정리로 최신 1개")}| \`bare\` | a | b | 최신 1개 |\n`
    assert.equal(ruleFor("ops", backupRules(text, "백업"))?.keep, "최신 7개")
    assert.ok(!slashless(`\n${text}`, "백업", "bare"))
  })

  test("절이 끝난 뒤 다음 `## ` 절 앞이나 제목이 같은 다른 절에 읽지 않은 규칙이 있으면 그 줄을 알리며 막는다", () => {
    const db = table("db", "최신 7개")
    const release = table("release", "최신 3개")
    for (const next of ["# 배포본", "##\t배포본", "##", "### 배포본", "## 다른 절\n\n## 백업", "## 다른 절\n\n### 백업"]) {
      const text = `## 백업\n\n${db}\n${next}\n\n${release}`
      const at = text.split("\n").findIndex((line) => line.includes("release/")) + 1
      assert.deepEqual(backupRules(text, "백업"), [], next)
      assert.match(sectionProblem(text, "백업")!, new RegExp(`^${at}번째 줄의 규칙.*규칙 줄은 절 안에 남긴다`), next)
    }
    // 앞에 있는 같은 제목의 절도 본다
    assert.match(sectionProblem(`# 백업\n\n${release}\n## 백업\n\n${db}`, "백업")!, /^5번째 줄의 규칙/)
    // 규칙 꼴의 줄이 없으면 막지 않는다
    assert.equal(backupRules(`# 백업\n\n안내\n\n## 백업\n\n${db}\n# 부록\n\n| a | b |\n`, "백업").length, 1)
  })

  test("줄 끝이 CRLF 인 문서도 같은 규칙으로 읽고 막는다", () => {
    const text = `## 백업\n\n${table("db", "최신 7개")}\n## 예전\n\n${table("ops", "최신 1개")}`
    const crlf = (t: string): string => t.replaceAll("\n", "\r\n")
    assert.deepEqual(backupRules(crlf(text), "백업"), backupRules(text, "백업"))
    assert.equal(backupRules(crlf(text), "백업").length, 1)
    assert.match(sectionProblem(crlf(text.replace("## 예전", "# 예전")), "백업")!, /^11번째 줄의 규칙/)
  })

  test("하위 제목 아래에 규칙이 더 있으면 일부만 읽지 않고 표를 읽지 못한 것으로 본다", () => {
    for (const next of ["### 배포", "#### 배포", "배포\n===", "배포\n---"]) {
      const text = `## 백업\n\n${table("db", "최신 7개")}\n${next}\n\n${table("ops", "매일 정리가 최신 5개")}`
      assert.deepEqual(backupRules(text, "백업"), [], next)
      assert.deepEqual(backupRules(`## 백업\n\n${next}\n\n${table("ops", "최신 5개")}`, "백업"), [], next)
    }
    // 규칙이 없는 하위 절은 막지 않는다. 다음 `##` 절의 표도 상관없다
    const plain = `## 백업\n\n${table("db", "최신 7개")}\n### 복구\n\n| 순서 | 할 일 |\n| --- | --- |\n| 1 | 멈춘다 |\n\n## 예전\n\n${table("ops", "최신 1개")}`
    assert.deepEqual(
      backupRules(plain, "백업").map((r) => r.key),
      ["db"],
    )
  })

  test("보관 규칙 절에 코드 블록, HTML, 제목이 아닐 수 있는 `#` 줄이 있으면 절의 끝을 정하지 않고 그 줄을 알리며 막는다", () => {
    const unsure = [
      "```sh\n# 매일 3시\nprune\n```",
      "```sh\nrestore\n```",
      "- ```sh\n  # 매일 3시\n  ```",
      "~~~\n```\n# x\n```\n~~~",
      "<!--\n# 예전\n-->",
      "<pre>\n# 예전\n</pre>",
      "<details>\n<summary>cron</summary>\n# 매일 3시\n</details>",
      "<div>\n# 매일\n</div>",
      "<code>\n# 매일\n</code>",
      "</details>",
      "- <!--\n# 예전\n-->",
      "> <div>\n# 예전\n",
      "1. ```sh\n# 매일\n```",
      "#524 업무에서 정했다",
      "##\u00A0예전",
      "    # 매일",
      " ## 예전",
    ]
    for (const middle of unsure) {
      const text = `# 운영\n\n## 백업\n\n${table("db", "최신 7개")}\n${middle}\n\n${table("ops", "매일 정리가 최신 5개")}`
      assert.deepEqual(backupRules(text, "백업"), [], middle)
      assert.match(sectionProblem(text, "백업")!, /^9번째 줄 때문에.*규칙 줄은 절 안에 남긴다/, middle)
    }
    // 절 밖에 있는 것은 상관없다
    const outside = `<b>안내</b>\n\n## 백업\n\n${table("db", "최신 7개")}\n## 복구\n\n\`\`\`sh\n# 복구\n\`\`\`\n\n| \`app\` | 8080 |\n`
    assert.equal(sectionProblem(outside, "백업"), null)
    assert.equal(backupRules(outside, "백업").length, 1)
    assert.ok(!slashless(outside, "백업", "app"))
  })

  test("규칙 줄이나 문장의 중간에 `<db>`, `<br>`, 주석, 링크가 있어도 막지 않고 규칙을 모두 읽는다", () => {
    for (const cell of ["`pg_dump <db>`", "덤프<br>매일", "덤프 <!-- 메모 -->", "덤프 <!--", "<https://example.com>", "a ``` b"]) {
      const text = `## 백업\n\n복구는 \`restore <file>\` 로 한다. ${cell}\n\n| 용도 | a | b | 보관 |\n| --- | --- | --- | --- |\n| \`db/\` | a | ${cell} | 매일 정리가 최신 7개 |\n| \`ops/\` | ${cell} | b | 최신 5개 |\n\n## 예전\n\n${table("old", "최신 1개")}`
      assert.equal(sectionProblem(text, "백업"), null, cell)
      assert.deepEqual(
        backupRules(text, "백업").map((r) => r.key),
        ["db", "ops"],
        cell,
      )
    }
  })

  test("하위 제목 아래의 규칙 때문에 막을 때 읽지 않은 규칙의 줄을 알린다", () => {
    const text = `## 백업\n\n${table("db", "최신 7개")}\n### 배포\n\n${table("ops", "최신 5개")}`
    assert.match(sectionProblem(text, "백업")!, /^11번째 줄의 규칙.*규칙 줄은 절 안에 남긴다/)
  })

  test("하위 제목 아래에 끝의 `/` 없이 적은 용도도 `/` 를 빠뜨린 것으로 알아본다", () => {
    const text = `## 백업\n\n${table("db", "최신 7개")}\n### 배포\n\n| \`ops\` | a | b | 매일 정리가 최신 5개 |\n\n## 예전\n| \`old\` | a | b | c |\n`
    assert.ok(slashless(text, "백업", "ops"))
    assert.ok(!slashless(text, "백업", "old"))
  })

  test("절이 없으면 다른 절의 표에서 규칙을 읽지 않는다", () => {
    assert.deepEqual(backupRules("## 다른 절\n| `db/` | a | b | c |\n", "백업"), [])
  })
})

describe("메모리와 기타 해석", () => {
  test("연결 조회 출력의 탭과 줄로 나뉜 id 를 모으고 NULL 은 뺀다", () => {
    assert.deepEqual(parseLinked("a\tb\nNULL\tc\n\nb\n"), ["a", "b", "c"])
  })
})

// 가상 서버 하나를 만든다. 저장소, 워크트리, 백업, 휴지통, Hermes 세션, 가짜 /proc
function fakeServer(opts: { worktreeBusy?: boolean; unreadable?: boolean; linkedFails?: boolean } = {}) {
  const box = new Sandbox("hss-")
  const cfg = sampleConfig(box.root)
  box.fake("linked-sessions", opts.linkedFails ? [{ code: 1, stderr: "db down" }] : [{ stdout: "linked-1\tNULL\n" }])
  box.fake("flock", [{ code: 75 }])
  // 운영 checkout: main 하나, 머지된 브랜치 하나, 머지된 워크트리 하나
  const repo = new Repo(cfg.checkout)
  repo.commit("init", 1_700_000_000)
  repo.git("branch", "merged-one")
  repo.git("branch", "feature-wt")
  repo.git("update-ref", "refs/remotes/origin/main", "HEAD")
  const wt = join(box.root, "wt-feature")
  repo.git("worktree", "add", "-q", wt, "feature-wt")
  write(join(cfg.checkout, "services/web/settings.json"), '{"image": "browser:v2"}')
  write(join(cfg.checkout, "services/web/compose.yaml"), "services:\n  web:\n    image: ghcr.io/me/web:${TAG:?태그}\n")
  write(join(cfg.checkout, "services/web/Dockerfile"), "FROM alpine\n")
  write(join(cfg.checkout, "docs/rules.md"), "## 백업\n\n| 용도 | 무엇 | 누가 | 보관 |\n| --- | --- | --- | --- |\n| `db/` | 덤프 | s | 최신 1개 |\n")
  write(join(cfg.backup.root, "db/a/x"), "aa")
  write(join(cfg.backup.root, "db/b/x"), "bb")
  write(join(cfg.backup.root, "oneoff-20261001/x"), "cc")
  const old = nowSec() - 40 * DAY
  hermesDb(join(cfg.hermes.data, "state.db"), [
    ["root-old", null, "cron", old],
    ["child-old", "root-old", "cron", old],
    ["linked-1", null, "api", old],
  ])
  hermesDb(join(cfg.hermes.data, "profiles/p1/state.db"), [["recent", null, "discord", nowSec()]])
  const uid = process.getuid!()
  fakeProc(box.root, [
    { pid: 10, uid, name: "shell", swapKb: 2048, cwd: opts.worktreeBusy ? join(wt, "sub") : box.home },
    { pid: 11, uid: uid + 1, name: "other", swapKb: 4096, cwd: null },
    ...(opts.unreadable ? [{ pid: 12, uid, name: "mine", cwd: null }] : []),
  ])
  const cfgFile = write(join(box.root, "cfg.json"), JSON.stringify(cfg))
  return { box, cfg, cfgFile, wt }
}

function survey(h: ReturnType<typeof fakeServer>, extra: string[] = []) {
  const r = h.box.run("remote_survey", ["--config", h.cfgFile, "--no-check-prs", ...extra], { env: h.box.env({ HS_ROOT: h.box.root }) })
  assert.equal(r.code, 0, r.stderr)
  return JSON.parse(r.stdout)
}

describe("remote_survey 명령", () => {
  test("설정에 적은 항목의 절만 나온다(REQ3)", () => {
    const h = fakeServer()
    const s = survey(h, ["--no-fetch"])
    assert.deepEqual(Object.keys(s).sort(), ["backups", "configured_refs", "git", "hermes", "owned_links", "sessions"])
    assert.deepEqual(s.configured_refs, { refs: ["alpine", "browser:v2"], unresolved: ["ghcr.io/me/web:${TAG:?태그}"] })
    assert.deepEqual(s.backups.rows.map((r: any) => [r.label, r.rule]).sort(), [
      ["db", "최신 1개"],
      ["oneoff-20261001", null],
    ])
    writeFileSync(h.cfgFile, JSON.stringify({ host: "h", backup: { root: h.cfg.backup.root } }))
    const part = survey(h, ["--no-fetch"])
    assert.deepEqual(Object.keys(part).sort(), ["backups", "sessions"])
    assert.ok(part.backups.rows.every((r: any) => r.rule === null) && part.backups.rules_found === false)
  })

  test("설정이 가리키는 이미지를 일부라도 읽지 못하거나 checkout 이 없으면 오류다(REQ3)", () => {
    const h = fakeServer()
    const only = () => survey(h, ["--only-images"]).configured_refs
    assert.deepEqual(only().refs, ["alpine", "browser:v2"])
    // 링크로 둔 파일은 읽고, 끊긴 링크와 읽지 못한 폴더와 .env 는 알린다
    write(join(h.box.root, "shared.yaml"), "services:\n  b:\n    image: linked:1\n")
    mkdirSync(join(h.cfg.checkout, "services/b"))
    symlinkSync(join(h.box.root, "shared.yaml"), join(h.cfg.checkout, "services/b/compose.yaml"))
    assert.ok(only().refs.includes("linked:1"))
    mkdirSync(join(h.cfg.checkout, "services/b/.env"))
    assert.match(only().error, /services\/b\/\.env 를 읽지 못했다/)
    rmSync(join(h.cfg.checkout, "services/b/.env"), { recursive: true })
    rmSync(join(h.box.root, "shared.yaml"))
    assert.match(only().error, /services\/b\/compose\.yaml 를 읽지 못했다/)
    rmSync(join(h.cfg.checkout, "services/b"), { recursive: true })
    for (const gone of ["services/web/.env", "services/gone"]) {
      symlinkSync(join(h.box.root, "없는 곳"), join(h.cfg.checkout, gone))
      assert.match(only().error, /를 읽지 못했다/, gone)
      rmSync(join(h.cfg.checkout, gone))
    }
    write(join(h.cfg.checkout, "services/web/settings.json"), "{ image: }")
    assert.match(only().error, /settings\.json 의 JSON 을 읽지 못했다/)
    rmSync(join(h.cfg.checkout, "services/web/compose.yaml"))
    assert.match(only().error, /compose 의 services\/\*\/compose\.yaml 에 맞는 파일이 없다/)
    h.cfg.checkout = join(h.box.root, "none")
    writeFileSync(h.cfgFile, JSON.stringify(h.cfg))
    assert.match(survey(h, ["--no-fetch"]).configured_refs.error, /checkout 폴더가 없다/)
  })

  test("보관 규칙 표를 읽지 못하거나 백업 루트 아래에 홈이나 checkout 이 있으면 백업 조사는 실패다(REQ3)", () => {
    const h = fakeServer()
    rmSync(join(h.cfg.checkout, "docs/rules.md"))
    assert.match(survey(h, ["--no-fetch"]).backups.error, /보관 규칙 표를 읽지 못했다/)
    const linked = join(h.box.root, "linked-backup")
    symlinkSync("/usr/lib", linked)
    h.cfg.backup.root = linked
    writeFileSync(h.cfgFile, JSON.stringify(h.cfg))
    assert.match(survey(h, ["--no-fetch"]).backups.error, /시스템 폴더나 홈 폴더를 가리킨다/)
    h.cfg.backup.root = h.box.root
    writeFileSync(h.cfgFile, JSON.stringify(h.cfg))
    const s = survey(h, ["--no-fetch"])
    assert.match(s.backups.error, /백업 루트 아래에 다른 용도의 폴더가 있다/)
    assert.deepEqual(s.backups.rows, [])
  })

  test("백업 루트 아래의 운영 폴더를 다른 방식(NFD)으로 적었거나 그 폴더가 아직 없어도 백업 조사는 실패다(REQ3)", () => {
    const h = fakeServer()
    const root = join(h.box.root, "보관")
    mkdirSync(join(root, "app"), { recursive: true })
    h.cfg.backup = { root }
    h.cfg.lock = join(root, "app/deploy.lock").normalize("NFD")
    writeFileSync(h.cfgFile, JSON.stringify(h.cfg))
    assert.match(survey(h, ["--no-fetch"]).backups.error, /백업 루트 아래에 다른 용도의 폴더가 있다/)
    const linked = join(h.box.root, "linked")
    symlinkSync(root, linked)
    h.cfg.backup = { root: `${linked}/` }
    h.cfg.lock = join(linked, "app/deploy.lock")
    writeFileSync(h.cfgFile, JSON.stringify(h.cfg))
    assert.match(survey(h, ["--no-fetch"]).backups.error, /백업 루트 아래에 다른 용도의 폴더가 있다/, "루트를 링크로 적어도 같다")
  })

  test("보관 규칙 문서 어디에든 이상한 글자가 있으면 줄을 알리고 백업만 후보로 내지 않는다. 이모지는 괜찮다(REQ3)", () => {
    const h = fakeServer()
    const doc = join(h.cfg.checkout, "docs/rules.md")
    const text = readFileSync(doc, "utf8")
    for (const spoiled of [text.replace("`db/`", "`d\u200Bb/`"), `${text}\n##\u200B 예전 백업\n`, `${text}\n설명\uFFFD\n`]) {
      writeFileSync(doc, spoiled)
      const { backups } = survey(h, ["--no-fetch"])
      assert.match(backups.refused, /docs\/rules\.md 의 \d+번째 줄에 깨졌거나 보이지 않는 글자/)
      assert.deepEqual([backups.error, backups.rows], [undefined, []], "조사 실패가 아니라 다른 정리는 막지 않는다")
    }
    writeFileSync(doc, `👩‍💻 담당\n\n${text}`)
    assert.equal(survey(h, ["--no-fetch"]).backups.rows.length, 2)
  })

  test("조사 전후로 파일 목록이 같다(REQ5)", () => {
    const h = fakeServer()
    // 가짜 실행 파일의 호출 기록은 뺀다
    const list = () =>
      readdirSync(h.box.root, { recursive: true })
        .map(String)
        .filter((p) => !p.startsWith("fakes"))
        .sort()
    const before = list()
    survey(h, ["--no-fetch"])
    assert.deepEqual(list(), before)
  })

  test("Claude·Codex 기록이 없으면 빈 목록이고, Hermes 세션과 연결 목록을 읽는다(REQ10)", () => {
    const h = fakeServer()
    const s = survey(h, ["--no-fetch"])
    assert.deepEqual(s.sessions.logs, [])
    assert.deepEqual(s.sessions.orphans.orphans, [])
    assert.deepEqual(s.hermes.linked, ["linked-1"])
    assert.deepEqual(
      s.hermes.profiles.map((p: any) => [p.profile, p.sessions.length]),
      [
        ["default", 3],
        ["p1", 1],
      ],
    )
  })

  test("연결 조회가 실패하면 그 사실을 적는다", () => {
    const s = survey(fakeServer({ linkedFails: true }), ["--no-fetch"])
    assert.match(s.hermes.linked_error, /연결 세션 조회 실패/)
  })

  test("머지된 브랜치와 워크트리가 후보이고 현재 브랜치는 후보가 아니다(REQ9)", () => {
    const s = survey(fakeServer(), ["--no-fetch"])
    const repo = s.git.repos[0]
    assert.equal(repo.ops, true)
    assert.deepEqual(
      repo.branches.map((b: any) => [b.name, b.class]),
      [["merged-one", "삭제 후보(-d)"]],
    )
    assert.deepEqual(
      repo.worktrees.map((w: any) => w.class),
      ["제거 후보"],
    )
  })

  test("워크트리 안에서 도는 프로세스가 있으면 후보에서 빠진다(REQ9)", () => {
    const s = survey(fakeServer({ worktreeBusy: true }), ["--no-fetch"])
    assert.deepEqual(s.git.repos[0].worktrees, [])
  })

  test("같은 사용자의 cwd 를 읽지 못하면 확인하지 못함으로 두고 지우지 않는다(REQ9)", () => {
    const s = survey(fakeServer({ unreadable: true }), ["--no-fetch"])
    assert.match(s.git.cwd_check, /확인하지 못함\(같은 사용자 프로세스 1개의 cwd 를 읽지 못함: mine\./)
    assert.deepEqual(s.git.repos[0].worktrees, [])
  })

  test("운영 checkout 의 fetch 는 잠금을 얻지 못하면 그 저장소만 건너뛴다(REQ5)", () => {
    const h = fakeServer()
    write(h.cfg.lock, "")
    assert.equal(survey(h).git.repos[0].fetch, "잠금 실패")
    rmSync(h.cfg.lock)
    assert.match(survey(h).git.repos[0].fetch, /^실패: .*origin/, "잠금 파일이 없으면 만들지 않고 잠금 없이 받는다")
  })

  test("조사만 하는 저장소는 유지 항목까지 모두 보인다", () => {
    const h = fakeServer()
    h.cfg.repos[0].survey_only = true
    writeFileSync(h.cfgFile, JSON.stringify(h.cfg))
    const s = survey(h, ["--no-fetch"])
    assert.equal(s.git.repos[0].survey_only, true)
    assert.ok(s.git.repos[0].branches.some((b: any) => b.name === "main"))
  })
})
