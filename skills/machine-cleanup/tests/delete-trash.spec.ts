// delete_trash 의 명령 경계 테스트. 임시 홈의 .Trash 안 항목만 지운다.

import assert from "node:assert/strict"
import { existsSync, lstatSync, mkdirSync, readFileSync, rmSync, symlinkSync, utimesSync } from "node:fs"
import { join } from "node:path"
import { describe, test } from "node:test"
import { Sandbox, withUndeletable, withUnreadable, withUnstatable, write } from "./helpers.ts"

function setup() {
  const box = new Sandbox()
  const trash = join(box.home, ".Trash")
  mkdirSync(trash, { recursive: true })
  // 조사 목록의 식별 값. survey_system.ts 가 쓰는 값과 같은 꼴이다
  const id = (path: string) => {
    const st = lstatSync(path, { bigint: true })
    return { dev: String(st.dev), ino: String(st.ino), mtime_ms: Number(st.mtimeMs), birthtime_ns: String(st.birthtimeNs) }
  }
  // 휴지통 맨 위 항목 하나(파일)와 조사 목록의 항목
  const file = (name: string, body = "x") => write(join(trash, name), body)
  const item = (name: string, size = 1024) => ({ name, size_bytes: size, ...id(join(trash, name)) })
  const input = (items: object[], base = trash) => write(join(box.root, "t.json"), JSON.stringify({ base, items }))
  const run = (items: object[], args: string[] = [], base = trash) => box.run("delete_trash", [input(items, base), ...args])
  return { box, trash, file, item, input, run, id }
}

describe("dry-run 과 --apply", () => {
  test("dry-run 은 지우지 않고 삭제 예정만 보인다", () => {
    const { trash, file, item, run } = setup()
    const path = file("a.txt")
    const done = run([item("a.txt", 2048)])
    assert.equal(done.code, 0, done.stderr)
    assert.ok(done.stdout.startsWith("## dry-run (변경 없음, 실제 삭제는 --apply)\n"), done.stdout)
    assert.ok(done.stdout.includes(`[삭제 예정]     2K  ${join(trash, "a.txt")}\n`), done.stdout)
    assert.ok(existsSync(path))
  })

  test("--apply 는 목록의 항목만 지우고, 조사 뒤 들어온 항목은 남기고 개수를 알린다", () => {
    const { trash, file, item, run } = setup()
    const listed = file("before.txt")
    const dirItem = write(join(trash, "dir", "inner.txt"), "z")
    const items = [item("before.txt"), item("dir")]
    const late = file("late.txt")
    const done = run(items, ["--apply"])
    assert.equal(done.code, 0, done.stderr)
    assert.ok(done.stdout.startsWith("## 실행\n"), done.stdout)
    assert.ok(!existsSync(listed) && !existsSync(dirItem))
    assert.ok(existsSync(late), "조사 뒤 들어온 항목은 지우지 않는다")
    assert.ok(done.stdout.includes("목록에 없어 건드리지 않은 항목 1개"), done.stdout)
    assert.ok(done.stdout.includes("\n## 합계\n   2개"), done.stdout)
  })

  test("폴더 안의 링크는 따라가지 않고 링크만 지운다", () => {
    const { box, trash, item, run } = setup()
    const outside = write(join(box.root, "outside", "keep.txt"), "k")
    mkdirSync(join(trash, "folder"))
    symlinkSync(join(box.root, "outside"), join(trash, "folder", "link"))
    const done = run([item("folder")], ["--apply"])
    assert.equal(done.code, 0, done.stderr)
    assert.ok(!existsSync(join(trash, "folder")))
    assert.ok(existsSync(outside), "링크가 가리키는 바깥 파일은 남는다")
  })
})

