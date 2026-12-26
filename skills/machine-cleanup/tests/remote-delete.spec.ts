// remote_delete.ts 가 승인한 것만, 지우기 직전에 다시 확인한 뒤 지우는지 본다(스펙 REQ7, REQ9, REQ10).

import assert from "node:assert/strict"
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, symlinkSync, utimesSync, realpathSync } from "node:fs"
import { DatabaseSync } from "node:sqlite"
import { join } from "node:path"
import { describe, test } from "node:test"
import { backupPlan, oldEntries } from "../scripts/remote_delete.ts"
import { memoryGit, Repo, Sandbox, withGhost, withoutRealpath, withUndeletable, withUnreadable, write } from "./helpers.ts"
import { applyArgs, DAY, dryArgs, fakeProc, hermesDb, nowSec, okClearance, sampleConfig } from "./server-samples.ts"

const LOCKED = { MACHINE_CLEANUP_LOCK_HELD: "1" }
// 워크트리 삭제가 받는 설정과 조사 파일
const from = (box: Sandbox, survey: string, cfg: object = {}): string[] => ["--config", write(join(box.root, "cfg.json"), JSON.stringify(cfg)), "--survey", survey]
const RULES =
  "## 백업\n\n| 용도 | 무엇 | 누가 | 보관 |\n| --- | --- | --- | --- |\n" +
  "| `ops/` | 운영 작업 | ops.sh | 결과 검토 뒤 명시적 정리로 최신 2개 |\n| `db/` | 덤프 | s | 최신 7개 |\n| `mixed/` | 구성 | d.sh | 명시적 정리로 서비스별 최신 1개 |\n"

describe("백업(REQ7)", () => {
  test("용도 이름 꼴이 아니거나 링크면 거부하고, 승인한 용도만 지운다", () => {
    const box = new Sandbox("hsd-")
    const cfg = sampleConfig(box.root)
    const cfgFile = write(join(box.root, "cfg.json"), JSON.stringify(cfg))
    write(join(cfg.checkout, cfg.backup.rules), RULES)
    write(join(cfg.backup.root, "oneoff/x"), "x")
    write(join(cfg.backup.root, "keep/x"), "x")
    const r = box.run("remote_delete", ["backup", "--config", cfgFile, ...applyArgs(box, "oneoff", "../keep", "")], { env: box.env(LOCKED) })
    assert.equal(r.code, 1)
    assert.ok(!existsSync(join(cfg.backup.root, "oneoff")))
    assert.ok(existsSync(join(cfg.backup.root, "keep/x")))
  })

  // 가상 백업 루트. ops 는 명시적 정리로 최신 2개, db 는 매일 정리가 소유, mixed 는 한 폴더에 서비스가 섞인 명시적 정리다
  function backups() {
    const box = new Sandbox("hsd-")
    const cfg = sampleConfig(box.root)
    const cfgFile = write(join(box.root, "cfg.json"), JSON.stringify(cfg))
    write(join(cfg.checkout, cfg.backup.rules), RULES)
    const base = nowSec() - 10 * DAY
    for (const [i, name] of ["d1", "d2", "d3", "d4"].entries()) {
      const dir = join(cfg.backup.root, "ops", name)
      write(join(dir, "x"), name)
      utimesSync(dir, base + i * DAY, base + i * DAY)
    }
    write(join(cfg.backup.root, "db/a/x"), "a")
    write(join(cfg.backup.root, "mixed/a/x"), "a")
    const run = (args: string[]) => box.run("remote_delete", ["backup", "--config", cfgFile, ...args], { env: box.env(LOCKED) })
    return { box, cfg, run, ops: (name: string) => join(cfg.backup.root, "ops", name) }
  }

  test("--keep N 이면 최신 N개를 남기고 오래된 항목만 지운다(묶음 8)", () => {
    const b = backups()
    const dry = b.run(["--keep", "2", ...dryArgs(b.box, "ops")])
    assert.equal(dry.code, 0, dry.stderr)
    assert.match(dry.stdout, /남김 ops: 최신 2개, 지울 것 2개/)
    assert.match(dry.stdout, /지울 것 .*ops\/d1\n지울 것 .*ops\/d2\n/)
    assert.ok(existsSync(b.ops("d1")))
    const done = b.run(["--keep", "2", ...applyArgs(b.box, "ops")])
    assert.equal(done.code, 0, done.stderr)
    assert.deepEqual(
      ["d1", "d2", "d3", "d4"].map((n) => existsSync(b.ops(n))),
      [false, false, true, true],
    )
    assert.ok(existsSync(join(b.cfg.backup.root, "ops")))
  })

  test("승인한 뒤 생기거나 바뀐 백업은 폴더째 지우기에서도 --keep 에서도 남긴다", () => {
    const b = backups()
    const oneoff = join(b.cfg.backup.root, "oneoff")
    write(join(oneoff, "1.dump"), "x")
    const args = [["oneoff"], ["ops"]].map((items) => applyArgs(b.box, ...items).map((a) => (a.endsWith("clearance.json") ? write(join(b.box.root, `${items[0]}.json`), readFileSync(a, "utf8")) : a)))
    write(join(oneoff, "2-new.dump"), "x")
    const whole = b.run(args[0])
    assert.match(whole.stdout, /남김 oneoff: 조사 뒤 생기거나 바뀐 항목이 있다\(2-new\.dump\)/)
    assert.ok(existsSync(join(oneoff, "1.dump")))
    utimesSync(b.ops("d1"), nowSec() - 9.5 * DAY, nowSec() - 9.5 * DAY)
    const keep = b.run(["--keep", "2", ...args[1]])
    assert.match(keep.stdout, /남김 .*ops\/d1: 조사 뒤 생기거나 바뀌었다/)
    assert.deepEqual([existsSync(b.ops("d1")), existsSync(b.ops("d2"))], [true, false])
  })

  test("폴더 안쪽 깊은 곳에 새로 생긴 백업도 알아채고 남긴다", () => {
    const b = backups()
    const deep = join(b.cfg.backup.root, "oneoff/daily/2026-12")
    write(join(deep, "1.dump"), "x")
    const args = applyArgs(b.box, "oneoff")
    write(join(deep, "2.dump"), "x")
    assert.match(b.run(args).stdout, /남김 oneoff: .*\(daily\)/)
    assert.ok(existsSync(join(deep, "2.dump")))
  })

  test("owned_paths 가 소유한 백업은 루트를 다르게 적거나 링크로 적어도 지우지 않는다", () => {
    const box = new Sandbox("hsd-")
    const cfg = sampleConfig(box.root)
    const root = cfg.backup.root
    write(join(root, "db/a"), "x")
    const linked = join(box.root, "linked")
    symlinkSync(root, linked)
    delete cfg.backup.rules
    delete cfg.backup.section
    for (const [at, owned] of [
      [`${root}/`, `${root}/db`],
      [linked, `${root}/db`],
      [root, `${linked}/db/a`],
    ]) {
      const cfgFile = write(join(box.root, "cfg.json"), JSON.stringify({ ...cfg, backup: { root: at }, owned_paths: [{ path: owned, owner: "타이머" }] }))
      const r = box.run("remote_delete", ["backup", "--config", cfgFile, ...applyArgs(box, "db")], { env: box.env(LOCKED) })
      assert.match(r.stderr, /거부 db: 타이머 가 소유한다/, at)
      assert.equal(r.code, 1, at)
      assert.ok(existsSync(join(root, "db/a")))
    }
  })

  test("owned_paths 와 백업 루트의 한글이 다른 방식(NFC, NFD)으로 저장됐어도 소유한 백업을 지우지 않는다", () => {
    const box = new Sandbox("hsd-")
    const cfg = sampleConfig(box.root)
    delete cfg.backup.rules
    delete cfg.backup.section
    const root = join(box.root, "보관")
    write(join(root, "db/a"), "x")
    const cfgFile = write(join(box.root, "cfg.json"), JSON.stringify({ ...cfg, backup: { root }, owned_paths: [{ path: `${root}/db`.normalize("NFD"), owner: "타이머" }] }))
    const r = box.run("remote_delete", ["backup", "--config", cfgFile, ...applyArgs(box, "db")], { env: box.env(LOCKED) })
    assert.match(r.stderr, /거부 db: 타이머 가 소유한다/)
    assert.ok(existsSync(join(root, "db/a")))
  })

  test("명시적 정리 용도는 --keep 이 없거나 규칙보다 적으면 폴더째 지우지 않는다(묶음 8)", () => {
    const b = backups()
    const bare = b.run([...applyArgs(b.box, "ops")])
    assert.equal(bare.code, 1)
    assert.match(bare.stderr, /거부 ops: 보관 규칙이 남길 개수를 정한다\(결과 검토 뒤 명시적 정리로 최신 2개\)\. --keep 2 으로 넘긴다/)
    const few = b.run(["--keep", "1", ...applyArgs(b.box, "ops")])
    assert.equal(few.code, 1)
    assert.match(few.stderr, /--keep 1 이 보관 규칙의 2개보다 적다/)
    assert.ok(["d1", "d2", "d3", "d4"].every((n) => existsSync(b.ops(n))))
  })

  test("자동 정리가 소유한 용도와 서비스가 섞인 용도는 거부한다", () => {
    const b = backups()
    const r = b.run(["--keep", "5", ...applyArgs(b.box, "db", "mixed")])
    assert.equal(r.code, 1)
    assert.match(r.stderr, /거부 db: 자동 정리가 소유한다\(최신 7개\)/)
    assert.match(r.stderr, /거부 mixed: 한 폴더에 여러 대상이 섞여 개수로 지우지 않는다/)
    assert.ok(existsSync(join(b.cfg.backup.root, "db/a/x")) && existsSync(join(b.cfg.backup.root, "mixed/a/x")))
  })

  test("승인 뒤 보관 규칙 표를 읽지 못하게 되면 --keep 이 있어도 지우지 않고 고칠 곳을 알린다", () => {
    for (const [spoil, why] of [
      [(doc: string) => rmSync(doc), /docs\/rules\.md 와 그 안의 "## 백업" 절을 확인한다/],
      [(doc: string) => write(doc, RULES.replace("`ops/`", "`op\u200Bs/`")), /5번째 줄에 깨졌거나 보이지 않는 글자\(U\+200B\)/],
      [(doc: string) => write(doc, `${RULES}\n##\u200B 예전 백업\n| \`ops/\` | a | b | 명시적 정리로 최신 1개 |\n`), /9번째 줄에 깨졌거나 보이지 않는 글자/],
      [(doc: string) => write(doc, RULES.replace("## 백업", "## 보관")), /"## 백업" 절을 확인한다/],
    ] as const)
      for (const keep of [[], ["--keep", "1"]]) {
        const b = backups()
        spoil(join(b.cfg.checkout, b.cfg.backup.rules))
        const r = b.run([...keep, ...applyArgs(b.box, "ops")])
        assert.equal(r.code, 1)
        assert.match(r.stderr, /거부 ops: 보관 규칙 표를 읽지 못했다/)
        assert.match(r.stderr, why)
        assert.ok(["d1", "d2", "d3", "d4"].every((n) => existsSync(b.ops(n))))
      }
  })

  test("보관 규칙 절 뒤의 `#` 제목 아래에 적힌 규칙이 지키던 백업은 미리 보기에서도 지울 것으로 내지 않는다", () => {
    const b = backups()
    write(join(b.cfg.backup.root, "release/a/x"), "x")
    const rule = (key: string, keep: string): string => `| \`${key}/\` | a | b | ${keep} |\n`
    write(join(b.cfg.checkout, b.cfg.backup.rules), `## 백업\n\n${rule("db", "최신 7개")}\n# 배포본\n\n${rule("release", "최신 3개")}`)
    for (const args of [dryArgs(b.box, "release"), applyArgs(b.box, "release")]) {
      const r = b.run(args)
      assert.equal(r.code, 1, r.stdout + r.stderr)
      assert.match(r.stderr, /거부 release: 보관 규칙 표를 읽지 못했다.*7번째 줄의 규칙/)
      assert.ok(existsSync(join(b.cfg.backup.root, "release/a/x")))
    }
  })

  test("--keep 은 backup 에만, 1 이상의 정수로 받는다", () => {
    const b = backups()
    assert.equal(b.run(["--keep", "0", "ops"]).code, 2)
    assert.equal(b.run(["--keep", "x", "ops"]).code, 2)
    assert.equal(b.box.run("remote_delete", ["hermes", "--keep", "1", "f"]).code, 2)
  })
})

