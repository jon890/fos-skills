import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, utimesSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { basename, dirname, join } from "node:path"
import { test } from "../../../tests/helpers/repo-path-test.ts"
import { moveFolder } from "../../../tests/helpers/moved-folder.ts"
import { linkedWorktree } from "../../../tests/helpers/repo-git.ts"
import { ownMark } from "../spec/common-document.ts"
import { besideWarnings, copyWorkerSpec, ORCH_RELATIVE, receivedCommon, workerCommonPath as commonAt, workerSpecLine, writeOwnFile, writeWorkerCommon } from "./worker-spec-copy.ts"

test("지시서 본문의 상대 경로 식은 두 폴더 이름을 맞춘다", () => {
  const expected = /(^|[\s`'"(<[:=])(?:\.\/)?\.(?:orch|foreman)\/(?=(?:data|from-workers|specs(?=\/(?!spec-common\.md)))\/)/gm
  assert.equal(ORCH_RELATIVE.source, expected.source)
  assert.equal(ORCH_RELATIVE.flags, expected.flags)
})
import { coordinatorCommandWarning } from "../spec/spec.ts"

test("직접 실행처럼 읽히는 허락 줄만 경고한다", () => {
  assert.deepEqual(coordinatorCommandWarning("허락: ssh 서버 조회를 허락했다."), { no: 1, command: "ssh" })
  assert.deepEqual(coordinatorCommandWarning("허락: git rm 대량 삭제를 허락했다."), { no: 1, command: "대량 삭제" })
  assert.equal(coordinatorCommandWarning("허락: ssh 명령은 ask 로 코디네이터에게 보낸다."), null)
  assert.equal(coordinatorCommandWarning("허락: ssh 는 실행하지 않는다."), null)
  assert.deepEqual(coordinatorCommandWarning("허락: ssh 조회를 허락한다. 승인을 기다리지 않고 진행한다."), { no: 1, command: "ssh" })
})

test("다른 내용의 추적 파일은 원본 내용을 복사하고 from-workers 출력 경로는 유지한다", () => {
  const root = mkdtempSync(join(tmpdir(), "worker-spec-paths-"))
  try {
    const worktree = join(root, "worktree")
    const specs = join(root, ".orch", "specs")
    const handoff = join(root, ".orch", "from-workers", "result.md")
    const input = join(root, "input.md")
    const longer = join(root, "input.md-extra.md")
    const spec = join(specs, "spec-task.md")
    mkdirSync(specs, { recursive: true })
    mkdirSync(dirname(handoff), { recursive: true })
    mkdirSync(worktree)
    writeFileSync(handoff, "결과를 쓸 곳")
    writeFileSync(input, "최신 입력")
    writeFileSync(longer, "다른 입력")
    writeFileSync(join(worktree, "input.md"), "옛 입력")
    writeFileSync(spec, `입력: ${input}\n다른 입력: ${longer}\n출력: ${handoff}\n`)
    const body = readFileSync(copyWorkerSpec(spec, root, worktree, commonAt(worktree)), "utf8")
    assert.ok(body.includes(`출력: ${handoff}`), body)
    assert.ok(!body.includes(`입력: ${join(worktree, "input.md")}\n`), body)
    const copiedInput = /입력: (\S+\.md)\n/.exec(body)?.[1]
    assert.equal(readFileSync(copiedInput!, "utf8"), "최신 입력")
    const copiedLonger = /다른 입력: (\S+\.md)\n/.exec(body)?.[1]
    assert.equal(readFileSync(copiedLonger!, "utf8"), "다른 입력")
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test("계획과 인계 파일을 .orch/ 상대 경로로 적어도 worker 가 주 checkout 의 파일을 연다", () => {
  // 워크트리에는 git 이 무시한 .orch/ 가 없어, 상대 경로를 그대로 두면 worker 가 계획과 verify 결과를 찾지 못한다
  const root = realpathSync(mkdtempSync(join(tmpdir(), "worker-spec-orch-relative-")))
  try {
    const specs = join(root, ".orch", "specs")
    const worktree = join(root, "worktrees", "task")
    const planDir = join(root, ".orch", "data", "item", "plan", "p")
    const handoff = join(root, ".orch", "from-workers", "pending", "task", "verify-result.md")
    mkdirSync(specs, { recursive: true })
    mkdirSync(worktree, { recursive: true })
    mkdirSync(planDir, { recursive: true })
    mkdirSync(dirname(handoff), { recursive: true })
    writeFileSync(join(planDir, "phase-1.md"), "# phase 1")
    writeFileSync(handoff, "검증 결과")
    const spec = join(specs, "spec-task.md")
    writeFileSync(
      spec,
      [
        "계획 phase: `.orch/data/item/plan/p/phase-1.md`",
        "계획 폴더: .orch/data/item/plan/p/",
        "검증 결과: ./.orch/from-workers/pending/task/verify-result.md 를 읽는다.",
        "새로 쓸 곳: .orch/from-workers/pending/<워크트리 이름>/next.md",
        "화면은 워크트리의 `.orch/scratch/` 에 둔다.",
        "",
      ].join("\n"),
    )
    const body = readFileSync(copyWorkerSpec(spec, root, worktree, commonAt(worktree)), "utf8")
    const phase = /계획 phase: `(\S+)`/.exec(body)?.[1]
    assert.ok(phase?.startsWith(join(worktree, ".orch", "worker-specs")), body)
    assert.equal(readFileSync(phase!, "utf8"), "# phase 1")
    assert.ok(body.includes(`계획 폴더: ${planDir}/\n`), body)
    assert.ok(body.includes(`검증 결과: ${handoff} 를 읽는다.`), body)
    assert.ok(body.includes(`새로 쓸 곳: ${join(root, ".orch", "from-workers", "pending")}/<워크트리 이름>/next.md`), body)
    assert.ok(body.includes("워크트리의 `.orch/scratch/` 에 둔다."), body)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

// 주 checkout 의 orch 자료 폴더에 보고서와 옆 폴더를 둔 저장소. files 의 경로는 저장소 루트 기준이다
function attachmentRepo(files: Record<string, string>): { root: string; spec: string; done: () => void } {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "worker-spec-beside-")))
  for (const [rel, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, rel)), { recursive: true })
    writeFileSync(join(root, rel), text.replaceAll("<root>", root))
  }
  return { root, spec: join(root, ".orch/specs/spec-task.md"), done: () => rmSync(root, { recursive: true, force: true }) }
}

test("복사할 보고서가 옆 폴더와 옆 파일을 가리키면 worker 쪽에 없는 경로와 적을 절대 경로를 알린다", () => {
  const { root, spec, done } = attachmentRepo({
    ".orch/specs/spec-task.md": "# 일\n\n조사: `.orch/data/item/report.md` 를 읽는다\n",
    ".orch/data/item/report.md": "결과는 `eval/a.json` 과 eval/b.json, 표본은 cases/를 본다. [요약](summary.md) 도 있다. 새로 만들 곳은 `out/x.json` 이다.\n코드는 src/app.ts 다.\n",
    ".orch/data/item/eval/a.json": "{}",
    ".orch/data/item/eval/b.json": "{}",
    ".orch/data/item/cases/one.md": "표본",
    ".orch/data/item/summary.md": "요약",
    ".orch/data/item/src/app.ts": "",
    "src/app.ts": "",
  })
  try {
    const found = besideWarnings(spec, root, (rel) => rel.startsWith("src/"))
    assert.equal(found.length, 1, JSON.stringify(found))
    assert.equal(found[0].line, 3)
    assert.match(found[0].text, /`report\.md` 옆의 `eval\/`, `cases\/`, `summary\.md` /)
    for (const rel of ["eval/", "cases/", "summary.md"]) assert.ok(found[0].text.includes(`\`${join(root, ".orch/data/item", rel)}\``), found[0].text)
    assert.doesNotMatch(found[0].text, /out\/|src\//, "없는 파일과 저장소가 추적하는 파일은 알리지 않는다")
  } finally {
    done()
  }
})

