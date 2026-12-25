// hs_survey.ts 가 홈서버 후보를 읽기 전용으로 모으는지 본다(스펙 REQ5, REQ8, REQ9, REQ10).
// homeserver-cleanup 의 판정 사례(이미지 이름 풀기, 설정 이미지, 백업 규칙)를 옮겼다. 값은 모두 가상이다.

import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { describe, test } from "node:test"
import { Repo, Sandbox, write } from "./helpers.ts"
import { DAY, fakeProc, hermesDb, nowSec, sampleConfig } from "./hs-helpers.ts"
import { backupRules, configuredImages, parseLinked, ruleFor, slashless } from "../scripts/hs_survey.ts"
import { isConfigured, parseRef } from "../scripts/lib/image_refs.ts"

describe("이미지 판정(homeserver-cleanup 에서 옮김)", () => {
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

describe("백업 규칙(homeserver-cleanup 에서 옮김)", () => {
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

  test("보관 규칙 표의 한글이 풀려(NFD) 있어도 규칙을 읽고, 표에 깨지거나 보이지 않는 글자가 있으면 읽지 못한 것으로 본다", () => {
    const nfd = backupRules(md.normalize("NFD"), "백업")
    assert.equal(ruleFor("db", nfd)?.keep, "최신 7개")
    assert.equal(ruleFor("사진", backupRules(md.replace("`db/`", "`사진/`".normalize("NFD")), "백업"))?.keep, "최신 7개")
    assert.equal(ruleFor("사진".normalize("NFD"), backupRules(md.replace("`db/`", "`사진/`"), "백업"))?.keep, "최신 7개")
    for (const char of ["\u200B", "\uFFFD", "\0"]) assert.deepEqual(backupRules(md.replace("`db", `\`d${char}b`), "백업"), [], JSON.stringify(char))
    assert.equal(backupRules(`${md}\u200B`, "백업").length, nfd.length, "다른 절의 글자는 보지 않는다")
    assert.equal(backupRules(md.replace("\n\n|", "\n\n👩\u200D💻 담당\n\n|"), "백업").length, nfd.length, "표가 아닌 줄의 글자는 보지 않는다")
    assert.equal(backupRules(md, "백업".normalize("NFD")).length, nfd.length, "절 이름도 맞춰 읽는다")
    const bare = "\n## 백업\n| `사진` | a | b | 최신 1개 |\n"
    assert.ok(slashless(bare.normalize("NFD"), "백업", "사진") && slashless(bare, "백업".normalize("NFD"), "사진".normalize("NFD")))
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

// 가상 홈서버 하나를 만든다. 저장소, 워크트리, 백업, 휴지통, Hermes 세션, 가짜 /proc
function homeserver(opts: { worktreeBusy?: boolean; unreadable?: boolean; linkedFails?: boolean } = {}) {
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

function survey(h: ReturnType<typeof homeserver>, extra: string[] = []) {
  const r = h.box.run("hs_survey", ["--config", h.cfgFile, "--no-check-prs", ...extra], { env: h.box.env({ HS_ROOT: h.box.root }) })
  assert.equal(r.code, 0, r.stderr)
  return JSON.parse(r.stdout)
}

describe("hs_survey 명령", () => {
  test("설정에 적은 항목의 절만 나온다(REQ3)", () => {
    const h = homeserver()
    const s = survey(h, ["--no-fetch"])
    assert.deepEqual(Object.keys(s).sort(), ["backups", "configured_refs", "git", "hermes", "sessions"])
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
    const h = homeserver()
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
    const h = homeserver()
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
    const h = homeserver()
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

  test("보관 규칙 표에 보이지 않는 글자가 있으면 몇 번째 줄인지 알리고 백업 조사는 실패다(REQ3)", () => {
    const h = homeserver()
    const doc = join(h.cfg.checkout, "docs/rules.md")
    writeFileSync(doc, readFileSync(doc, "utf8").replace("`db/`", "`d\u200Bb/`"))
    const line =
      readFileSync(doc, "utf8")
        .split("\n")
        .findIndex((l) => l.includes("\u200B")) + 1
    assert.ok(survey(h, ["--no-fetch"]).backups.error.includes(`${line}번째 줄에 보이지 않는 글자(U+200B)가 있다`))
  })

  test("조사 전후로 파일 목록이 같다(REQ5)", () => {
    const h = homeserver()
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
    const h = homeserver()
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
    const s = survey(homeserver({ linkedFails: true }), ["--no-fetch"])
    assert.match(s.hermes.linked_error, /연결 세션 조회 실패/)
  })

  test("머지된 브랜치와 워크트리가 후보이고 현재 브랜치는 후보가 아니다(REQ9)", () => {
    const s = survey(homeserver(), ["--no-fetch"])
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
    const s = survey(homeserver({ worktreeBusy: true }), ["--no-fetch"])
    assert.deepEqual(s.git.repos[0].worktrees, [])
  })

  test("같은 사용자의 cwd 를 읽지 못하면 확인하지 못함으로 두고 지우지 않는다(REQ9)", () => {
    const s = survey(homeserver({ unreadable: true }), ["--no-fetch"])
    assert.match(s.git.cwd_check, /확인하지 못함\(같은 사용자 프로세스 1개의 cwd 를 읽지 못함: mine\./)
    assert.deepEqual(s.git.repos[0].worktrees, [])
  })

  test("운영 checkout 의 fetch 는 잠금을 얻지 못하면 그 저장소만 건너뛴다(REQ5)", () => {
    const h = homeserver()
    write(h.cfg.lock, "")
    assert.equal(survey(h).git.repos[0].fetch, "잠금 실패")
    rmSync(h.cfg.lock)
    assert.match(survey(h).git.repos[0].fetch, /^실패: .*origin/, "잠금 파일이 없으면 만들지 않고 잠금 없이 받는다")
  })

  test("조사만 하는 저장소는 유지 항목까지 모두 보인다", () => {
    const h = homeserver()
    h.cfg.repos[0].survey_only = true
    writeFileSync(h.cfgFile, JSON.stringify(h.cfg))
    const s = survey(h, ["--no-fetch"])
    assert.equal(s.git.repos[0].survey_only, true)
    assert.ok(s.git.repos[0].branches.some((b: any) => b.name === "main"))
  })
})