describe("워크트리(REQ9)", () => {
  function setup(busy: boolean, ignored: string[] | null = []) {
    const box = new Sandbox("hsd-")
    // 메모리 git 은 무시된 파일 목록(ls-files --ignored)을 모른다. 그 호출만 대신 답하고, null 이면 실패한다
    box.builtin("git", ({ args, cwd, env }) => {
      if (!args.includes("--ignored")) return memoryGit.run(args, { cwd, env })
      return ignored === null ? { code: 128, stderr: "fatal" } : { stdout: ignored.map((p) => `${p}\0`).join("") }
    })
    const repo = new Repo(join(box.root, "ops"))
    const tip = repo.commit("init", 1_700_000_000)
    write(join(repo.dir, ".git/info/exclude"), "nested/\nlocked/\n")
    repo.git("branch", "done")
    const wt = join(box.root, "wt")
    repo.git("worktree", "add", "-q", wt, "done")
    const real = repo
      .git("worktree", "list", "--porcelain")
      .split("\n")
      .filter((l) => l.startsWith("worktree "))[1]
      .slice(9)
    fakeProc(box.root, [{ pid: 20, uid: process.getuid!(), cwd: busy ? join(real, "x") : box.home }])
    const survey = write(join(box.root, "git.json"), JSON.stringify([{ repo: repo.dir, base: "origin/main", worktrees: [{ path: real, class: "제거 후보", tip }], branches: [] }]))
    return { box, survey, real }
  }

  test("안에서 도는 프로세스가 있으면 남긴다", () => {
    const { box, survey, real } = setup(true)
    const r = box.run("remote_delete", ["worktrees", ...from(box, survey), ...applyArgs(box, real)], { env: box.env({ ...LOCKED, HS_ROOT: box.root }) })
    assert.match(r.stdout, /남김 .*: 안에서 도는 프로세스가 있다/)
    assert.ok(existsSync(real))
  })

  test("git 이 무시하는 설정 파일이 있거나 목록을 읽지 못하면 이름을 알리고 남긴다", () => {
    for (const [ignored, reason] of [
      [["node_modules/a/.env", ".env", "app/config/application-local.yml", "debug.log"], /남김 .*설정 파일이 있다\(\.env, app\/config\/application-local\.yml\)/],
      ...[
        ".env-prod",
        ".env_prod",
        "secrets/prod.txt",
        "service-account.json",
        "auth.json",
        "kubeconfig",
        "deploy/build/.env",
        "out/prod.env",
        ".envs/prod/db",
        "token.json",
        ".htpasswd",
        "app-firebase-adminsdk-x1.json",
        "firebase-adminsdk-x1.json",
        "credentials.json",
      ].map((name) => [[name], new RegExp(`설정 파일이 있다\\(${name.replaceAll(".", "\\.")}\\)`)]),
      [null, /남김 .*git 이 무시하는 파일을 확인하지 못함/],
    ] as [string[] | null, RegExp][]) {
      const { box, survey, real } = setup(false, ignored)
      const r = box.run("remote_delete", ["worktrees", ...from(box, survey), ...applyArgs(box, real)], { env: box.env({ ...LOCKED, HS_ROOT: box.root }) })
      assert.match(r.stdout, reason)
      assert.ok(existsSync(real))
    }
  })

  test("안쪽에 다른 git 저장소가 있거나 읽지 못한 폴더가 있으면 경로를 알리고 남긴다", () => {
    const { box, survey, real } = setup(false, ["nested/repo/"])
    const git = write(join(real, "nested/repo/.git/HEAD"), "ref")
    const run = () => box.run("remote_delete", ["worktrees", ...from(box, survey), ...applyArgs(box, real)], { env: box.env({ ...LOCKED, HS_ROOT: box.root }) })
    assert.ok(run().stdout.includes(`남김 ${real}: 다른 git 저장소가 들어 있다: ${join(real, "nested/repo/.git")}`))
    assert.ok(existsSync(git))
    const check = box.run("check_worktree", [real])
    assert.equal(check.code, 1)
    assert.ok(check.stdout.includes("다른 git 저장소가 들어 있다"), check.stdout)

    const other = setup(false)
    const locked = join(other.real, "locked")
    write(join(locked, "a"), "x")
    withUnreadable(locked, () => {
      const r = other.box.run("remote_delete", ["worktrees", ...from(other.box, other.survey), ...applyArgs(other.box, other.real)], { env: other.box.env({ ...LOCKED, HS_ROOT: other.box.root }) })
      assert.ok(r.stdout.includes(`하위 폴더를 읽지 못함: ${locked}`), r.stdout)
    })
    assert.ok(existsSync(locked))
  })

  test("안쪽에 bare 저장소가 있으면 경로를 알리고 남긴다", () => {
    const { box, survey, real } = setup(false)
    const store = join(real, "nested/store.git")
    const head = write(join(store, "HEAD"), "ref")
    for (const name of ["objects", "refs"]) mkdirSync(join(store, name))
    const why = `남김 ${real}: 다른 git 저장소가 들어 있다: ${store}\n`
    const r = box.run("remote_delete", ["worktrees", ...from(box, survey), ...applyArgs(box, real)], { env: box.env({ ...LOCKED, HS_ROOT: box.root }) })
    assert.ok(r.stdout.includes(why), r.stdout)
    assert.ok(existsSync(head))
    assert.deepEqual(box.run("check_worktree", [real]), { code: 1, stdout: why, stderr: "" })
  })

  test("check_worktree 는 설정 파일이 있으면 남기고, 없으면 지워도 된다고 하며, 폴더가 아니면 2 다", () => {
    const kept = setup(false, [".env"])
    const held = kept.box.run("check_worktree", [kept.real])
    assert.equal(held.code, 1)
    assert.ok(held.stdout.includes("설정 파일이 있다(.env)"), held.stdout)
    const free = setup(false)
    assert.deepEqual(free.box.run("check_worktree", [free.real]), { code: 0, stdout: `지워도 됨 ${free.real}\n`, stderr: "" })
    assert.equal(free.box.run("check_worktree", [join(free.box.root, "none")]).code, 2)
  })

  test("check_worktree 에 경로를 주지 않으면 지워도 된다고 하지 않고 2 다", () => {
    const { box } = setup(false)
    const done = box.run("check_worktree", [])
    assert.equal(done.code, 2)
    assert.equal(done.stdout, "")
    assert.equal(box.run("check_worktree", ["-h"]).code, 0)
  })

  test("다시 만들 수 있는 무시 파일만 있으면 지운다", () => {
    const { box, survey, real } = setup(false, [
      "node_modules/a/config.json",
      "build/application.yml",
      "debug.log",
      ".DS_Store",
      ".mypy_cache/a/settings.json",
      ".dart_tool/package_config.json",
      ".terraform/a.tfstate",
      ".tox/a/config.py",
      "vendor/a/config.yml",
    ])
    const r = box.run("remote_delete", ["worktrees", ...from(box, survey), ...applyArgs(box, real)], { env: box.env({ ...LOCKED, HS_ROOT: box.root }) })
    assert.equal(r.code, 0, r.stderr)
    assert.ok(!existsSync(real))
  })

  test("쓰는 프로세스가 없으면 지운다. 승인 파일에 있어도 조사 파일에 없는 경로는 거부한다", () => {
    const { box, survey, real } = setup(false)
    const r = box.run("remote_delete", ["worktrees", ...from(box, survey), ...applyArgs(box, real, join(box.root, "other"))], { env: box.env({ ...LOCKED, HS_ROOT: box.root }) })
    assert.equal(r.code, 1)
    assert.match(r.stdout, /지움 /)
    assert.match(r.stderr, /거부 .*other: 조사 파일의 제거 후보가 아니다/)
    assert.ok(!existsSync(real))
  })
})

