// survey_artifacts 와 delete_artifacts 의 명령 경계 테스트. 임시 저장소의 폴더만 지운다.

import assert from "node:assert/strict"
import { existsSync, mkdirSync, readFileSync, renameSync, symlinkSync } from "node:fs"
import { join, relative } from "node:path"
import { describe, test } from "node:test"
import { memoryGit, Repo, Sandbox, withUndeletable, withUnreadable, withUnstatable, write } from "./helpers.ts"

function setup() {
  const box = new Sandbox()
  const dir = join(box.root, "app")
  const repo = new Repo(dir)
  write(join(dir, ".gitignore"), "node_modules/\napp/build/\n.gradle/\n")
  const source = write(join(dir, "src/main/build/Task.java"), "class Task {}")
  repo.git("add", "-A")
  repo.commit("init")
  // 실제 git 은 build/* 브랜치를 이 파일로 둔다
  const ref = write(join(dir, ".git/refs/heads/build/x"), "sha\n")
  // 메모리 git 은 rev-parse --show-prefix 와 pathspec 의 :(...) 를 모른다. 그 두 호출만 실제 git 처럼 답한다.
  // 색인은 tracked 이고, icase 가 없으면 대소문자를 가린다
  const tracked = ["src/main/build/Task.java"]
  box.builtin("git", ({ args, cwd, env }) => {
    const prefix = `${relative(dir, args[1])}/`.replace(/^\/$/, "")
    if (args.includes("--show-prefix")) return { stdout: `${prefix}\n` }
    if (!args.includes("ls-files")) return memoryGit.run(args, { cwd, env })
    const [, magic, spec] = /^(?::\(([a-z,]+)\))?(.*)$/.exec(args.at(-1)!)!
    const fold = (text: string) => (magic?.includes("icase") ? text.toLowerCase() : text)
    const full = spec.startsWith("/") ? relative(dir, spec) : magic?.includes("top") ? spec : prefix + spec
    return {
      stdout: tracked
        .filter((p) => fold(p).startsWith(`${fold(full)}/`))
        .map((p) => `${p}\0`)
        .join(""),
    }
  })
  const file = (rel: string) => write(join(dir, rel), "x")
  const json = join(box.root, "a.json")
  const survey = (projects = [dir]) => box.run("survey_artifacts", ["--json-out", json, ...projects])
  const paths = () => (JSON.parse(readFileSync(json, "utf8")).items as { path: string }[]).map((i) => i.path)
  const remove = (...args: string[]) => box.run("delete_artifacts", [json, ...args])
  // 조사 목록의 항목을 고쳐 다시 쓴다
  type Item = Record<string, unknown>
  const edit = (fn: (items: Item[]) => unknown[]) => write(json, JSON.stringify({ items: fn(JSON.parse(readFileSync(json, "utf8")).items as Item[]) }))
  return { box, dir, repo, tracked, source, ref, file, json, survey, paths, remove, edit }
}