test("옆 자료의 절대 경로를 지시서에 이미 적었으면 알리지 않고, 지시서 옆 첨부를 상대 경로로 적었으면 알린다", () => {
  const { root, spec, done } = attachmentRepo({
    ".orch/specs/spec-task.md": "조사: `.orch/data/item/report.md`, 폴더 `<root>/.orch/data/item/eval/`\n첨부는 `spec-task/input.md` 다. 다른 일은 spec-other.md 가 맡는다.\n",
    ".orch/specs/spec-other.md": "",
    ".orch/specs/spec-task/input.md": "입력",
    ".orch/data/item/report.md": "`eval/a.json`",
    ".orch/data/item/eval/a.json": "{}",
  })
  try {
    const found = besideWarnings(spec, root, () => false)
    assert.deepEqual(
      found.map(({ line }) => line),
      [2],
      JSON.stringify(found),
    )
    assert.match(found[0].text, /`spec-task\.md` 옆의 `spec-task\/` /)
  } finally {
    done()
  }
})

test("worker 가 저장소 자리에서 그대로 읽는 추적 문서와 복사하지 않는 반환 파일의 옆 자료는 알리지 않는다", () => {
  const { root, spec, done } = attachmentRepo({
    ".orch/specs/spec-task.md": "설계 `<root>/docs/design.md`, 검토 `.orch/from-workers/pr-1/review.md`\n",
    "docs/design.md": "`img/a.md`",
    "docs/img/a.md": "",
    ".orch/from-workers/pr-1/review.md": "`log/a.txt`",
    ".orch/from-workers/pr-1/log/a.txt": "",
  })
  try {
    assert.deepEqual(
      besideWarnings(spec, root, (rel) => rel.startsWith("docs/")),
      [],
    )
  } finally {
    done()
  }
})