// 가짜 Hermes 삭제: 그 profile DB 에서 세션과 자식을 지운다
const HERMES_DELETE = `
const { DatabaseSync } = require('node:sqlite')
const [profile, session] = process.argv.slice(2)
const data = process.env.FAKE_HERMES_DATA
const db = new DatabaseSync(profile === 'default' ? data + '/state.db' : data + '/profiles/' + profile + '/state.db')
db.prepare('DELETE FROM sessions WHERE id = ? OR parent_session_id = ?').run(session, session)
db.close()
`

describe("Hermes 세션(REQ10)", () => {
  function setup() {
    const box = new Sandbox("hsd-")
    const cfg = sampleConfig(box.root)
    const cfgFile = write(join(box.root, "cfg.json"), JSON.stringify(cfg))
    const old = nowSec() - 40 * DAY
    const db = join(cfg.hermes.data, "state.db")
    hermesDb(db, [
      ["a", null, "cron", old],
      ["a1", "a", "cron", old],
      ["b", null, "api", old],
      ["linked-1", null, "api", old],
    ])
    box.script("hermes-delete", HERMES_DELETE)
    const linked = box.fake("linked-sessions", [{ stdout: "linked-1\n" }])
    const env = box.env({ ...LOCKED, FAKE_HERMES_DATA: cfg.hermes.data })
    const ids = () => {
      const d = new DatabaseSync(db, { readOnly: true })
      const out = (d.prepare("SELECT id FROM sessions ORDER BY id").all() as any[]).map((r) => r.id)
      d.close()
      return out
    }
    return { box, cfgFile, db, env, linked, ids }
  }

  test("후보 트리를 지우고 연결된 세션이 남았는지 확인한다", () => {
    const h = setup()
    const r = h.box.run("remote_delete", ["hermes", "--config", h.cfgFile, ...applyArgs(h.box, "default:a")], { env: h.env })
    assert.equal(r.code, 0, r.stderr)
    assert.match(r.stdout, /연결된 세션 1개가 모두 남음/)
    assert.match(r.stdout, /세션 DB 크기 default: [\d.]+M\. 공간 회수는 Hermes 를 멈춘 점검 시간에 사용자가 한다/)
    assert.deepEqual(h.ids(), ["b", "linked-1"])
  })

  test("조사 뒤 트리 안의 세션이 연결되면 그 루트를 지우지 않는다", () => {
    const h = setup()
    h.linked.setRules([{ stdout: "linked-1\na1\n" }])
    const r = h.box.run("remote_delete", ["hermes", "--config", h.cfgFile, ...applyArgs(h.box, "default:a")], { env: h.env })
    assert.match(r.stdout, /건너뜀 default:a/)
    assert.deepEqual(h.ids(), ["a", "a1", "b", "linked-1"])
  })

  test("조사 뒤 트리 안의 세션이 최근에 활동하면 지우지 않는다", () => {
    const h = setup()
    const d = new DatabaseSync(h.db)
    d.prepare("UPDATE sessions SET last_activity_at = ? WHERE id = ?").run(nowSec(), "a1")
    d.close()
    const r = h.box.run("remote_delete", ["hermes", "--config", h.cfgFile, ...applyArgs(h.box, "default:a")], { env: h.env })
    assert.match(r.stdout, /건너뜀 default:a/)
    assert.ok(h.ids().includes("a"))
  })

  test("연결 목록을 다시 읽지 못하면 아무것도 지우지 않는다", () => {
    const h = setup()
    h.linked.setRules([{ code: 1, stderr: "db down" }])
    const r = h.box.run("remote_delete", ["hermes", "--config", h.cfgFile, ...applyArgs(h.box, "default:a", "default:b")], { env: h.env })
    assert.equal(r.code, 1)
    assert.match(r.stderr, /다시 읽기 실패로 남은 2개를 지우지 않는다/)
    assert.equal(h.ids().length, 4)
  })
})

// 연결 목록을 파일에서 읽는 가짜 조회와, 지우는 동안 다른 트리를 연결시키는 가짜 삭제
const LINKED_FROM_FILE = `
const fs = require('node:fs')
process.stdout.write(fs.readFileSync(process.env.FAKE_LINKED, 'utf8'))
`
const DELETE_AND_LINK = `
const { DatabaseSync } = require('node:sqlite')
const fs = require('node:fs')
const [profile, session] = process.argv.slice(2)
const db = new DatabaseSync(process.env.FAKE_HERMES_DATA + '/state.db')
db.prepare('DELETE FROM sessions WHERE id = ? OR parent_session_id = ?').run(session, session)
db.close()
if (session === 'a') fs.appendFileSync(process.env.FAKE_LINKED, 'b\\n')
`

describe("Hermes 세션을 루트마다 다시 확인한다(REQ10, 리뷰 P1)", () => {
  test("앞 트리를 지우는 동안 뒤 트리가 연결되면 뒤 트리는 건너뛰고 연결 세션이 남는다", () => {
    const box = new Sandbox("hsd-")
    const cfg = sampleConfig(box.root)
    const cfgFile = write(join(box.root, "cfg.json"), JSON.stringify(cfg))
    const old = nowSec() - 40 * DAY
    hermesDb(join(cfg.hermes.data, "state.db"), [
      ["a", null, "cron", old],
      ["b", null, "cron", old],
    ])
    const linked = write(join(box.root, "linked.txt"), "")
    box.script("linked-sessions", LINKED_FROM_FILE)
    box.script("hermes-delete", DELETE_AND_LINK)
    const r = box.run("remote_delete", ["hermes", "--config", cfgFile, ...applyArgs(box, "default:a", "default:b")], {
      env: box.env({ ...LOCKED, FAKE_HERMES_DATA: cfg.hermes.data, FAKE_LINKED: linked }),
    })
    assert.equal(r.code, 0, r.stderr)
    assert.match(r.stdout, /지움 default:a/)
    assert.match(r.stdout, /건너뜀 default:b/)
    assert.match(r.stdout, /연결된 세션 1개가 모두 남음/)
    const d = new DatabaseSync(join(cfg.hermes.data, "state.db"), { readOnly: true })
    assert.deepEqual(
      (d.prepare("SELECT id FROM sessions").all() as any[]).map((x) => x.id),
      ["b"],
    )
    d.close()
  })
})

// 진짜 git 을 부르고, 첫 워크트리를 지울 때 둘째 워크트리 안에서 프로세스가 시작된 것처럼 가짜 /proc 을 고친다
// 가짜 /proc 에 cwd 가 dir 인 프로세스를 하나 더한다. 지우는 도중에 그 폴더에서 프로세스가 시작된 것을 흉내 낸다
function startProc(root: string, pid: number, dir: string): void {
  const proc = join(root, "proc", String(pid))
  write(join(proc, "status"), `Name:\tnew\nUid:\t${process.getuid!()}\t0\t0\t0\n`)
  symlinkSync(dir, join(proc, "cwd"))
}