describe("산출물 조사와 삭제", () => {
  test(".git 안과 소스 패키지는 남기고 git 이 무시하는 폴더만 지운다", () => {
    const s = setup()
    const files = [s.file("app/build/out.jar"), s.file("node_modules/a/build/i.js"), s.file("web/node_modules/b.js")]
    const done = s.survey()
    assert.equal(done.code, 0, done.stderr)
    assert.deepEqual(s.paths(), [join(s.dir, "app/build"), join(s.dir, "node_modules"), join(s.dir, "web/node_modules")])
    assert.ok(done.stdout.includes(`[제외] ${join(s.dir, "src/main/build")}  git 이 무시하지 않는다\n`), done.stdout)

    const dry = s.remove()
    assert.equal(dry.code, 0, dry.stderr)
    assert.ok(dry.stdout.startsWith("## dry-run") && files.every((f) => existsSync(f)), dry.stdout)

    const applied = s.remove("--apply")
    assert.equal(applied.code, 0, applied.stderr)
    assert.ok(!files.some((f) => existsSync(f)))
    assert.ok(existsSync(s.ref) && existsSync(s.source))
  })

  test("무시 규칙에 맞아도 추적하는 파일이나 다른 저장소가 있거나, git 이 답하지 못하거나, 링크면 후보가 아니다", () => {
    const s = setup()
    s.file("app/build/kept.txt")
    s.file("node_modules/.git/HEAD")
    const outside = join(s.box.root, "outside")
    mkdirSync(outside)
    symlinkSync(outside, join(s.dir, ".gradle"))
    const plain = join(s.box.root, "plain")
    write(join(plain, "node_modules/a.js"), "x")
    s.tracked.push("app/build/kept.txt")
    const done = s.survey([s.dir, plain])
    assert.deepEqual(s.paths(), [])
    for (const why of ["git 이 추적하는 파일이 있다", "다른 git 저장소가 들어 있다", "git 이 무시하는지 확인하지 못함"]) assert.ok(done.stdout.includes(why), done.stdout)
  })

  test("안쪽 깊은 곳에 git 저장소가 있거나 읽지 못한 폴더가 있으면 경로를 알리고 남긴다. 지우기 직전에도 본다", () => {
    const s = setup()
    const build = join(s.dir, "app/build")
    s.file("app/build/a")
    s.survey()
    // 조사 뒤에 생긴 저장소. 워크트리는 .git 이 파일이다
    const git = s.file("app/build/deep/checkout/.git")
    const late = s.remove("--apply")
    assert.ok(late.stdout.includes(`다른 git 저장소가 들어 있다: ${git}`), late.stdout)
    assert.ok(existsSync(git))
    assert.ok(s.survey().stdout.includes(`[제외] ${build}  다른 git 저장소가 들어 있다: ${git}\n`))
    assert.deepEqual(s.paths(), [])

    const t = setup()
    const locked = join(t.dir, "app/build/locked")
    const kept = t.file("app/build/locked/a")
    t.survey()
    withUnreadable(locked, () => {
      assert.ok(t.remove("--apply").stdout.includes(`하위 폴더를 읽지 못함: ${locked}`))
      assert.ok(t.survey().stdout.includes(`하위 폴더를 읽지 못함: ${locked}`))
    })
    assert.ok(existsSync(kept))
    assert.deepEqual(t.paths(), [])
  })

  test("안쪽에 bare 저장소가 있으면 경로를 알리고 남긴다. 지우기 직전에도 본다", () => {
    const s = setup()
    s.file("app/build/a")
    s.survey()
    const store = join(s.dir, "app/build/store.git")
    const head = s.file("app/build/store.git/HEAD")
    for (const name of ["objects", "refs"]) mkdirSync(join(store, name))
    const late = s.remove("--apply")
    assert.ok(late.stdout.includes(`다른 git 저장소가 들어 있다: ${store}`), late.stdout)
    assert.ok(existsSync(head))
    assert.ok(s.survey().stdout.includes(`[제외] ${join(s.dir, "app/build")}  다른 git 저장소가 들어 있다: ${store}\n`))
  })

  test("색인의 대소문자가 디스크와 다르거나 경로에 특수 문자가 있어도 추적하는 파일을 찾는다", () => {
    for (const [disk, index] of [
      ["app/build/C.java", "App/Build/C.java"],
      ["a[1]*/node_modules/x.js", "a[1]*/node_modules/x.js"],
    ]) {
      const s = setup()
      s.file(disk)
      s.tracked.push(index)
      const done = s.survey()
      assert.ok(done.stdout.includes("git 이 추적하는 파일이 있다"), done.stdout)
      assert.deepEqual(s.paths(), [])
    }
  })

  test("src/ 아래이거나 소스 파일이 든 후보를 표시한다", () => {
    const s = setup()
    s.file("src/node_modules/a.ts")
    s.file("app/build/x/Main.java")
    s.file("app/build/generated/B.java")
    s.file("node_modules/a.ts")
    const out = s.survey().stdout
    assert.ok(out.includes(`${join(s.dir, "src/node_modules")}  [살펴볼 것: src/ 아래]\n`), out)
    assert.ok(out.includes(`${join(s.dir, "app/build")}  [살펴볼 것: 소스 파일 x/Main.java]\n`), out)
    assert.ok(out.includes(`${join(s.dir, "node_modules")}\n`), out)
  })

  test("--path 는 승인한 경로만 지우고 목록에 없는 경로는 거부한다", () => {
    const s = setup()
    const build = s.file("app/build/a")
    const modules = s.file("node_modules/a")
    s.survey()
    assert.equal(s.remove("--apply", "--path", join(s.dir, "src")).code, 2)
    assert.equal(s.remove("--apply", "--path", join(s.dir, "app/build")).code, 0)
    assert.ok(!existsSync(build) && existsSync(modules))
  })

  test("--path 로 승인한 경로와 앞부분만 같은 폴더나 그 상위 폴더는 승인한 것으로 보지 않는다", () => {
    const s = setup()
    const build = s.file("app/build/a")
    const sibling = s.file("app/build-tools/node_modules/a")
    s.survey()
    assert.equal(s.paths().length, 2)
    assert.equal(s.remove("--apply", "--path", s.dir).code, 2)
    assert.ok(existsSync(build) && existsSync(sibling))
    assert.equal(s.remove("--apply", "--path", join(s.dir, "app/build")).code, 0)
    assert.ok(!existsSync(build) && existsSync(sibling))
  })

  test("조사 뒤 다른 폴더로 바뀌었거나 더는 무시하지 않으면 남긴다", () => {
    const s = setup()
    s.file("app/build/a")
    const modules = s.file("node_modules/a")
    s.survey()
    renameSync(join(s.dir, "app/build"), join(s.dir, "app/old"))
    const replaced = s.file("app/build/new")
    write(join(s.dir, ".gitignore"), "app/build/\n")
    const done = s.remove("--apply")
    assert.ok(done.stdout.includes("조사 때와 다른 폴더다") && done.stdout.includes("git 이 무시하지 않는다"), done.stdout)
    assert.ok(existsSync(replaced) && existsSync(modules))
  })

  test("목록의 경로가 조사한 프로젝트 안이 아니거나 링크를 거치면 지우지 않는다", () => {
    const s = setup()
    const kept = s.file("app/build/a")
    s.survey()
    // `app` 폴더의 이름 앞부분만 같은 프로젝트다
    s.edit(([item]) => [{ ...item, project: join(s.dir, "ap") }])
    assert.ok(s.remove("--apply").stdout.includes("[유지]"))
    assert.ok(existsSync(kept))

    const t = setup()
    t.file("node_modules/a")
    t.survey()
    // 조사 뒤 프로젝트 폴더의 이름이 바뀌고 그 자리에 링크가 생겼다. dev, ino, 생성 시각은 그대로다
    const moved = join(t.box.root, "moved")
    renameSync(t.dir, moved)
    symlinkSync(moved, t.dir)
    // 메모리 git 은 옮긴 저장소를 모른다. 실제 git 처럼 링크 안에서도 무시하는 폴더이고 추적하는 파일이 없다고 답한다
    t.box.builtin("git", () => ({}))
    const done = t.remove("--apply")
    assert.ok(done.stdout.includes("[유지]"), done.stdout)
    assert.ok(existsSync(join(moved, "node_modules/a")))
  })

  test("dev, ino, 생성 시각 가운데 하나만 조사 때와 달라도 지우지 않는다", () => {
    const s = setup()
    const kept = s.file("app/build/a")
    s.survey()
    const original = JSON.parse(readFileSync(s.json, "utf8")).items
    for (const key of ["dev", "ino", "birthtime_ns"]) {
      s.edit(() => original.map((item: object) => ({ ...item, [key]: "1" })))
      assert.ok(s.remove("--apply").stdout.includes("조사 때와 다른 폴더다"), key)
      assert.ok(existsSync(kept), key)
    }
  })

  test("이미 없는 폴더는 유지로 알리고, 지우지 못한 폴더는 실패로 세며, 나머지는 계속 지운다", () => {
    const s = setup()
    s.file("app/build/a")
    const stuck = s.file("node_modules/a")
    const last = s.file("web/node_modules/a")
    s.survey()
    s.edit((items) => items.map((item, i) => ({ ...item, size_bytes: i === 2 ? null : 2048 })))
    const [gone, modules, web] = s.paths()
    renameSync(gone, join(s.dir, "moved"))
    const dry = s.remove()
    assert.equal(
      dry.stdout,
      `## dry-run (변경 없음, 실제 삭제는 --apply)\n[유지]     2K  ${gone}  이미 없다\n[삭제 예정]     2K  ${modules}\n[삭제 예정]     0K  ${web}\n\n삭제 예정 2개 2K, 유지 1개, 실패 0개\n`,
    )
    const done = withUndeletable(modules, () => s.remove("--apply"))
    assert.equal(done.code, 1, done.stderr)
    assert.ok(done.stdout.startsWith(`## 실행\n[유지]     2K  ${gone}  이미 없다\n[실패]     2K  ${modules}  `), done.stdout)
    assert.ok(done.stdout.endsWith(`[삭제]     0K  ${web}\n\n삭제 1개 0K, 유지 1개, 실패 1개\n`), done.stdout)
    assert.ok(existsSync(stuck) && !existsSync(last))
  })

  test("권한이 없어 읽지 못한 폴더는 없다고 하지 않고, 남기며 1 로 끝난다. 나머지는 계속 지운다", () => {
    for (const args of [[], ["--apply"]]) {
      const s = setup()
      const kept = s.file("app/build/a")
      const other = s.file("node_modules/a")
      s.survey()
      const locked = join(s.dir, "app/build")
      const done = withUnstatable(locked, () => s.remove(...args))
      assert.ok(done.stdout.includes(`${locked}  확인하지 못함: [Errno 13] Permission denied\n`) && !done.stdout.includes("이미 없다"), done.stdout)
      assert.ok(done.stdout.endsWith("유지 1개, 실패 0개\n"), done.stdout)
      assert.equal(done.code, 1, done.stderr)
      assert.ok(existsSync(kept))
      assert.equal(existsSync(other), args.length === 0)
    }
  })

  test("조사할 때 식별 값을 읽지 못한 폴더는 읽지 못했다고 알리고 후보에 넣지 않는다", () => {
    const s = setup()
    s.file("app/build/a")
    const locked = join(s.dir, "app/build")
    // 메모리 git 은 같은 lstat 을 쓰므로, 무시하고 추적하지 않는 폴더라는 답을 대신 준다
    s.box.builtin("git", () => ({}))
    const done = withUnstatable(locked, () => s.survey())
    assert.equal(done.code, 1, done.stderr)
    assert.ok(done.stdout.includes(`[읽지 못함] ${locked}\n`), done.stdout)
    assert.ok(!s.paths().includes(locked))
  })

  test("목록에 값이 빠지거나 빈 항목이 하나라도 있으면 다른 항목도 지우지 않는다", () => {
    const s = setup()
    const kept = s.file("app/build/a")
    s.survey()
    const [item] = JSON.parse(readFileSync(s.json, "utf8")).items
    for (const key of ["path", "project", "dev", "ino", "birthtime_ns"]) {
      for (const value of [undefined, ""]) {
        s.edit(() => [item, { ...item, [key]: value }])
        assert.equal(s.remove("--apply").code, 2, `${key}=${value}`)
        assert.ok(existsSync(kept), `${key}=${value}`)
      }
    }
  })

  test("형식이 틀린 목록, 없는 프로젝트는 2 다", () => {
    const s = setup()
    write(s.json, JSON.stringify({ items: [{ path: s.dir }] }))
    assert.equal(s.remove("--apply").code, 2)
    assert.equal(s.survey([join(s.box.root, "none")]).code, 2)
    assert.equal(s.survey([]).code, 2)
    assert.equal(s.box.run("delete_artifacts", ["--apply"]).code, 2)
  })
})
