// survey_artifacts 와 delete_artifacts 의 명령 경계 테스트. 임시 저장소의 폴더만 지운다.

import assert from "node:assert/strict"
import { existsSync, mkdirSync, readFileSync, renameSync, symlinkSync } from "node:fs"
import { join, relative } from "node:path"
import { describe, test } from "node:test"
import { memoryGit, Repo, Sandbox, withUnreadable, write } from "./helpers.ts"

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
  return { box, dir, repo, tracked, source, ref, file, json, survey, paths, remove }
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

  test("형식이 틀린 목록, 없는 프로젝트는 2 다", () => {
    const s = setup()
    write(s.json, JSON.stringify({ items: [{ path: s.dir }] }))
    assert.equal(s.remove("--apply").code, 2)
    assert.equal(s.survey([join(s.box.root, "none")]).code, 2)
    assert.equal(s.survey([]).code, 2)
  })
})