describe("워크트리 다시 확인(REQ9, 리뷰 P2)", () => {
  function setup() {
    const box = new Sandbox("hsd-")
    const repo = new Repo(join(box.root, "ops"))
    const tip = repo.commit("init", 1_700_000_000)
    for (const b of ["w1", "w2", "gone1", "gone2"]) repo.git("branch", b)
    for (const b of ["w1", "w2", "gone1", "gone2"]) repo.git("worktree", "add", "-q", join(box.root, b), b)
    const list = repo
      .git("worktree", "list", "--porcelain")
      .split("\n")
      .filter((l) => l.startsWith("worktree "))
      .map((l) => l.slice(9))
    const pick = (name: string) => list.find((l) => l.endsWith(`/${name}`))!
    const [w1, w2, gone1, gone2] = ["w1", "w2", "gone1", "gone2"].map(pick)
    rmSync(gone1, { recursive: true })
    rmSync(gone2, { recursive: true })
    fakeProc(box.root, [{ pid: 20, uid: process.getuid!(), cwd: box.home }])
    const wts = [w1, w2].map((p) => ({ path: p, class: "제거 후보", tip })).concat([gone1, gone2].map((p) => ({ path: p, class: "기록만 남음", tip })))
    const survey = write(join(box.root, "git.json"), JSON.stringify([{ repo: repo.dir, base: "origin/main", worktrees: wts, branches: [] }]))
    return { box, repo, survey, w1, w2, gone1, gone2 }
  }

  test("앞 워크트리를 지우는 동안 뒤 워크트리에서 프로세스가 시작되면 뒤 것은 남긴다", () => {
    const { box, survey, w1, w2 } = setup()
    // 앞 워크트리를 지운 직후 뒤 워크트리에서 프로세스가 시작된다
    box.builtin("git", ({ args, cwd, env }) => {
      if (args.includes("--ignored")) return {}
      const done = memoryGit.run(args, { cwd, env })
      if (args.includes("remove") && args.at(-1) === w1) startProc(box.root, 77, w2)
      return done
    })
    const env = box.env({ ...LOCKED, HS_ROOT: box.root })
    const r = box.run("remote_delete", ["worktrees", ...from(box, survey), ...applyArgs(box, w1, w2)], { env })
    assert.match(r.stdout, /지움 .*w1/)
    assert.match(r.stdout, /남김 .*w2: 안에서 도는 프로세스가 있다/)
    assert.ok(existsSync(w2))
  })

  test("/proc 목록을 읽지 못하면 남긴다", () => {
    const { box, survey, w1 } = setup()
    rmSync(join(box.root, "proc"), { recursive: true })
    const r = box.run("remote_delete", ["worktrees", ...from(box, survey), ...applyArgs(box, w1)], { env: box.env({ ...LOCKED, HS_ROOT: box.root }) })
    assert.match(r.stdout, /남김 .*w1: 사용 여부를 확인하지 못함/)
    assert.ok(existsSync(w1))
  })

  test("기록만 남은 워크트리는 남은 기록이 모두 승인됐을 때만 prune 한다", () => {
    const { box, repo, survey, gone1, gone2 } = setup()
    const env = box.env({ ...LOCKED, HS_ROOT: box.root })
    const one = box.run("remote_delete", ["worktrees", ...from(box, survey), ...applyArgs(box, gone1)], { env })
    assert.match(one.stdout, /건너뜀 .*gone1: prune 하면 승인하지 않은 기록 1개/)
    assert.match(repo.git("worktree", "list", "--porcelain"), /prunable/)
    const both = box.run("remote_delete", ["worktrees", ...from(box, survey), ...applyArgs(box, gone1, gone2)], { env })
    assert.equal(both.code, 0, both.stderr)
    assert.doesNotMatch(repo.git("worktree", "list", "--porcelain"), /prunable/)
  })
})

describe("실행 차단(REQ12, 리뷰 P2)", () => {
  // 표가 없는 백업 폴더 하나. 승인하면 폴더째 지울 수 있다
  function setup() {
    const box = new Sandbox("hsd-")
    const root = join(box.root, "srv/backup")
    const file = write(join(root, "old/x"), "x")
    const cfg = write(join(box.root, "cfg.json"), JSON.stringify({ host: "h", backup: { root } }))
    const run = (args: string[], env = LOCKED as Record<string, string>) => box.run("remote_delete", ["backup", "--config", cfg, ...args], { env: box.env(env) })
    return { box, root, file, run }
  }

  test("승인 파일이 없거나, 차단 범주가 있거나, 승인하지 않은 항목이면 지우지 않고 5 로 끝난다", () => {
    const { box, file, run } = setup()
    const none = run(["--apply", "old"])
    assert.equal(none.code, 5)
    assert.match(none.stderr, /--clearance 가 없다/)
    const data = JSON.parse(readFileSync(okClearance(box.root, ["old"]), "utf8"))
    const blocked = write(join(box.root, "blocked.json"), JSON.stringify({ ...data, blocked: [{ category: "Docker 이미지", reason: "docker ps 가 실패했다" }] }))
    const r = run(["--clearance", blocked, "--apply", "old"])
    assert.equal(r.code, 5)
    assert.match(r.stderr, /실행 차단: 조사에서 막혔다\(Docker 이미지\)\. 아무것도 지우지 않는다/)
    const other = run(["--clearance", okClearance(box.root, ["other"]), "--apply", "old"])
    assert.equal(other.code, 5)
    assert.match(other.stderr, /후보로 나오지 않은 항목이다\(old\)/)
    assert.ok(existsSync(file))
  })

  test("잠금 없이 --apply 하면 4 로 끝나고, 잠금 아래에서는 표가 없는 서버의 승인한 폴더를 지운다", () => {
    const { box, file, run } = setup()
    assert.equal(run(applyArgs(box, "old"), {}).code, 4)
    assert.ok(existsSync(file))
    assert.equal(run(applyArgs(box, "old")).code, 0)
    assert.ok(!existsSync(file))
  })

  test("백업 루트 아래에 홈 폴더가 있으면 승인한 항목도 지우지 않는다", () => {
    const box = new Sandbox("hsd-")
    const file = write(join(box.home, "x"), "x")
    const cfg = write(join(box.root, "cfg.json"), JSON.stringify({ host: "h", backup: { root: box.root } }))
    const r = box.run("remote_delete", ["backup", "--config", cfg, ...applyArgs(box, "home")], { env: box.env(LOCKED) })
    assert.equal(r.code, 1)
    assert.match(r.stderr, /거부: 백업 루트 아래에 다른 용도의 폴더가 있다: 홈 폴더/)
    assert.ok(existsSync(file))
  })
})