test("ORCH_DIR 로 옮긴 orch 폴더의 인계 파일도 사본으로 바꾸지 않고 주 checkout 원본을 가리킨다", () => {
  // 사본으로 바뀌면 worker 가 verify 결과를 고쳐도 코디네이터가 읽는 원본에는 반영되지 않는다
  const root = realpathSync(mkdtempSync(join(tmpdir(), "worker-spec-orch-dir-")))
  const before = process.env.ORCH_DIR
  try {
    process.env.ORCH_DIR = "control"
    const specs = join(root, "control", "specs")
    const worktree = join(root, "worktrees", "task")
    const handoff = join(root, "control", "from-workers", "pending", "task", "verify-result.md")
    mkdirSync(specs, { recursive: true })
    mkdirSync(worktree, { recursive: true })
    mkdirSync(dirname(handoff), { recursive: true })
    writeFileSync(handoff, "검증 결과")
    const spec = join(specs, "spec-task.md")
    writeFileSync(spec, `상대: .orch/from-workers/pending/task/verify-result.md 를 고친다.\n절대: ${handoff} 를 고친다.\n`)
    const body = readFileSync(copyWorkerSpec(spec, root, worktree, commonAt(worktree)), "utf8")
    assert.ok(body.includes(`상대: ${handoff} 를 고친다.`), body)
    assert.ok(body.includes(`절대: ${handoff} 를 고친다.`), body)
  } finally {
    if (before === undefined) delete process.env.ORCH_DIR
    else process.env.ORCH_DIR = before
    rmSync(root, { recursive: true, force: true })
  }
})

function place() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "worker-spec-common-")))
  const specs = join(root, ".orch", "specs")
  const worktree = join(root, "worktrees", "task")
  mkdirSync(specs, { recursive: true })
  mkdirSync(worktree, { recursive: true })
  return { root, specs, worktree, own: join(specs, "spec-common.md"), spec: join(specs, "spec-task.md"), done: () => rmSync(root, { recursive: true, force: true }) }
}