describe("지우기 직전 재확인", () => {
  test("같은 이름으로 다른 항목이 다시 들어와 수정 시각이 달라지면 남긴다", () => {
    const { trash, file, item, run } = setup()
    const path = file("a.txt")
    const it = item("a.txt")
    assert.match(run([it]).stdout, /삭제 예정/)
    const later = Date.now() / 1000 + 100
    utimesSync(path, later, later)
    const done = run([it], ["--apply"])
    assert.equal(done.code, 0, done.stderr)
    assert.ok(done.stdout.includes(`[유지]     1K  ${join(trash, "a.txt")}  조사 뒤 항목이 바뀌었다`), done.stdout)
    assert.ok(existsSync(path))
  })

  test("같은 이름과 수정 시각을 가진 다른 파일이 들어와도 inode 가 다르면 남긴다", () => {
    const { file, item, run, id } = setup()
    const path = file("a.txt", "original")
    const it = item("a.txt")
    // 복원한 뒤 같은 이름으로 다른 파일을 넣고 수정 시각을 원본에 맞춘다
    rmSync(path)
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 30) // 커널 시각 해상도(수 ms)보다 길게 쉰다
    file("a.txt", "another file")
    utimesSync(path, (it.mtime_ms + 0.5) / 1000, (it.mtime_ms + 0.5) / 1000) // 밀리초 한가운데로 맞춰 반올림 오차를 피한다
    assert.equal(id(path).mtime_ms, it.mtime_ms, "수정 시각은 같게 맞췄다")
    const done = run([it], ["--apply"])
    assert.equal(done.code, 0, done.stderr)
    // 파일 시스템이 지운 inode 를 곧바로 다시 쓰면(리눅스 ext4 등) 생성 시각이 다른 것으로 가린다
    assert.ok(done.stdout.includes("[유지]"), done.stdout)
    assert.ok(done.stdout.includes("조사 때와 다른 항목이다") || done.stdout.includes("조사 뒤 항목이 바뀌었다"), done.stdout)
    assert.ok(existsSync(path), "승인받지 않은 파일은 지우지 않는다")
  })

  test("dev, ino, 생성 시각 가운데 하나만 조사 때와 달라도 남긴다", () => {
    const { file, item, run } = setup()
    const path = file("a.txt")
    for (const key of ["dev", "ino", "birthtime_ns"]) {
      const done = run([{ ...item("a.txt"), [key]: "1" }], ["--apply"])
      assert.ok(done.stdout.includes("[유지]"), `${key}: ${done.stdout}`)
      assert.ok(existsSync(path), key)
    }
  })

  test("이름이 휴지통 안의 링크를 거쳐 바깥 항목을 가리키면 지우지 않는다", () => {
    const { box, trash, run, id } = setup()
    mkdirSync(join(box.root, "outside", "folder"), { recursive: true })
    const victim = write(join(box.root, "outside", "victim.txt"), "v")
    symlinkSync(join(box.root, "outside", "folder"), join(trash, "link"))
    // 글자로 풀면 ~/.Trash/victim.txt 지만 실제로는 링크를 따라간 폴더의 옆 파일이다
    const done = run([{ name: "link/../victim.txt", size_bytes: 1, ...id(victim) }], ["--apply"])
    assert.ok(done.stdout.includes("[유지]"), done.stdout)
    assert.ok(existsSync(victim))
  })

  test("지우지 못한 항목은 실패로 세고 종료 코드 1 이며, 나머지는 계속 지운다", () => {
    const { trash, file, item, run } = setup()
    const stuck = file("a.txt")
    const other = file("b.txt")
    const items = [item("a.txt", 1024), item("b.txt", 2048), { ...item("a.txt", 4096), dev: "1" }, { ...item("b.txt"), size_bytes: null, ino: "1" }]
    const done = withUndeletable(stuck, () => run(items, ["--apply"]))
    assert.equal(done.code, 1, done.stderr)
    assert.ok(done.stdout.includes(`[실패]     1K  ${join(trash, "a.txt")}  `), done.stdout)
    assert.ok(done.stdout.includes("\n## 합계\n   1개     2K  삭제 (미확인 0개)\n   1개     1K  실패 (미확인 0개)\n   2개     4K  유지 (미확인 1개)\n"), done.stdout)
    assert.ok(existsSync(stuck) && !existsSync(other))
  })

  test("목록에 없는 항목의 수에는 남긴 항목을 넣지 않고, 휴지통을 다시 읽지 못하면 모른다고 알린다", () => {
    const { trash, file, item, run } = setup()
    for (const name of ["a.txt", "late.txt"]) file(name)
    const items = [item("a.txt")]
    assert.ok(run(items).stdout.includes("목록에 없어 건드리지 않은 항목 1개"))
    const done = withUnreadable(trash, () => run(items))
    assert.equal(done.code, 0, done.stderr)
    assert.ok(done.stdout.includes("알 수 없다") && !done.stdout.includes("건드리지 않은 항목"), done.stdout)
  })

  test("이미 없는 항목은 유지로 알리고 실패로 세지 않는다", () => {
    const { item, file, run } = setup()
    const path = file("gone.txt")
    const it = item("gone.txt")
    run([it], ["--apply"])
    assert.ok(!existsSync(path))
    const again = run([it], ["--apply"])
    assert.equal(again.code, 0, again.stderr)
    assert.ok(again.stdout.includes("  이미 없다\n"), again.stdout)
  })

  test("권한이 없어 읽지 못한 항목은 없다고 하지 않고, 남기며 1 로 끝난다. 나머지는 계속 지운다", () => {
    for (const args of [[], ["--apply"]]) {
      const { file, item, run } = setup()
      const [locked, other] = [file("a.txt"), file("b.txt")]
      const items = [item("a.txt"), item("b.txt")]
      const done = withUnstatable(locked, () => run(items, args))
      assert.ok(done.stdout.includes(`[유지]     1K  ${locked}  확인하지 못함: [Errno 13] Permission denied\n`) && !done.stdout.includes("이미 없다"), done.stdout)
      assert.equal(done.code, 1, done.stderr)
      assert.ok(existsSync(locked))
      assert.equal(existsSync(other), args.length === 0)
    }
  })

  test("휴지통 바로 아래가 아닌 이름은 지우지 않고 남긴다", () => {
    const { box, trash, file, run, id } = setup()
    const outside = write(join(box.home, "precious.txt"), "p")
    file("ok.txt")
    for (const name of ["../precious.txt", "sub/../../precious.txt", "..", ".", ""]) {
      const done = run([{ name, size_bytes: 1, ...id(outside) }], ["--apply"])
      assert.equal(done.code, 0, `${name}: ${done.stderr}`)
      assert.ok(done.stdout.includes("[유지]"), `${name}: ${done.stdout}`)
      assert.ok(existsSync(outside) && existsSync(trash), name)
    }
  })
})