describe("백업 루트와 링크", () => {
  test("아직 없는 운영 경로를 다른 링크로 적었어도 백업 루트 아래면 지우지 않는다", () => {
    const box = new Sandbox("hsd-")
    const root = join(box.root, "srv/backup")
    const file = write(join(root, "old/x"), "x")
    symlinkSync(root, join(box.root, "ops"))
    const cfg = write(join(box.root, "cfg.json"), JSON.stringify({ host: "h", backup: { root }, lock: join(box.root, "ops/old/deploy.lock") }))
    const r = box.run("remote_delete", ["backup", "--config", cfg, ...applyArgs(box, "old")], { env: box.env(LOCKED) })
    assert.equal(r.code, 1)
    assert.match(r.stderr, /거부: 백업 루트 아래에 다른 용도의 폴더가 있다/)
    assert.ok(existsSync(file))
  })

  // 백업 루트의 old 안에 루트 밖(run/app)을 가리키는 링크 run 이 있다. ops 는 백업 루트를 가리키는 링크다
  function linked(): { box: Sandbox; at: (path: string) => string; remove: (cfg: object) => ReturnType<Sandbox["run"]> } {
    const box = new Sandbox("hsd-")
    const at = (path: string): string => join(box.root, path)
    write(at("srv/backup/old/state.json"), "{}")
    write(at("run/app/pid"), "1")
    symlinkSync(at("run/app"), at("srv/backup/old/run"))
    symlinkSync(at("srv/backup"), at("ops"))
    const remove = (cfg: object) => {
      const file = write(at("cfg.json"), JSON.stringify({ host: "h", backup: { root: at("srv/backup") }, ...cfg }))
      return box.run("remote_delete", ["backup", "--config", file, ...applyArgs(box, "old")], { env: box.env(LOCKED) })
    }
    return { box, at, remove }
  }

  // 적힌 글자가 백업 루트 아래인 꼴과, 다른 링크로 들어와 백업 루트를 거쳐 나가는 꼴
  for (const lock of ["srv/backup/old/run/deploy.lock", "ops/old/run/deploy.lock"])
    for (const exists of [false, true])
      test(`백업 루트 안의 링크를 거쳐 밖을 가리키는 잠금 파일이 ${exists ? "이미 있어도" : "아직 없어도"} 지우지 않고 어느 경로 때문인지 알린다(${lock})`, () => {
        const { at, remove } = linked()
        if (exists) write(at("run/app/deploy.lock"), "")
        const r = remove({ lock: at(lock) })
        assert.equal(r.code, 1, r.stdout + r.stderr)
        assert.ok(r.stderr.includes(`거부: 백업 루트 아래에 다른 용도의 폴더가 있다: ${at(lock)}`), r.stderr)
        assert.ok(existsSync(at("srv/backup/old/state.json")))
      })

  test("가리키는 폴더가 아직 없는 링크로 적은 잠금 파일도 백업 루트 아래면 지우지 않는다", () => {
    const { at, remove } = linked()
    symlinkSync(at("srv/backup/old/gone"), at("current"))
    const r = remove({ lock: at("current/deploy.lock") })
    assert.equal(r.code, 1, r.stdout + r.stderr)
    assert.match(r.stderr, /링크를 따라가면 .*srv\/backup\/old\/gone\/deploy\.lock/)
  })

  const kept = ({ at, remove }: ReturnType<typeof linked>, cfg: object, why: RegExp): void => {
    const r = remove(cfg)
    assert.match(r.stdout + r.stderr, why)
    assert.ok(existsSync(at("srv/backup/old/state.json")), r.stdout)
  }

  test("링크 대상에 `..` 이 있어도 실제로 거치는 백업 폴더를 알아보고 지우지 않는다", () => {
    const f = linked()
    const { at } = f
    write(at("srv/backup/tool/x"), "x")
    write(at("run/app/deploy.lock"), "")
    symlinkSync(at("srv/backup/tool"), at("side"))
    // `..` 앞이 링크라, 글자로만 지우면 백업 루트 밖으로 보인다
    symlinkSync(`${at("side")}/../old`, at("into"))
    assert.equal(realpathSync.native(at("into")), realpathSync.native(at("srv/backup/old")))
    // 백업 폴더에 들어갔다가 `..` 으로 나온다. 마지막 자리는 밖이지만 old 를 지우면 열리지 않는다
    symlinkSync(`${at("srv/backup/old")}/../../../run/app`, at("through"))
    assert.equal(realpathSync.native(at("through/deploy.lock")), realpathSync.native(at("run/app/deploy.lock")))
    for (const link of ["into", "through"]) {
      kept(f, { lock: at(`${link}/deploy.lock`) }, /백업 루트 아래에 다른 용도의 폴더가 있다/)
      kept(f, { checkout: at(link) }, /백업 루트 아래에 다른 용도의 폴더가 있다/)
      kept(f, { owned_paths: [{ path: at(link), owner: "배포" }] }, /배포/)
    }
  })

  test("링크 대상에 `..` 이 있어도 백업 루트를 거치지 않으면 백업 정리를 막지 않는다", () => {
    const { at, remove } = linked()
    write(at("other/deep/x"), "x")
    write(at("other/backup/x"), "x")
    symlinkSync(at("other/deep"), at("srv/link"))
    // 글자로만 지우면 srv/backup 으로 보이지만 실제로는 other/backup 이다
    symlinkSync(`${at("srv/link")}/../backup`, at("current"))
    assert.equal(realpathSync.native(at("current")), realpathSync.native(at("other/backup")))
    const r = remove({ lock: at("current/deploy.lock"), owned_paths: [{ path: at("current/keep"), owner: "배포" }] })
    assert.equal(r.code, 0, r.stdout + r.stderr)
    assert.ok(!existsSync(at("srv/backup/old")) && existsSync(at("other/backup/x")))
  })

  test("링크가 서로를 가리켜 어디를 거치는지 모르면 지우지 않고 어느 경로 때문인지 알린다", () => {
    const f = linked()
    symlinkSync(f.at("b"), f.at("a"))
    symlinkSync(f.at("a"), f.at("b"))
    assert.throws(() => realpathSync.native(f.at("a")), /ELOOP/)
    const why = new RegExp(`어디를 거치는지 알 수 없다: ${f.at("a/deploy.lock")}`)
    kept(f, { lock: f.at("a/deploy.lock") }, why)
    kept(f, { owned_paths: [{ path: f.at("a/deploy.lock"), owner: "배포" }] }, why)
  })

  test("권한이 없어 어디를 거치는지 모르는 운영 경로나 지킬 경로가 있으면 지우지 않고 어느 경로 때문인지 알린다", { skip: process.getuid?.() === 0 && "root 는 권한과 관계없이 읽는다" }, () => {
    const f = linked()
    mkdirSync(f.at("closed"))
    // 백업 폴더를 가리키지만 closed 안을 볼 수 없어 링크인지도 모른다
    symlinkSync(f.at("srv/backup/old"), f.at("closed/h"))
    chmodSync(f.at("closed"), 0o000)
    try {
      const why = new RegExp(`권한이 없거나 읽지 못해 어디를 거치는지 알 수 없다: ${f.at("closed/h")}`)
      kept(f, { hermes: { container: "agent", data: f.at("closed/h"), delete: ["x"], linked: ["y"] } }, why)
      kept(f, { owned_paths: [{ path: f.at("closed/h"), owner: "배포" }] }, why)
    } finally {
      chmodSync(f.at("closed"), 0o755)
    }
  })

  test("운영 경로의 링크가 UTF-8 이 아닌 이름을 가리키면 지우지 않고 어느 경로 때문인지 알린다", () => {
    const f = linked()
    symlinkSync(Buffer.concat([Buffer.from(`${f.at("srv")}/`), Buffer.from([0xb9, 0xe8, 0xc6, 0xf7])]), f.at("current"))
    kept(f, { lock: f.at("current/deploy.lock") }, new RegExp(`UTF-8 이 아니어서 어디를 거치는지 알 수 없다: ${f.at("current/deploy.lock")}`))
  })

  test("백업 루트가 UTF-8 이 아닌 이름의 폴더를 가리키는 링크면 실제로 어디인지 모르므로 지우지 않는다", { skip: process.platform === "darwin" && "macOS 는 그런 이름의 폴더를 만들지 못한다" }, () => {
    const { at, remove } = linked()
    const dir = Buffer.concat([Buffer.from(`${at("srv")}/`), Buffer.from([0xb9, 0xe8, 0xc6, 0xf7])])
    mkdirSync(dir)
    symlinkSync(dir, at("bk"))
    write(at("bk/old/x"), "x")
    const r = remove({ backup: { root: at("bk") } })
    assert.ok(r.stderr.includes(`어디를 거치는지 알 수 없다: ${at("bk")}`), r.stdout + r.stderr)
    assert.ok(existsSync(at("bk/old/x")))
  })

  test("백업 루트와 무관한 링크로 적은 잠금 파일은 백업 정리를 막지 않는다", () => {
    const { at, remove } = linked()
    symlinkSync(at("run/app"), at("current"))
    const r = remove({ lock: at("current/deploy.lock") })
    assert.equal(r.code, 0, r.stdout + r.stderr)
    assert.ok(!existsSync(at("srv/backup/old")) && existsSync(at("run/app/pid")))
  })

  test("지킬 경로를 다른 링크로 들어와 백업 폴더를 거쳐 나가게 적었어도 그 백업 폴더를 지우지 않는다", () => {
    const { at, remove } = linked()
    const r = remove({ owned_paths: [{ path: at("ops/old/run/pid"), owner: "배포" }] })
    assert.match(r.stdout + r.stderr, /배포/)
    assert.ok(existsSync(at("srv/backup/old/state.json")))
  })
})

// 연결 조회가 도는 동안 대상 세션이 활동한 것처럼 세션 DB 를 고치는 가짜 조회
const LINKED_TOUCHES = `
const { DatabaseSync } = require('node:sqlite')
const db = new DatabaseSync(process.env.FAKE_HERMES_DATA + '/state.db')
db.prepare('UPDATE sessions SET last_activity_at = ? WHERE id = ?').run(Date.now() / 1000, 'a')
db.close()
`

describe("Hermes 확인 순서(리뷰 P1)", () => {
  test("연결 목록을 읽는 동안 활동한 세션은 지우지 않는다", () => {
    const box = new Sandbox("hsd-")
    const cfg = sampleConfig(box.root)
    const cfgFile = write(join(box.root, "cfg.json"), JSON.stringify(cfg))
    hermesDb(join(cfg.hermes.data, "state.db"), [["a", null, "cron", nowSec() - 40 * DAY]])
    box.script("linked-sessions", LINKED_TOUCHES)
    box.script("hermes-delete", HERMES_DELETE)
    const r = box.run("remote_delete", ["hermes", "--config", cfgFile, ...applyArgs(box, "default:a")], { env: box.env({ ...LOCKED, FAKE_HERMES_DATA: cfg.hermes.data }) })
    assert.match(r.stdout, /건너뜀 default:a/)
    const d = new DatabaseSync(join(cfg.hermes.data, "state.db"), { readOnly: true })
    assert.equal((d.prepare("SELECT count(*) n FROM sessions").get() as any).n, 1)
    d.close()
  })
})