test("지시서 본문과 프론트매터의 공통 지시서는 합친 문서를 가리키고 다른 입력은 복사한다", () => {
  const w = place()
  try {
    writeFileSync(w.own, `${ownMark()}\n- 저장소 규칙\n`)
    mkdirSync(join(w.specs, "audit"))
    writeFileSync(join(w.specs, "audit", "table.md"), "감사 표")
    const common = writeWorkerCommon(w.worktree, "합친 문서\n")
    assert.equal(common, join(w.worktree, ".orch", "worker-specs", "spec-common.md"))
    writeFileSync(w.spec, `절대: ${w.own}\n상대: \`.orch/specs/spec-common.md\` 를 따른다.\n옆: ./spec-common.md 다.\n입력: \`.orch/specs/audit/table.md\`\n`)
    const body = readFileSync(copyWorkerSpec(w.spec, w.root, w.worktree, common), "utf8")
    assert.ok(body.startsWith(`절대: ${common}\n상대: \`${common}\` 를 따른다.\n옆: ${common} 다.\n`), body)
    const input = /입력: `(\S+)`/.exec(body)?.[1]
    assert.ok(input?.startsWith(dirname(common)), body)
    assert.equal(readFileSync(input!, "utf8"), "감사 표")

    writeFileSync(
      w.spec,
      `---\nversion: 1\nkind: work\nbranch: feat/x\ncommon: "${w.own}"\npaths: [src/a.ts]\nworker:\n  agent: codex\n  model: gpt-6.2-sol\n  effort: medium\n  row: impl-explore\n  reason: 테스트\nboard: {none: 테스트}\nloop: {none: 테스트}\npermissions: []\n---\n# 일\n`,
    )
    const copied = readFileSync(copyWorkerSpec(w.spec, w.root, w.worktree, common), "utf8")
    assert.ok(copied.includes(common) && !copied.includes(w.own), copied)
  } finally {
    w.done()
  }
})

test("저장소 파일이 아직 없어도 지시서는 합친 문서를 가리키고, 첫 지시 줄에도 그 경로와 원본이 있다", () => {
  const w = place()
  try {
    writeFileSync(w.spec, `공통 지시서: ${w.own}\n`)
    const common = writeWorkerCommon(w.worktree, "합친 문서\n")
    const { line, spec } = workerSpecLine(`지시서 ${w.spec} 를 끝까지 읽는다.`, w.spec, w.root, w.worktree, common)
    assert.equal(readFileSync(spec, "utf8"), `공통 지시서: ${common}\n`)
    assert.equal(line, `지시서 ${spec} 를 끝까지 읽는다. 공통 지시서는 ${common} 이다. 먼저 읽는다. 원본 지시서 경로(정리용): ${JSON.stringify(w.spec)}`)
  } finally {
    w.done()
  }
})

test("정리 표시만 든 파일은 없을 때만 만들고 이미 있는 파일은 덮지 않는다", () => {
  const w = place()
  try {
    assert.equal(writeOwnFile(w.root, w.own), true)
    assert.equal(readFileSync(w.own, "utf8"), `${ownMark()}\n`)
    writeFileSync(w.own, "저장소 글")
    assert.equal(writeOwnFile(w.root, w.own), false)
    assert.equal(readFileSync(w.own, "utf8"), "저장소 글")
  } finally {
    w.done()
  }
})

test("이어 쓰는 worker 의 공통 지시서는 합친 문서, 최근 복사본, 정리하지 않은 파일, 보관한 원본 순서로 찾는다", () => {
  const w = place()
  try {
    writeFileSync(w.spec, "# 일\n")
    const find = () => {
      const file = receivedCommon(w.worktree, w.root, w.spec)
      return file === null ? null : readFileSync(file, "utf8")
    }
    assert.equal(find(), null, "아무것도 없으면 새 worker 처럼 합친다")
    writeFileSync(w.own, `${ownMark()}\n`)
    assert.equal(find(), null, "보관한 원본이 없는 정리한 저장소도 같다")
    const original = join(w.root, "kept-spec-common.md")
    writeFileSync(original, "보관한 원본")
    writeFileSync(w.own, `${ownMark(original)}\n`)
    assert.equal(find(), "보관한 원본")
    assert.equal(readFileSync(commonAt(w.worktree), "utf8"), "보관한 원본", "워크트리 안에서 읽게 옮긴다")
    rmSync(commonAt(w.worktree))
    writeFileSync(w.own, "정리하지 않은 사본")
    assert.equal(find(), "정리하지 않은 사본")
    rmSync(commonAt(w.worktree))
    for (const [name, at] of [
      ["aaa", 2000],
      ["bbb", 3000],
      ["ccc", 1000],
    ] as const) {
      const file = join(w.worktree, ".orch", "worker-specs", name, "spec-common.md")
      mkdirSync(dirname(file), { recursive: true })
      writeFileSync(file, `복사본 ${name}`)
      utimesSync(file, at, at)
    }
    assert.equal(find(), "복사본 bbb")
    writeWorkerCommon(w.worktree, "합친 문서")
    assert.equal(find(), "합친 문서")
  } finally {
    w.done()
  }
})