describe("입력 검사", () => {
  test("기준 폴더가 이 맥의 ~/.Trash 가 아니면 2 이고 아무것도 지우지 않는다", () => {
    const { box, file, item, run } = setup()
    const path = file("a.txt")
    const other = join(box.root, "other", ".Trash")
    mkdirSync(other, { recursive: true })
    for (const base of [other, join(box.home, "projects")]) {
      const done = run([item("a.txt")], ["--apply"], base)
      assert.equal(done.code, 2, done.stderr)
      assert.ok(done.stderr.includes("입력을 읽을 수 없다"), done.stderr)
      assert.ok(existsSync(path))
    }
  })

  test("형식이 틀리면 2 이고 아무것도 지우지 않는다", () => {
    const { box, trash, file, item, run } = setup()
    const path = file("a.txt")
    const cases: object[][] = [[{ name: 1, mtime_ms: 1 }], [{ name: "a.txt" }], [item("a.txt"), { name: "b.txt", mtime_ms: "x" }], [{ ...item("a.txt"), ino: undefined }]]
    for (const items of cases) {
      const done = run(items, ["--apply"])
      assert.equal(done.code, 2, done.stderr)
      assert.ok(existsSync(path))
    }
    const broken = write(join(box.root, "b.json"), JSON.stringify({ base: trash }))
    assert.equal(box.run("delete_trash", [broken, "--apply"]).code, 2)
    assert.equal(box.run("delete_trash", [join(box.root, "none.json")]).code, 2)
  })

  test("한 항목의 값 하나만 꼴이 틀려도 다른 항목까지 지우지 않는다", () => {
    const { file, item, input, box } = setup()
    const path = file("a.txt")
    // JSON 의 1e999 는 유한한 수가 아니다
    const wrong: [string, string][] = [
      ["name", "1"],
      ["dev", "1"],
      ["ino", "1"],
      ["mtime_ms", '"x"'],
      ["mtime_ms", "1e999"],
      ["birthtime_ns", "1"],
      ["size_bytes", '"x"'],
      ["size_bytes", "1e999"],
    ]
    for (const [key, value] of wrong) {
      const list = input([item("a.txt"), { ...item("a.txt"), [key]: "@" }])
      write(list, readFileSync(list, "utf8").replace('"@"', value))
      const done = box.run("delete_trash", [list, "--apply"])
      assert.equal(done.code, 2, `${key}=${value}: ${done.stdout}`)
      assert.ok(existsSync(path), `${key}=${value}`)
    }
  })

  test("크기를 재지 못한 항목도 지운다", () => {
    const { file, item, run } = setup()
    const paths = [file("a.txt"), file("b.txt")]
    const done = run(
      [
        { ...item("a.txt"), size_bytes: null },
        { ...item("b.txt"), size_bytes: undefined },
      ],
      ["--apply"],
    )
    assert.equal(done.code, 0, done.stderr)
    assert.ok(done.stdout.includes("\n## 합계\n   2개    미확인  삭제 (미확인 2개)\n"), done.stdout)
    assert.ok(!paths.some((p) => existsSync(p)))
  })

  test("인자 없이 부르면 사용법 오류이고 -h 는 도움말이다", () => {
    const { box } = setup()
    assert.equal(box.run("delete_trash", []).code, 2)
    const help = box.run("delete_trash", ["-h"])
    assert.equal(help.code, 0)
    assert.ok(help.stdout.startsWith("usage: "))
  })
})

test("미리보기와 실행에서 실제 0과 미확인을 나눠 합산한다", () => {
  const { file, item, run } = setup()
  for (const n of ["empty", "known", "unknown"]) file(n)
  const items = [item("empty", 0), item("known", 8192), { ...item("unknown"), size_bytes: null }]
  assert.match(run([items[0]]).stdout, /1개 +0K +삭제 예정 \(미확인 0개\)/)
  for (const args of [[], ["--apply"]]) {
    const { stdout } = run(items, args)
    assert.match(stdout, /미확인 +.*unknown/)
    assert.match(stdout, /3개 +8K +삭제( 예정)? \(미확인 1개\)/)
  }
})