// git status 가 도는 동안 그 워크트리 안에서 프로세스가 시작된 것처럼 가짜 /proc 을 고친다
describe("워크트리 확인 순서(리뷰 P2)", () => {
  test("git 상태를 읽는 동안 시작한 프로세스도 잡아 남긴다", () => {
    const box = new Sandbox("hsd-")
    const repo = new Repo(join(box.root, "ops"))
    const tip = repo.commit("init", 1_700_000_000)
    repo.git("branch", "w1")
    repo.git("worktree", "add", "-q", join(box.root, "w1"), "w1")
    const w1 = repo
      .git("worktree", "list", "--porcelain")
      .split("\n")
      .filter((l) => l.startsWith("worktree "))
      .map((l) => l.slice(9))
      .find((l) => l.endsWith("/w1"))!
    fakeProc(box.root, [{ pid: 20, uid: process.getuid!(), cwd: box.home }])
    const survey = write(join(box.root, "git.json"), JSON.stringify([{ repo: repo.dir, base: "origin/main", worktrees: [{ path: w1, class: "제거 후보", tip }], branches: [] }]))
    // git status 를 처음 읽는 동안 그 워크트리에서 프로세스가 시작된다
    box.builtin("git", ({ args, cwd, env }) => {
      if (args.includes("status") && !existsSync(join(box.root, "proc/88"))) startProc(box.root, 88, args.includes("-C") ? args[args.indexOf("-C") + 1] : cwd)
      return memoryGit.run(args, { cwd, env })
    })
    const r = box.run("remote_delete", ["worktrees", ...from(box, survey), ...applyArgs(box, w1)], { env: box.env({ ...LOCKED, HS_ROOT: box.root }) })
    assert.match(r.stdout, /남김 .*w1: 안에서 도는 프로세스가 있다/)
    assert.ok(existsSync(w1))
  })
})

describe("지우지 않을 백업과 항목 하나의 실패", () => {
  // 표가 없는 백업 루트. files 는 루트 아래 상대 경로다
  function setup(files: string[]) {
    const box = new Sandbox("hsd-")
    const root = join(box.root, "srv/backup")
    for (const f of files) write(join(root, f), "x")
    const cfg = write(join(box.root, "cfg.json"), JSON.stringify({ host: "h", backup: { root } }))
    const run = (args: string[]) => box.run("remote_delete", ["backup", "--config", cfg, ...args], { env: box.env(LOCKED) })
    return { box, root, run, at: (path: string) => join(root, path) }
  }

  test("승인했어도 백업 루트 밖을 가리키는 이름, 없는 용도, 파일, 링크는 지우지 않고 1 로 끝나며, 뒤의 용도는 지운다", () => {
    for (const [label, why] of [
      ["../keep", "용도 이름 꼴이 아니다"],
      ["a/../../keep", "용도 이름 꼴이 아니다"],
      ["none", "없음 none"],
      ["plain", "거부 plain: 폴더가 아니다"],
      ["link", "거부 link: 폴더가 아니다"],
    ]) {
      const s = setup(["../keep/x", "a/x", "plain", "last/x"])
      symlinkSync(s.at("../keep"), s.at("link"))
      const r = s.run(applyArgs(s.box, label, "last"))
      assert.equal(r.code, 1, label)
      assert.ok(r.stderr.includes(why), r.stderr)
      assert.equal(r.stdout, `지움 ${s.at("last")}\n`)
      assert.ok(existsSync(s.at("../keep/x")) && existsSync(s.at("plain")) && existsSync(s.at("a/x")) && !existsSync(s.at("last")), label)
    }
  })

  test("점으로 시작하는 폴더와 백업 루트 자신은 승인 파일에 있어도 지우지 않는다", () => {
    const s = setup([".snapshots/x", "a/x"])
    for (const label of [".snapshots", "."]) {
      const r = s.run(applyArgs(s.box, label))
      assert.deepEqual([r.code, r.stdout, r.stderr], [1, "", `거부 ${label}: 용도 이름 꼴이 아니다\n`])
    }
    assert.ok(existsSync(s.at(".snapshots/x")) && existsSync(s.at("a/x")))
  })

  test("용도마다 자기 항목과 맞춰 보고, 지우지 못한 용도는 실패로 알리고 나머지를 지운다", () => {
    const s = setup(["a/1", "b/2"])
    const args = applyArgs(s.box, "a", "b")
    const stuck = withUndeletable(s.at("a"), () => s.run(args))
    assert.deepEqual([stuck.code, stuck.stdout, stuck.stderr], [1, `지움 ${s.at("b")}\n`, `실패 ${s.at("a")}: EPERM\n`])
    assert.ok(existsSync(s.at("a/1")))
  })

  test("용도 폴더나 그 안쪽을 읽지 못하면, 조사 때도 읽지 못했더라도 지우지 않는다", () => {
    const s = setup(["a/locked/1", "b/2"])
    const whole = withUnreadable(s.at("a"), () => s.run(applyArgs(s.box, "a", "b")))
    assert.deepEqual([whole.code, whole.stdout, whole.stderr], [1, `지움 ${s.at("b")}\n`, "실패 a: 항목을 읽지 못했다\n"])
    // 승인 파일도 읽지 못하는 상태로 만든다
    withUnreadable(s.at("a/locked"), () => {
      const args = applyArgs(s.box, "a")
      assert.match(s.run(args).stdout, /남김 a: 권한이 없어 안쪽을 읽지 못한 항목이 있어 바뀌었는지 확인하지 못했다\(locked\)/)
      assert.match(s.run(["--keep", "1", ...args]).stdout, /남김 a: 최신 1개, 지울 것 0개/)
    })
    assert.ok(existsSync(s.at("a/locked/1")))
  })

  test("--keep 은 수정 시각이 새로운 것을, 시각이 같으면 이름이 뒤인 것을 남기고, 시각을 모르는 항목이 있으면 고르지 않는다", () => {
    const s = setup(["d/z", "d/a", "d/c", "d/b"])
    for (const [name, at] of [
      ["z", 1000],
      ["a", 2000],
      ["b", 2000],
      ["c", 2000],
    ] as const)
      utimesSync(s.at(`d/${name}`), at, at)
    const dir = s.at("d")
    assert.deepEqual(oldEntries(dir, 1), [`${dir}/z`, `${dir}/a`, `${dir}/b`])
    assert.equal(oldEntries(s.at("none"), 1), null)
    // 목록을 읽은 뒤 사라져 시각을 읽지 못하는 항목이 있다
    assert.equal(
      withGhost(dir, () => oldEntries(dir, 1)),
      null,
    )
  })

  test("폴더마다 대상이 하나인 용도는 대상별 최신 규칙이어도 개수를 채우면 지우고, 명시적 정리가 아니면 개수를 요구하지 않는다", () => {
    const rule = (key: string, keep: string) => ({ key, re: /^/, keep })
    assert.deepEqual(backupPlan(rule("upgrade-{서비스}", "명시적 정리로 서비스별 최신 1개"), undefined, 1), { keep: 1 })
    assert.deepEqual(backupPlan(rule("app", "사람이 정한다"), undefined, null), { keep: null })
  })
})

describe("승인 범위와 사용법", () => {
  test("다른 종류로 승인한 항목은 지우지 않고 5 로 끝난다", () => {
    const box = new Sandbox("hsd-")
    const root = join(box.root, "srv/backup")
    const file = write(join(root, "x/1"), "x")
    const cfg = write(join(box.root, "cfg.json"), JSON.stringify({ host: "h", backup: { root } }))
    const survey = write(join(box.root, "git.json"), "[]")
    for (const [sub, key] of [
      ["backup", "backups"],
      ["worktrees", "worktrees"],
      ["hermes", "hermes"],
    ]) {
      const path = okClearance(box.root, ["x"])
      write(path, JSON.stringify({ ...JSON.parse(readFileSync(path, "utf8")), [key]: [] }))
      const r = box.run("remote_delete", [sub, "--config", cfg, "--survey", survey, "--clearance", path, "--apply", "x"], { env: box.env(LOCKED) })
      assert.equal(r.code, 5, sub)
      assert.match(r.stderr, /후보로 나오지 않은 항목이다\(x\)/)
    }
    assert.ok(existsSync(file))
  })

  test("종류나 항목, 설정, 조사 파일이 없거나 --keep 이 정수가 아니면 지우지 않고 2 다", () => {
    const box = new Sandbox("hsd-")
    const root = join(box.root, "srv/backup")
    const file = write(join(root, "x/1"), "x")
    const cfg = write(join(box.root, "cfg.json"), JSON.stringify({ host: "h", backup: { root } }))
    const items = applyArgs(box, "x")
    for (const [args, why] of [
      [["nope", "--config", cfg, ...items], /^usage: /],
      [[], /^usage: /],
      [["backup", "--config", cfg, ...items.slice(0, -1)], /^usage: /],
      [["backup", "--config", cfg, "--force", ...items], /--force/],
      [["backup", ...items], /^backup 는 --config 이 필요하다/],
      [["backup", "--config", join(box.root, "none"), ...items], /^--config 을 읽지 못했다/],
      [["worktrees", "--config", cfg, ...items], /^worktrees 는 --survey 이 필요하다/],
      [["backup", "--config", cfg, "--keep", "1x", ...items], /^--keep 은/],
      [["backup", "--config", cfg, "--keep", "x1", ...items], /^--keep 은/],
    ] as [string[], RegExp][]) {
      const r = box.run("remote_delete", args, { env: box.env(LOCKED) })
      assert.equal(r.code, 2, args.join(" ") + r.stderr)
      assert.match(r.stderr, why)
    }
    assert.ok(existsSync(file))
    // 미리 보기는 잠금이 없어도 된다
    assert.deepEqual(box.run("remote_delete", ["backup", "--config", cfg, ...dryArgs(box, "x")]), { code: 0, stdout: `지울 것 ${join(root, "x")}\n`, stderr: "" })
  })
})

