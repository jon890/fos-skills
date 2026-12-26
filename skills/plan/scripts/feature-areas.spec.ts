// 기능 영역 검사가 임시 git 저장소에서 세 가지를 잡고 값 없는 저장소는 그대로 두는지 본다.
// adr-docs.ts check 로 부르므로 종료 코드, --changed-since, --scope 까지 함께 본다.

import assert from "node:assert/strict"
import { mkdirSync, renameSync } from "node:fs"
import { join } from "node:path"
import { describe, test } from "node:test"
import { git, run, SCRIPTS_DIR, tempDir, write } from "../tests/helpers.ts"

const SCRIPT = [process.execPath, join(SCRIPTS_DIR, "adr-docs.ts")]

function repo(files: Record<string, string>) {
  const root = tempDir("feature-areas-")
  git(root, "init", "-q", "-b", "main")
  git(root, "config", "user.email", "t@example.com")
  git(root, "config", "user.name", "t")
  writeFiles(root, files)
  git(root, "add", "-A")
  git(root, "commit", "-qm", "init")
  return root
}

function writeFiles(root: string, files: Record<string, string>) {
  for (const [path, text] of Object.entries(files)) write(join(root, path), text)
}

function check(root: string, args: string[] = ["check"]) {
  const done = run(SCRIPT, { cwd: root, args })
  return { code: done.code, out: done.stdout.split("\n").filter(Boolean), err: done.stderr }
}

function feature(lines: string[]) {
  return lines.filter((line) => line.includes("FEATURE_"))
}

const overlay = (rows: string) => `# plan 오버레이\n\n| 값 | 값 |\n| --- | --- |\n${rows}`
const placed = (areas: string, extra = "") => overlay(`| 기능 폴더 배치 | \`영역\` |\n| 기능 영역 | ${areas} |\n${extra}`)