test("지시서에 적은 저장소 추적 파일 templates/spec-common.md 는 사본 경로로 바뀌지 않고, 공통 지시서 참조만 합친 문서를 가리킨다", () => {
  // 바뀌면 worker 가 추적하지 않는 사본을 고쳐 PR 에서 요청한 변경이 빠진다. 옛 줄 형식, 새 형식, 후속 지시의 첫 줄이 같은 복사를 쓴다
  const w = place()
  try {
    const tracked = "skills/orch/templates/spec-common.md"
    const added = "docs/templates/spec-common.md"
    for (const top of [w.root, w.worktree]) {
      mkdirSync(dirname(join(top, tracked)), { recursive: true })
      writeFileSync(join(top, tracked), "틀\n")
    }
    writeFileSync(w.own, `${ownMark()}\n`)
    const common = writeWorkerCommon(w.worktree, "합친 문서\n")
    const body = [`고칠 파일: \`${tracked}\``, `목록: ["${tracked}"]`, `상대: ./${tracked} 를 고친다.`, `새로 만든다: ${added}`, "공통: `.orch/specs/spec-common.md`", ""].join("\n")
    const expected = body.replace("`.orch/specs/spec-common.md`", `\`${common}\``)
    writeFileSync(w.spec, body)
    assert.equal(readFileSync(copyWorkerSpec(w.spec, w.root, w.worktree, common), "utf8"), expected, "옛 줄 형식")
    assert.equal(readFileSync(workerSpecLine(`지시서 ${w.spec} 를 읽는다.`, w.spec, w.root, w.worktree, common).spec, "utf8"), expected, "후속 지시")

    const head = `---\nversion: 1\nkind: work\nbranch: feat/x\ncommon: "${w.own}"\npaths: ["${tracked}"]\nworker: {agent: codex, model: gpt-6.2-sol, effort: medium, row: impl-explore, reason: 테스트}\nboard: {none: 테스트}\nloop: {none: 테스트}\npermissions: []\n---\n# 일\n\n`
    writeFileSync(w.spec, head + body)
    const copied = readFileSync(copyWorkerSpec(w.spec, w.root, w.worktree, common), "utf8")
    assert.ok(copied.includes(`paths: [ "${tracked}" ]`), copied)
    assert.ok(copied.endsWith(expected), copied)
  } finally {
    w.done()
  }
})

test("주 checkout 에만 있는 상대 경로의 spec-common.md 는 복사본을 가리켜 worker 가 연다", () => {
  const w = place()
  try {
    mkdirSync(join(w.root, "docs", "templates"), { recursive: true })
    writeFileSync(join(w.root, "docs", "templates", "spec-common.md"), "주 checkout 의 틀\n")
    writeFileSync(w.spec, "틀: `docs/templates/spec-common.md`\n")
    const body = readFileSync(copyWorkerSpec(w.spec, w.root, w.worktree, commonAt(w.worktree)), "utf8")
    const copied = /틀: `(\S+)`/.exec(body)?.[1]
    assert.ok(copied?.startsWith(join(w.worktree, ".orch", "worker-specs")), body)
    assert.equal(readFileSync(copied!, "utf8"), "주 checkout 의 틀\n")
  } finally {
    w.done()
  }
})