describe("워크트리 하나하나의 재확인", () => {
  type Reply = { code?: number; stdout?: string; stderr?: string }

  // 워크트리 w1, w2 와 기록만 남은 g1, g2. answer 가 답을 주면 메모리 git 대신 그 답을 쓴다
  function setup(answer: (args: string[]) => Reply | undefined = () => undefined) {
    const box = new Sandbox("hsd-")
    const repo = new Repo(join(box.root, "ops"))
    const tip = repo.commit("init", 1_700_000_000)
    for (const b of ["w1", "w2", "g1", "g2"]) {
      repo.git("branch", b)
      repo.git("worktree", "add", "-q", join(box.root, b), b)
    }
    const list = repo.git("worktree", "list", "--porcelain").split("\n")
    const at = (name: string) => list.find((l) => l.startsWith("worktree ") && l.endsWith(`/${name}`))!.slice(9)
    for (const g of ["g1", "g2"]) rmSync(at(g), { recursive: true })
    fakeProc(box.root, [{ pid: 20, uid: process.getuid!(), cwd: box.home }])
    const calls: string[][] = []
    box.builtin("git", ({ args, cwd, env }) => {
      calls.push(args)
      return answer(args) ?? (args.includes("--ignored") ? {} : memoryGit.run(args, { cwd, env }))
    })
    const wts = [...["w1", "w2"].map((n) => ({ path: at(n), class: "제거 후보", tip })), ...["g1", "g2"].map((n) => ({ path: at(n), class: "기록만 남음", tip }))]
    const run = (rows: object[], args: string[]) => {
      const survey = write(join(box.root, "git.json"), JSON.stringify([...rows, { repo: repo.dir, base: "origin/main", worktrees: wts, branches: [] }]))
      return box.run("remote_delete", ["worktrees", ...from(box, survey), ...args], { env: box.env({ ...LOCKED, HS_ROOT: box.root }) })
    }
    // 바꾸는 명령만 센다
    const changes = () => calls.filter((a) => a.includes("remove") || a.includes("prune")).length
    return { box, repo, tip, at, wts, run, changes }
  }

  test("조사에서 제거 후보가 아니라고 본 워크트리는 승인 목록에 있어도 거부하고, PR 이 머지된 후보는 지운다", () => {
    const s = setup()
    s.wts[0].class = "유지"
    s.wts[1].class = "제거 후보(PR 머지됨)"
    // 조사하지 못한 저장소와, 같은 경로가 없는 다른 저장소가 앞에 있다
    const others = [
      { repo: join(s.box.root, "broken"), error: "읽지 못함" },
      { repo: join(s.box.root, "other"), worktrees: [{ path: join(s.box.root, "elsewhere"), class: "제거 후보", tip: "0" }] },
    ]
    const r = s.run(others, applyArgs(s.box, s.at("w1"), s.at("w2")))
    assert.deepEqual([r.code, r.stdout, r.stderr], [1, `지움 ${s.at("w2")}\n`, `거부 ${s.at("w1")}: 조사 파일의 제거 후보가 아니다\n`])
    assert.ok(existsSync(s.at("w1")) && !existsSync(s.at("w2")))
  })

  test("끝 커밋이 달라졌거나, 변경이 있거나, 둘 가운데 하나라도 읽지 못하면 남긴다", () => {
    for (const [answer, why] of [
      [(a: string[]) => (a.includes("rev-parse") ? { stdout: `${"1".repeat(40)}\n` } : undefined), "끝 커밋이 조사 때와 다르다"],
      [(a: string[]) => (a.includes("rev-parse") ? { code: 128 } : undefined), "끝 커밋이나 변경 상태를 읽지 못함"],
      [(a: string[]) => (a.includes("status") ? { code: 128 } : undefined), "끝 커밋이나 변경 상태를 읽지 못함"],
      [(a: string[]) => (a.includes("status") ? { stdout: " M a\n?? b\n" } : undefined), "미커밋 변경 2개"],
    ] as [(args: string[]) => Reply | undefined, string][]) {
      const s = setup(answer)
      const r = s.run([], applyArgs(s.box, s.at("w1")))
      assert.deepEqual([r.code, r.stdout], [0, `남김 ${s.at("w1")}: ${why}\n`])
      assert.equal(s.changes(), 0)
    }
  })

  // w1 이 든 폴더를 옮기고 옛 자리에 링크를 둔다. 조사 파일과 git 의 기록에는 옛 자리가 적혀 있다
  function relocated() {
    const box = new Sandbox("hsd-")
    const at = (path: string) => join(realpathSync.native(box.root), path)
    const repo = new Repo(at("ops"))
    const tip = repo.commit("init", 1_700_000_000)
    repo.git("branch", "w1")
    repo.git("worktree", "add", "-q", at("old/w1"), "w1")
    renameSync(at("old"), at("data"))
    symlinkSync(at("data"), at("old"))
    fakeProc(box.root, [{ pid: 20, uid: process.getuid!(), cwd: box.home }])
    // 메모리 git 은 링크를 풀어 워크트리를 찾는다. 옛 자리로 만든 워크트리를 찾게 저장소에서 답하고, 지우기는 폴더만 지운다
    box.builtin("git", ({ args, cwd, env }) => {
      if (args.includes("rev-parse")) return { stdout: `${tip}\n` }
      if (args.includes("remove")) rmSync(at("data/w1"), { recursive: true })
      return args.includes("status") || args.includes("--ignored") || args.includes("remove") ? {} : memoryGit.run(args, { cwd, env })
    })
    const survey = write(at("git.json"), JSON.stringify([{ repo: repo.dir, base: "origin/main", worktrees: [{ path: at("old/w1"), class: "제거 후보", tip }], branches: [] }]))
    const run = () => box.run("remote_delete", ["worktrees", ...from(box, survey), ...applyArgs(box, at("old/w1"))], { env: box.env({ ...LOCKED, HS_ROOT: box.root }) })
    return { box, at, run }
  }

  test("링크를 거쳐 적힌 워크트리도 실제 폴더나 그 아래에서 프로세스가 돌면 남기고, 돌지 않으면 지운다", () => {
    for (const cwd of ["data/w1", "data/w1/src", "old/w1/src"]) {
      const s = relocated()
      startProc(s.box.root, 77, s.at(cwd))
      const r = s.run()
      assert.deepEqual([r.code, r.stdout], [0, `남김 ${s.at("old/w1")}: 안에서 도는 프로세스가 있다\n`], cwd)
      assert.ok(existsSync(s.at("data/w1")))
    }
    const free = relocated()
    // 이름만 비슷한 옆 폴더의 프로세스는 막지 않는다
    startProc(free.box.root, 77, free.at("data/w1-2"))
    assert.equal(free.run().stdout, `지움 ${free.at("old/w1")}\n`)
    assert.ok(!existsSync(free.at("data/w1")))
  })

  test("워크트리의 실제 경로를 읽지 못하면 남긴다", () => {
    const s = setup()
    const r = withoutRealpath(s.at("w1"), () => s.run([], applyArgs(s.box, s.at("w1"), s.at("w2"))))
    assert.equal(r.stdout, `남김 ${s.at("w1")}: 사용 여부를 확인하지 못함(실제 경로를 읽지 못함)\n지움 ${s.at("w2")}\n`)
    assert.ok(existsSync(s.at("w1")) && !existsSync(s.at("w2")))
  })

  // 실제 git(2.43.0)의 worktree remove 는 저장소가 새 파일을 숨기면 거절하지 않는다. 메모리 git 은 늘 거절하므로 여기서 흉내 낸다
  function hiding(onRemove: (path: string) => void = () => {}) {
    const s = setup((args) => {
      if (!args.includes("remove")) return undefined
      onRemove(args.at(-1)!)
      return memoryGit.run(args.includes("status.showUntrackedFiles=normal") ? args : [...args, "--force"], { cwd: s.repo.dir })
    })
    s.repo.git("config", "status.showUntrackedFiles", "no")
    return s
  }

  test("새 파일을 숨기도록 설정한 저장소에서도 커밋하지 않은 새 파일이 든 워크트리는 남기고, 깨끗하면 지운다", () => {
    const s = hiding()
    write(join(s.at("w1"), "notes.txt"), "x")
    const r = s.run([], applyArgs(s.box, s.at("w1"), s.at("w2")))
    assert.deepEqual([r.code, r.stdout], [0, `남김 ${s.at("w1")}: 미커밋 변경 1개\n지움 ${s.at("w2")}\n`])
    assert.ok(existsSync(join(s.at("w1"), "notes.txt")))
  })

  test("새 파일을 숨기도록 설정한 저장소에서 확인한 뒤에 새 파일이 생기면 git 이 거절하게 한다", () => {
    const s = hiding((path) => write(join(path, "late.txt"), "x"))
    const r = s.run([], applyArgs(s.box, s.at("w1")))
    assert.equal(r.code, 1, r.stdout)
    assert.match(r.stderr, /^실패 .*w1: /)
    assert.ok(existsSync(join(s.at("w1"), "late.txt")))
  })

  test("미리 보기는 워크트리와 기록을 지우는 명령을 부르지 않는다", () => {
    const s = setup()
    const r = s.run([], dryArgs(s.box, s.at("w1"), s.at("g1"), s.at("g2")))
    assert.equal(r.code, 0, r.stderr)
    assert.equal(r.stdout, `지울 것 ${s.at("w1")}\n${["g1", "g2"].map((g) => `정리할 것 ${s.at(g)}: 기록만 남음(worktree prune)\n`).join("")}`)
    assert.equal(s.changes(), 0)
  })

  test("지우기나 prune 이 실패하면 지웠다고 하지 않고 1 로 끝나며 나머지를 계속한다", () => {
    const s = setup((a) => (a.includes("remove") && a.at(-1)!.endsWith("/w1") ? { code: 128, stderr: "busy\n" } : a.includes("prune") ? { code: 1, stderr: "denied\n" } : undefined))
    const one = s.run([], applyArgs(s.box, s.at("w1"), s.at("w2")))
    assert.deepEqual([one.code, one.stdout, one.stderr], [1, `지움 ${s.at("w2")}\n`, `실패 ${s.at("w1")}: busy\n`])
    const both = s.run([], applyArgs(s.box, s.at("g1"), s.at("g2")))
    assert.deepEqual([both.code, both.stdout, both.stderr], [1, "", ["g1", "g2"].map((g) => `실패 ${s.at(g)}: worktree prune denied\n`).join("")])
  })

  test("남은 기록이 모두 승인됐으면 prune 을 한 번만 부르고, 목록을 읽지 못하거나 기록이 아니게 됐으면 부르지 않는다", () => {
    const ok = setup()
    const r = ok.run([], applyArgs(ok.box, ok.at("g1"), ok.at("g2")))
    assert.deepEqual([r.code, r.stdout, r.stderr], [0, `정리 ${ok.at("g1")}: worktree prune \n정리 ${ok.at("g2")}: 같은 저장소의 prune 에 포함됨\n`, ""])
    assert.equal(ok.changes(), 1)
    for (const [reply, why] of [
      [{ code: 128 }, "워크트리 목록을 읽지 못함"],
      [{ stdout: "" }, "지금은 기록만 남은 워크트리가 아니다"],
    ] as [Reply, string][]) {
      const s = setup((a) => (a.includes("list") ? reply : undefined))
      assert.deepEqual(s.run([], applyArgs(s.box, s.at("g1"))), { code: 0, stdout: `건너뜀 ${s.at("g1")}: ${why}\n`, stderr: "" })
      assert.equal(s.changes(), 0)
    }
  })
})