describe("기능 영역 검사", () => {
  test("값을 적지 않으면 옛 자리와 목록에 없는 영역과 제외 파일을 보지 않는다", () => {
    const root = repo({
      "docs/features/login/spec.md": "# 스펙\n",
      "docs/features/billing/pay/spec.md": "# 스펙\n",
      "docs/features/billing/pay/INDEX.md": "# 목록\n",
    })
    const r = check(root)
    assert.equal(r.code, 0, r.err)
    assert.deepEqual(feature(r.out), [])
  })

  test("목록에 없는 영역 폴더는 잡고, 목록에 있는 영역의 기능 폴더는 잡지 않는다", () => {
    const root = repo({
      ".claude/plan-overlay.md": placed("`board`"),
      "docs/features/board/login/spec.md": "# 스펙\n",
      "docs/features/billing/pay/spec.md": "# 스펙\n",
    })
    const r = check(root)
    assert.equal(r.code, 1)
    assert.deepEqual(feature(r.out), ["docs/features/billing:1: FEATURE_AREA 목록에 없는 영역 폴더다"])
  })

  test("영역 없이 옛 자리에 둔 기능 폴더와 파일은 잡고, 영역 아래 기능 폴더는 잡지 않는다", () => {
    const root = repo({
      ".claude/plan-overlay.md": placed("`board`"),
      "docs/features/notes.md": "# 메모\n",
      "docs/features/login/spec.md": "# 스펙\n",
      "docs/features/board/loose.md": "# 메모\n",
      "docs/features/board/login/spec.md": "# 스펙\n",
    })
    const r = check(root)
    assert.equal(r.code, 1)
    assert.deepEqual(feature(r.out), [
      "docs/features/board/loose.md:1: FEATURE_FLAT 기능 폴더 없이 영역 바로 아래에 둔 파일이다",
      "docs/features/login:1: FEATURE_FLAT 영역 없이 옛 자리에 둔 기능 폴더다",
      "docs/features/notes.md:1: FEATURE_FLAT 영역 없이 옛 자리에 둔 파일이다",
    ])
  })

  test("기능 루트와 영역 바로 아래의 README.md 는 잡지 않고, 같은 자리의 다른 파일은 잡는다", () => {
    const intro = {
      ".claude/plan-overlay.md": placed("`board` `merge`"),
      "docs/features/README.md": "# 기능\n",
      "docs/features/board/README.md": "# 보드\n",
      "docs/features/board/login/spec.md": "# 스펙\n",
    }
    const clean = check(repo(intro))
    assert.equal(clean.code, 0, [...clean.out, clean.err].join("\n"))
    assert.deepEqual(feature(clean.out), [])

    const r = check(
      repo({
        ...intro,
        "docs/features/notes.md": "# 메모\n",
        "docs/features/board/notes.md": "# 메모\n",
        // 대소문자를 가리지 않는 파일 시스템에서 README.md 를 덮지 않게 README 가 없는 영역에 둔다
        "docs/features/merge/readme.md": "# 소문자\n",
        "docs/features/login/README.md": "# 옛 기능\n",
      }),
    )
    assert.equal(r.code, 1)
    assert.deepEqual(feature(r.out), [
      "docs/features/board/notes.md:1: FEATURE_FLAT 기능 폴더 없이 영역 바로 아래에 둔 파일이다",
      "docs/features/login:1: FEATURE_FLAT 영역 없이 옛 자리에 둔 기능 폴더다",
      "docs/features/merge/readme.md:1: FEATURE_FLAT 기능 폴더 없이 영역 바로 아래에 둔 파일이다",
      "docs/features/notes.md:1: FEATURE_FLAT 영역 없이 옛 자리에 둔 파일이다",
    ])
  })

  test("tasks 만 있는 옛 폴더는 기능 폴더이고, 다른 기능 폴더를 담으면 목록에 없는 영역이다", () => {
    const root = repo({
      ".claude/plan-overlay.md": placed("`board`"),
      "docs/features/login/tasks/a.md": "# 계획\n",
      "docs/features/billing/pay/tasks/a.md": "# 계획\n",
      "docs/features/board/login/tasks/a.md": "# 계획\n",
    })
    const r = check(root)
    assert.equal(r.code, 1)
    assert.deepEqual(feature(r.out), ["docs/features/billing:1: FEATURE_AREA 목록에 없는 영역 폴더다", "docs/features/login:1: FEATURE_FLAT 영역 없이 옛 자리에 둔 기능 폴더다"])

    const named = repo({
      ".claude/plan-overlay.md": placed("`board`"),
      "docs/features/board/tasks/a.md": "# 계획\n",
    })
    assert.equal(check(named).code, 0, "목록에 있는 영역 바로 아래 tasks 는 그 이름의 기능 폴더다")
  })

  test("커밋하지 않고 기능 폴더를 옮기면 옛 자리 위반이 남지 않는다", () => {
    const root = repo({
      ".claude/plan-overlay.md": placed("`board`"),
      "docs/features/login/spec.md": "# 스펙\n",
    })
    mkdirSync(join(root, "docs/features/board"), { recursive: true })
    renameSync(join(root, "docs/features/login"), join(root, "docs/features/board/login"))
    const moved = check(root)
    assert.equal(moved.code, 0, [...moved.out, moved.err].join("\n"))
    assert.deepEqual(feature(moved.out), [])
  })

  test("기능 폴더에 두지 않기로 한 파일은 잡고, 정하지 않았거나 기능 폴더 밖이면 잡지 않는다", () => {
    const files = {
      "docs/INDEX.md": "# 밖\n",
      "docs/features/INDEX.md": "# 루트\n",
      "docs/features/board/INDEX.md": "# 영역\n",
      "docs/features/board/login/spec.md": "# 스펙\n",
      "docs/features/board/login/extra/INDEX.md": "# 목록\n",
      "docs/features/login/INDEX.md": "# 옛\n",
    }
    const off = repo({ ".claude/plan-overlay.md": placed("`board`"), ...files })
    assert.deepEqual(
      feature(check(off).out).filter((line) => line.includes("FEATURE_EXCLUDED")),
      [],
    )

    const on = repo({
      ".claude/plan-overlay.md": placed("`board`", "| 기능 폴더 제외 | `INDEX.md` `docs/features/board/login/spec.md` |\n"),
      ...files,
    })
    const caught = check(on)
    assert.equal(caught.code, 1)
    assert.deepEqual(
      feature(caught.out).filter((line) => line.includes("FEATURE_EXCLUDED")),
      [
        "docs/features/board/login/extra/INDEX.md:1: FEATURE_EXCLUDED 기능 폴더에 두지 않기로 한 파일이다",
        "docs/features/board/login/spec.md:1: FEATURE_EXCLUDED 기능 폴더에 두지 않기로 한 파일이다",
        "docs/features/login/INDEX.md:1: FEATURE_EXCLUDED 기능 폴더에 두지 않기로 한 파일이다",
      ],
    )

    const flat = repo({
      ".claude/plan-overlay.md": overlay("| 기능 폴더 제외 | `INDEX.md` |\n"),
      "docs/INDEX.md": "# 밖\n",
      "docs/features/INDEX.md": "# 루트\n",
      "docs/features/login/INDEX.md": "# 안\n",
      "docs/features/login/spec.md": "# 스펙\n",
    })
    const only = check(flat)
    assert.equal(only.code, 1)
    assert.deepEqual(feature(only.out), ["docs/features/login/INDEX.md:1: FEATURE_EXCLUDED 기능 폴더에 두지 않기로 한 파일이다"])
  })

  test("배치에 적은 폴더만 보고, 그 밖 기능 문서는 보지 않는다", () => {
    const root = repo({
      ".claude/plan-overlay.md": overlay("| 기능 폴더 배치 | `app/docs/features` 영역 |\n| 기능 영역 | `board` |\n"),
      "docs/features/login/spec.md": "# 스펙\n",
      "app/docs/features/board/login/spec.md": "# 스펙\n",
      "app/docs/features/billing/pay/spec.md": "# 스펙\n",
    })
    const r = check(root)
    assert.equal(r.code, 1)
    assert.deepEqual(feature(r.out), ["app/docs/features/billing:1: FEATURE_AREA 목록에 없는 영역 폴더다"])
  })

  test("영역 목록은 JSON 배열이나 이름 객체로 읽을 수 있다", () => {
    const array = repo({
      ".claude/plan-overlay.md": placed("`docs/areas.json`"),
      "docs/areas.json": '["board"]\n',
      "docs/features/board/login/spec.md": "# 스펙\n",
    })
    assert.equal(check(array).code, 0, check(array).out.join("\n"))

    const objects = repo({
      ".claude/plan-overlay.md": placed("`docs/areas.json`"),
      "docs/areas.json": '{"areas":[{"name":"board","holds":"보드"}]}\n',
      "docs/features/billing/pay/spec.md": "# 스펙\n",
    })
    const r = check(objects)
    assert.deepEqual(feature(r.out), ["docs/features/billing:1: FEATURE_AREA 목록에 없는 영역 폴더다"])

    const bom = repo({
      ".claude/plan-overlay.md": placed("`docs/areas.json`"),
      "docs/areas.json": '\uFEFF["board"]\n',
      "docs/features/board/login/spec.md": "# 스펙\n",
    })
    assert.equal(check(bom).code, 0, check(bom).err)
  })

  test("areas 가 객체면 열쇠를 영역 이름으로 읽고 값은 보지 않는다", () => {
    const files = {
      ".claude/plan-overlay.md": placed("`docs/areas.json`"),
      "docs/areas.json": '{"areas":{"board":"보드 화면","merge":{"name":"billing"}}}\n',
      "docs/features/board/login/spec.md": "# 스펙\n",
      "docs/features/merge/queue/spec.md": "# 스펙\n",
    }
    const known = check(repo(files))
    assert.equal(known.code, 0, [...known.out, known.err].join("\n"))

    const unknown = check(repo({ ...files, "docs/features/billing/pay/spec.md": "# 스펙\n" }))
    assert.equal(unknown.code, 1)
    assert.deepEqual(feature(unknown.out), ["docs/features/billing:1: FEATURE_AREA 목록에 없는 영역 폴더다"])
  })

  test("주석 안의 기능 영역 행은 읽지 않는다", () => {
    const root = repo({
      ".claude/plan-overlay.md": "<!--\n| 기능 폴더 배치 | `영역` |\n| 기능 영역 | `billing` |\n-->\n| ADR 색인 생성 | 한다 |\n",
      "docs/features/login/spec.md": "# 스펙\n",
    })
    const r = check(root)
    assert.equal(r.code, 0, r.err)
    assert.deepEqual(feature(r.out), [])
  })

  test("형식이 틀리거나 영역 목록 파일을 읽지 못하면 종료 코드 2 다", () => {
    const cases: [string, Record<string, string>, RegExp][] = [
      ["배치 낱말", { ".claude/plan-overlay.md": overlay("| 기능 폴더 배치 | 폴더 |\n") }, /기능 폴더 배치/],
      ["영역 없음", { ".claude/plan-overlay.md": overlay("| 기능 폴더 배치 | `영역` |\n") }, /기능 영역이 필요/],
      ["배치 없음", { ".claude/plan-overlay.md": overlay("| 기능 영역 | `board` |\n") }, /기능 폴더 배치와 함께/],
      ["이름 형식", { ".claude/plan-overlay.md": placed("board") }, /백틱으로 감싸/],
      ["이름 중복", { ".claude/plan-overlay.md": placed("`board` `board`") }, /중복/],
      ["슬래시 이름", { ".claude/plan-overlay.md": placed("`board/x`") }, /\.json 경로/],
      ["이름 글자", { ".claude/plan-overlay.md": placed("`-board`") }, /이름이 아니다/],
      ["없는 파일", { ".claude/plan-overlay.md": placed("`docs/missing.json`") }, /읽지 못했다/],
      ["JSON 아님", { ".claude/plan-overlay.md": placed("`docs/areas.json`"), "docs/areas.json": "{" }, /JSON 이 아니다/],
      ["목록 아님", { ".claude/plan-overlay.md": placed("`docs/areas.json`"), "docs/areas.json": '{"areas":"board"}\n' }, /이름 목록이 아니다/],
      ["빈 목록", { ".claude/plan-overlay.md": placed("`docs/areas.json`"), "docs/areas.json": "[]\n" }, /비어 있다/],
      ["이름 없는 객체", { ".claude/plan-overlay.md": placed("`docs/areas.json`"), "docs/areas.json": '{"areas":[{}]}\n' }, /name 칸이 아니다/],
      ["빈 객체", { ".claude/plan-overlay.md": placed("`docs/areas.json`"), "docs/areas.json": '{"areas":{}}\n' }, /비어 있다/],
      ["객체의 틀린 이름", { ".claude/plan-overlay.md": placed("`docs/areas.json`"), "docs/areas.json": '{"areas":{"board/x":"보드"}}\n' }, /이름이 아니다/],
      ["areas 없는 객체", { ".claude/plan-overlay.md": placed("`docs/areas.json`"), "docs/areas.json": '{"board":"보드"}\n' }, /이름 목록이 아니다/],
      ["상위 경로", { ".claude/plan-overlay.md": placed("`../areas.json`") }, /저장소 루트 아래/],
      ["json 이 아닌 경로", { ".claude/plan-overlay.md": placed("`docs/areas`") }, /\.json 경로/],
      ["제외 중복", { ".claude/plan-overlay.md": placed("`board`", "| 기능 폴더 제외 | `INDEX.md` `INDEX.md` |\n") }, /기능 폴더 제외가 중복/],
      ["제외 밖 경로", { ".claude/plan-overlay.md": placed("`board`", "| 기능 폴더 제외 | `../INDEX.md` |\n") }, /기능 폴더 제외는 저장소 루트 아래/],
    ]
    for (const [label, files, pattern] of cases) {
      const r = check(repo(files))
      assert.equal(r.code, 2, label)
      assert.match(r.err, pattern, label)
    }
  })

  test("--changed-since 는 고친 쪽만 이번 위반으로 세고 나머지는 PR 밖이다", () => {
    const root = repo({
      ".claude/plan-overlay.md": placed("`board`"),
      "docs/features/login/spec.md": "# 스펙\n",
      "docs/features/board/ok/spec.md": "# 스펙\n",
      "README.md": "# 가\n",
    })
    git(root, "checkout", "-qb", "feature")
    writeFiles(root, { "README.md": "# 나\n" })
    const outside = check(root, ["check", "--changed-since", "main"])
    assert.equal(outside.code, 0, outside.out.join("\n"))
    assert.equal(outside.out[0], "PR 밖 위반:")
    assert.match(outside.out[1], /FEATURE_FLAT/)

    writeFiles(root, { "docs/features/billing/pay/spec.md": "# 스펙\n" })
    const added = check(root, ["check", "--changed-since", "main"])
    assert.equal(added.code, 1)
    assert.equal(added.out[0], "docs/features/billing:1: FEATURE_AREA 목록에 없는 영역 폴더다")
    assert.ok(added.out.includes("PR 밖 위반:"))
  })

  test("기준에 없던 기능 폴더 위반은 파일을 고치지 않아도 이번 변경이다", () => {
    const root = repo({
      ".claude/plan-overlay.md": placed("`board` `billing`"),
      "docs/features/billing/pay/spec.md": "# 스펙\n",
      "README.md": "# 가\n",
    })
    git(root, "checkout", "-qb", "feature")
    writeFiles(root, { ".claude/plan-overlay.md": placed("`board`") })
    const removed = check(root, ["check", "--changed-since", "main"])
    assert.equal(removed.code, 1, removed.out.join("\n"))
    assert.equal(removed.out[0], "docs/features/billing:1: FEATURE_AREA 목록에 없는 영역 폴더다")

    const turnedOn = repo({
      "docs/features/login/spec.md": "# 스펙\n",
      "README.md": "# 가\n",
    })
    git(turnedOn, "checkout", "-qb", "feature")
    writeFiles(turnedOn, { ".claude/plan-overlay.md": placed("`board`") })
    const added = check(turnedOn, ["check", "--changed-since", "main"])
    assert.equal(added.code, 1, added.out.join("\n"))
    assert.match(added.out[0], /docs\/features\/login:1: FEATURE_FLAT/)
  })

  test("기준의 기능 폴더 설정이 틀려도 검사는 이어 가고, 지금 위반을 이번 변경으로 센다", () => {
    const missingLayout = repo({
      ".claude/plan-overlay.md": overlay("| 기능 영역 | `board` |\n"),
      "docs/features/login/spec.md": "# 스펙\n",
    })
    git(missingLayout, "checkout", "-qb", "feature")
    writeFiles(missingLayout, { ".claude/plan-overlay.md": placed("`board`") })
    const layout = check(missingLayout, ["check", "--changed-since", "main"])
    assert.equal(layout.code, 1, layout.err)
    assert.match(layout.out[0], /docs\/features\/login:1: FEATURE_FLAT/)

    const missingFile = repo({
      ".claude/plan-overlay.md": placed("`docs/areas.json`"),
      "docs/features/login/spec.md": "# 스펙\n",
    })
    git(missingFile, "checkout", "-qb", "feature")
    writeFiles(missingFile, { "docs/areas.json": '["board"]\n' })
    const addedFile = check(missingFile, ["check", "--changed-since", "main"])
    assert.equal(addedFile.code, 1, addedFile.err)
    assert.match(addedFile.out[0], /docs\/features\/login:1: FEATURE_FLAT/)

    const brokenJson = repo({
      ".claude/plan-overlay.md": placed("`docs/areas.json`"),
      "docs/areas.json": "{",
      "docs/features/login/spec.md": "# 스펙\n",
    })
    git(brokenJson, "checkout", "-qb", "feature")
    writeFiles(brokenJson, { "docs/areas.json": '["board"]\n' })
    const fixed = check(brokenJson, ["check", "--changed-since", "main"])
    assert.equal(fixed.code, 1, fixed.err)
    assert.match(fixed.out[0], /docs\/features\/login:1: FEATURE_FLAT/)
  })

  test("--scope 밖 위반은 내지 않는다", () => {
    const root = repo({
      ".claude/plan-overlay.md": placed("`board`"),
      "docs/features/billing/pay/spec.md": "# 스펙\n",
      "docs/other/a.md": "# 가\n",
    })
    const hidden = check(root, ["check", "--scope", "docs/other"])
    assert.equal(hidden.code, 0, hidden.out.join("\n"))
    assert.deepEqual(feature(hidden.out), [])
    const shown = check(root, ["check", "--scope", "docs/features"])
    assert.equal(shown.code, 1)
    assert.deepEqual(feature(shown.out), ["docs/features/billing:1: FEATURE_AREA 목록에 없는 영역 폴더다"])
    const fileScope = check(root, ["check", "--scope", "docs/features/billing/pay/spec.md"])
    assert.equal(fileScope.code, 0, fileScope.out.join("\n"))
    assert.deepEqual(feature(fileScope.out), [])
    const folderScope = check(root, ["check", "--scope", "docs/features/billing"])
    assert.deepEqual(feature(folderScope.out), ["docs/features/billing:1: FEATURE_AREA 목록에 없는 영역 폴더다"])
  })
})