test("지시서 폴더 기준으로 적은 추적 파일은 워크트리의 절대 경로로 바꾸고, 워크트리 루트에서 열리는 경로는 그대로 둔다", () => {
  // `../templates/...` 를 그대로 두면 워크트리 루트에서 일하는 worker 가 열지 못한다
  const w = place()
  try {
    for (const top of [w.root, w.worktree]) {
      mkdirSync(join(top, "docs", "templates"), { recursive: true })
      writeFileSync(join(top, "docs", "templates", "spec-common.md"), "틀\n")
    }
    const spec = join(w.root, "docs", "specs", "s.md")
    mkdirSync(dirname(spec), { recursive: true })
    writeFileSync(spec, "상대: `../templates/spec-common.md`\n루트: `docs/templates/spec-common.md`\n")
    const body = readFileSync(copyWorkerSpec(spec, w.root, w.worktree, commonAt(w.worktree)), "utf8")
    assert.equal(body, `상대: \`${join(w.worktree, "docs", "templates", "spec-common.md")}\`\n루트: \`docs/templates/spec-common.md\`\n`)
  } finally {
    w.done()
  }
})

// 저장소의 docs/specs 에 지시서를 두고 `../templates/spec-common.md` 를 적는다. inside 가 참이면 지시서가 워크트리 안에 있다
function relativeTemplate(files: ("root" | "worktree" | "outside")[], inside = false) {
  const w = place()
  const tops = { root: w.root, worktree: w.worktree, outside: dirname(w.worktree) }
  for (const top of files) {
    const dir = top === "outside" ? join(tops[top], "templates") : join(tops[top], "docs", "templates")
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, "spec-common.md"), `${top}\n`)
  }
  const spec = join(inside ? w.worktree : w.root, "docs", "specs", "s.md")
  mkdirSync(dirname(spec), { recursive: true })
  writeFileSync(spec, "틀: `../templates/spec-common.md`\n")
  try {
    return { body: readFileSync(copyWorkerSpec(spec, w.root, w.worktree, commonAt(w.worktree)), "utf8"), expected: `틀: \`${join(w.worktree, "docs", "templates", "spec-common.md")}\`\n` }
  } finally {
    w.done()
  }
}

test("`../` 경로가 워크트리 밖의 파일로 열리면 그대로 두지 않고 워크트리의 파일을 가리킨다", () => {
  const got = relativeTemplate(["root", "worktree", "outside"])
  assert.equal(got.body, got.expected)
})

test("주 checkout 에 원본이 없어도 워크트리에 있는 파일은 절대 경로로 가리킨다", () => {
  const got = relativeTemplate(["worktree"])
  assert.equal(got.body, got.expected)
})

test("지시서가 워크트리 안에 있어도 지시서 폴더 기준 경로는 워크트리의 절대 경로가 된다", () => {
  const got = relativeTemplate(["worktree"], true)
  assert.equal(got.body, got.expected)
})