describe("Hermes 세션 하나하나의 재확인", () => {
  // default 에 a(자식 a1), b, linked-1 이 있다. remove 는 삭제 명령, linked 는 연결 조회를 대신한다
  function setup(opts: { remove?: (session: string, drop: (...ids: string[]) => void) => { code?: number; stderr?: string } | void } = {}) {
    const box = new Sandbox("hsd-")
    const cfg = sampleConfig(box.root)
    const cfgFile = write(join(box.root, "cfg.json"), JSON.stringify(cfg))
    const old = nowSec() - 40 * DAY
    const db = join(cfg.hermes.data, "state.db")
    hermesDb(db, [
      ["a", null, "cron", old],
      ["a1", "a", "cron", old],
      ["b", null, "api", old],
      ["linked-1", null, "api", old],
    ])
    const state = { linked: "linked-1\nghost\n" as string | null }
    box.builtin("linked-sessions", () => (state.linked === null ? { code: 1, stderr: "db down" } : { stdout: state.linked }))
    const drop = (...ids: string[]) => {
      const d = new DatabaseSync(db)
      for (const id of ids) d.prepare("DELETE FROM sessions WHERE id = ?").run(id)
      d.close()
    }
    const sent: string[][] = []
    box.builtin("hermes-delete", ({ args }) => {
      sent.push(args)
      return (opts.remove ?? ((session) => drop(session, `${session}1`)))(args[1], drop) ?? {}
    })
    const run = (args: string[]) => box.run("remote_delete", ["hermes", "--config", cfgFile, ...args], { env: box.env(LOCKED) })
    const profile = (name: string) => join(cfg.hermes.data, "profiles", name, "state.db")
    return { box, state, sent, run, profile, old }
  }

  test("미리 보기는 삭제 명령을 부르지 않고, 지운 뒤에는 세션 DB 에 있던 연결 세션만 센다", () => {
    const h = setup()
    assert.deepEqual(h.run(dryArgs(h.box, "default:a")), { code: 0, stdout: "지울 것 default:a\n", stderr: "" })
    assert.deepEqual(h.sent, [])
    const r = h.run(applyArgs(h.box, "default:a"))
    assert.equal(r.code, 0, r.stderr)
    assert.match(r.stdout, /연결된 세션 1개가 모두 남음/)
    assert.deepEqual(h.sent, [["default", "a"]])
  })

  test("꼴이 틀린 항목은 거부하고, 그 profile 에서 후보가 아닌 세션은 건너뛰며, 나머지는 지운다", () => {
    const h = setup()
    hermesDb(h.profile("p1"), [["z", null, "cron", h.old]])
    const r = h.run(applyArgs(h.box, "a", ":a", "p1:b", "default:a"))
    assert.equal(r.code, 1)
    assert.equal(r.stderr, "거부 a: PROFILE:SESSION 꼴이 아니다\n거부 :a: PROFILE:SESSION 꼴이 아니다\n")
    assert.match(r.stdout, /^건너뜀 p1:b: .*\n지움 default:a\n/)
    assert.deepEqual(h.sent, [["default", "a"]])
    const only = setup()
    assert.equal(only.run(applyArgs(only.box, "a")).code, 1)
  })

  test("고른 profile 의 세션 DB 를 읽지 못하면 남은 것을 모두 지우지 않고, 지운 뒤 읽지 못한 DB 가 있으면 확인하지 못했다고 알린다", () => {
    const h = setup()
    write(h.profile("bad"), "not a database")
    const first = h.run(applyArgs(h.box, "bad:x", "default:a"))
    assert.equal(first.code, 1)
    assert.match(first.stderr, /^다시 읽기 실패로 남은 2개를 지우지 않는다: .+\n$/)
    assert.equal(first.stdout, "")
    assert.deepEqual(h.sent, [])
    const after = h.run(applyArgs(h.box, "default:a"))
    assert.equal(after.code, 1)
    assert.match(after.stderr, /지운 뒤 확인하지 못함: Hermes 세션 DB 를 읽지 못함/)
  })

  test("삭제 명령이 실패하면 지웠다고 하지 않고 1 로 끝나며 나머지를 계속 지운다", () => {
    const h = setup({ remove: (session, drop) => (session === "a" ? { code: 1, stderr: "locked\n" } : drop(session)) })
    assert.deepEqual(h.run(applyArgs(h.box, "default:a")), { code: 1, stdout: "", stderr: "실패 default:a: locked\n" })
    const r = h.run(applyArgs(h.box, "default:a", "default:b"))
    assert.equal(r.code, 1)
    assert.match(r.stdout, /^지움 default:b\n/)
  })

  test("지우는 동안 연결된 세션이 사라졌거나 연결 목록을 다시 읽지 못하면 1 로 끝나고 알린다", () => {
    for (const [lost, linked, why] of [
      // 지우기 전에 연결돼 있던 세션
      ["linked-1", "", "연결된 세션이 사라짐 1개: linked-1\n"],
      // 지우는 동안 연결된 세션
      ["b", "linked-1\nb\n", "연결된 세션이 사라짐 1개: b\n"],
      ["a1", null, "지운 뒤 확인하지 못함: assistant 연결 세션 조회 실패(종료 코드 1): db down\n"],
    ] as const) {
      const h = setup({
        remove: (session, drop) => {
          drop(session, "a1", lost)
          h.state.linked = linked
        },
      })
      const r = h.run(applyArgs(h.box, "default:a"))
      assert.equal(r.code, 1, r.stdout)
      assert.equal(r.stderr, why)
    }
  })
})