test("저장소 경로에 공백과 한글이 있거나 경로 뒤에 조사와 굵은 글씨 표시가 붙어도 첨부와 공통 지시서를 worker 쪽으로 바꾼다", () => {
  for (const name of ["repo", "my repo", "한글 저장소"]) {
    const top = realpathSync(mkdtempSync(join(tmpdir(), "worker-spec-space-")))
    try {
      const root = join(top, name)
      const worktree = join(top, "worktree")
      const plan = join(root, ".orch/data/plan.md")
      const own = join(root, ".orch/specs/spec-common.md")
      const spec = join(root, ".orch/specs/spec-task.md")
      for (const dir of [dirname(plan), dirname(spec), worktree]) mkdirSync(dir, { recursive: true })
      writeFileSync(plan, "계획")
      writeFileSync(own, "공통")
      const lines = [`\`${plan}\``, `${plan}를 읽는다`, `**${plan}**`, "`.orch/data/plan.md`", ".orch/data/plan.md를", `${plan}:3을`]
      writeFileSync(spec, [...lines, `${own}를 읽는다`, `없는 파일 ${join(root, "none.md")}를 만든다`].join("\n") + "\n")
      const body = readFileSync(copyWorkerSpec(spec, root, worktree, commonAt(worktree)), "utf8").split("\n")
      const copy = /^`(.+)`$/.exec(body[0])?.[1] ?? ""
      assert.ok(copy.startsWith(join(worktree, ".orch", "worker-specs")), body.join("\n"))
      assert.equal(readFileSync(copy, "utf8"), "계획")
      assert.deepEqual(body, [
        `\`${copy}\``,
        `${copy}를 읽는다`,
        `**${copy}**`,
        `\`${copy}\``,
        `${copy}를`,
        `${copy}:3을`,
        `${commonAt(worktree)}를 읽는다`,
        `없는 파일 ${join(root, "none.md")}를 만든다`,
        "",
      ])
      // 절대 경로를 이미 적은 자료를 옆 파일로 다시 알리지 않는다
      writeFileSync(join(root, ".orch/data/side.md"), "옆")
      writeFileSync(plan, "`./side.md` 를 본다")
      writeFileSync(spec, `${plan}를 읽는다\n${join(root, ".orch/data/side.md")}를 읽는다\n`)
      assert.deepEqual(
        besideWarnings(spec, root, () => false),
        [],
      )
      writeFileSync(spec, `${plan}를 읽는다\n`)
      assert.equal(besideWarnings(spec, root, () => false).length, 1)
      // 상대 경로로 부른 지시서도 `./` 로 적은 자료를 절대 경로로 읽지 않는다
      writeFileSync(join(root, ".orch/specs/notes.md"), "`eval/` 을 본다")
      mkdirSync(join(root, ".orch/specs/eval"))
      writeFileSync(spec, "`./notes.md` 를 본다\n")
      const cwd = process.cwd()
      process.chdir(dirname(spec))
      try {
        assert.deepEqual(
          besideWarnings(basename(spec), root, () => false),
          besideWarnings(spec, root, () => false),
        )
      } finally {
        process.chdir(cwd)
      }
    } finally {
      rmSync(top, { recursive: true, force: true })
    }
  }
})

test("폴더를 옮기기 전에 쓴 지시서도 사본에서는 지금 경로를 가리키고, 같은 지시서를 다시 보내면 같은 사본에 쓴다", () => {
  const { root, spec, done } = attachmentRepo({
    ".orch/specs/spec-task.md": "# 일\n\n조사: `<root>/.orch/data/item/report.md`\n폴더: <root>/.orch/data/item/\n상대: .orch/data/item/report.md\n",
    ".orch/data/item/report.md": "자료는 <root>/.orch/data/item/a.json 이다\n",
    ".orch/data/item/a.json": "{}",
  })
  const tree = join(dirname(root), `${basename(root)}-tree`)
  try {
    mkdirSync(join(root, ".git"))
    linkedWorktree(root, tree)
    const before = copyWorkerSpec(spec, root, tree, commonAt(tree))
    moveFolder(root)
    const after = copyWorkerSpec(join(root, ".foreman/specs/spec-task.md"), root, tree, commonAt(tree))
    // 앞서 띄운 워크트리에는 옛 이름의 worker-specs 만 있어 거기서 이어 쓴다
    assert.equal(after, before)
    const text = readFileSync(after, "utf8")
    assert.ok(text.includes(`폴더: ${root}/.foreman/data/item/`), text)
    assert.ok(!text.includes(`${root}/.orch/`), text)
    // 첨부와 첨부가 가리키는 파일도 옛 경로에서 찾아 사본을 만든다
    const report = readFileSync(/조사: `(\S+)`/.exec(text)![1], "utf8")
    assert.equal(readFileSync(/자료는 (\S+)/.exec(report)![1], "utf8"), "{}")
    // 새 워크트리는 주 checkout 의 이름을 따른다
    const next = `${tree}-next`
    linkedWorktree(root, next)
    assert.ok(copyWorkerSpec(join(root, ".foreman/specs/spec-task.md"), root, next, commonAt(next)).startsWith(join(next, ".foreman/worker-specs/")))
    rmSync(next, { recursive: true })
  } finally {
    rmSync(tree, { recursive: true, force: true })
    done()
  }
})
