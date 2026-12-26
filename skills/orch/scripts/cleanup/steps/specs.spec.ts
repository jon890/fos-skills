// 워크트리 없는 지시서의 정리(specs.ts)가 읽지 못한 지시서와 배포 뒤 할 일 기록을 지울 근거로 보지 않는지, 지시서의 브랜치를 한 번에 묶어 묻는지 본다.
// 판정의 나머지는 cleanup-sweep-merge.spec.ts 가 본다. 가짜 실행 파일과 저장소는 fixtures/cleanup-sweep.ts 가 소유한다.

import assert from "node:assert/strict"
import { existsSync, mkdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { describe, test } from "node:test"
import { calls, fx, gone, has, lacks, runSweep, squashMerge, sweepCalls, worktree } from "../../../tests/fixtures/cleanup-sweep.ts"

describe("읽지 못한 지시서", () => {
  const old = new Date(Date.now() - 30 * 86_400_000)
  const put = (name: string, text: string): string => {
    const dir = join(fx.repo, ".orch/specs")
    mkdirSync(dir, { recursive: true })
    const file = join(dir, name)
    writeFileSync(file, text)
    utimesSync(file, old, old)
    return file
  }
  const sweep = (...extra: string[]) => runSweep(["--run", "run_x", "--specs-dir", ".orch/specs", "--trash", join(fx.tmp, "trash"), ...extra])

  test("YAML 이 깨진 지시서를 브랜치 없는 지시서로 판정하지 않고 이유와 함께 남긴다", async () => {
    const file = put("spec-broken.md", "---\nversion: 1\nbranch: feat/x\n")
    for (const extra of [[], ["--apply"]]) {
      const out = await sweep(...extra)
      assert.ok(existsSync(file), out)
      has(out, `워크트리 없는 지시서 남김 ${file}: 지시서의 브랜치를 읽지 못했다`)
      lacks(out, "워크트리 없는 지시서 판정")
    }
  })

  test("브랜치 이름에 백틱이 없는 지시서는 브랜치 줄이 없는 지시서로 보고 옮기지 않는다", async () => {
    const file = put("spec-bare.md", "# 일\n\n브랜치: feat/x\n")
    const out = await sweep("--apply")
    assert.ok(existsSync(file), out)
    has(out, `워크트리 없는 지시서 남김 ${file}: 지시서의 브랜치를 읽지 못했다`)
  })

  test("브랜치 줄이 정말 없는 지시서는 전처럼 기한 뒤에 옮긴다", async () => {
    const file = put("spec-memo.md", "# 메모\n")
    const out = await sweep("--apply")
    assert.ok(!existsSync(file), out)
  })
})

describe("읽지 못한 배포 뒤 할 일 기록", () => {
  const sweep = () => runSweep(["--specs-dir", ".orch/specs", "--trash", join(fx.tmp, "trash"), "--apply"])
  for (const [name, path] of [
    ["기록이 깨졌으면", "followups.json"],
    ["다른 명령이 깨진 기록을 옮겨 두었으면", "followups.json.broken-2026-12-20T00-00-00-000Z"],
  ])
    test(`${name} 머지된 PR 의 지시서를 이유와 함께 남기고, 기록이 없으면 옮긴다`, async () => {
      const wt = worktree("feat-domain")
      squashMerge("feat-domain", wt)
      fx.prs["gone-1"] = ["MERGED", "a".repeat(40)]
      const specs = join(fx.repo, ".orch/specs")
      mkdirSync(specs, { recursive: true })
      const files = ["feat-domain", "gone-1"].map((branch) => {
        const file = join(specs, `spec-${branch}.md`)
        writeFileSync(file, `브랜치: \`${branch}\`\n`)
        return file
      })
      const record = join(fx.repo, ".orch/state", path)
      mkdirSync(join(fx.repo, ".orch/state"), { recursive: true })
      writeFileSync(record, "{")
      const out = await sweep()
      gone(wt, out)
      for (const file of files) assert.ok(existsSync(file), out)
      has(out, "  지시서 남김: PR #1 의 배포 뒤 할 일을 읽지 못했다: ")
      has(out, `워크트리 없는 지시서 남김 ${files[1]}: PR #1 의 배포 뒤 할 일을 읽지 못했다: `)
      has(out, record)
      assert.equal(readFileSync(record, "utf8"), "{", "기록을 옮기거나 고치지 않는다")
      rmSync(record)
      const after = await sweep()
      for (const file of files) assert.ok(!existsSync(file), after)
    })
})

describe("지시서의 브랜치를 묶어 묻기", () => {
  const BATCH = "pulls.byHeads"
  const ONE = 'pulls.list {"state":"all","head":'
  const put = (name: string, text: string): string => {
    const dir = join(fx.repo, ".orch/specs")
    mkdirSync(dir, { recursive: true })
    const file = join(dir, name)
    writeFileSync(file, text)
    return file
  }
  const sweep = () => runSweep(["--run", "run_x", "--specs-dir", ".orch/specs", "--trash", join(fx.tmp, "trash")])
  // 머지된 브랜치 다섯과 열린 브랜치 하나의 지시서
  const six = () => {
    for (const n of [1, 2, 3, 4, 5]) {
      put(`spec-${n}.md`, `브랜치: \`gone-${n}\`\n`)
      fx.prs[`gone-${n}`] = ["MERGED", "a".repeat(40)]
    }
    put("spec-6.md", "브랜치: `open-6`\n")
    fx.prs["open-6"] = ["OPEN", "b".repeat(40)]
  }
  const judged = (out: string) => {
    for (const n of [1, 2, 3, 4, 5]) has(out, `spec-${n}.md: 브랜치 gone-${n} PR #1 MERGED, 그 브랜치의 워크트리 없음`)
    has(out, "spec-6.md: 브랜치 open-6 에 열린 PR 이 있다")
  }

  test("워크트리 없는 지시서가 여럿이어도 PR 은 한 번에 조회한다", async () => {
    six()
    judged(await sweep())
    // 저장소 주소(repos.info)는 묶음 조회에 필요해 실행마다 한 번 읽는다
    assert.deepEqual([sweepCalls(BATCH).length, sweepCalls(ONE).length, sweepCalls("repos.info").length], [1, 0, 1], calls())
  })

  test("묶음 조회가 실패하면 이름마다 읽고 판정은 같다", async () => {
    six()
    fx.ghFailOn = ["graphql"]
    judged(await sweep())
    assert.equal(sweepCalls(ONE).length, 6, calls())
  })

  test("묶음에서 읽지 못한 이름만 하나씩 읽는다", async () => {
    six()
    fx.ghRaw["gone-3"] = JSON.stringify([{ number: 1, state: "MERGED", headRefOid: "a".repeat(40), headRefName: "gone-3", isCrossRepository: false }])
    judged(await sweep())
    assert.equal(sweepCalls(ONE).length, 1, calls())
    has(calls(), `${ONE}"gone-3"`)
  })

  test("워크트리가 남은 브랜치부터는 묻지 않고, 읽지 못한 지시서의 이름도 묻지 않는다", async () => {
    six()
    // 주 checkout 의 브랜치는 prepare 가 미리 읽지 않는다. 지시서 쪽에서 물으면 호출 기록에 보인다
    put("spec-main.md", "브랜치: `main`\n브랜치: `after-main`\n")
    put("spec-front.md", "브랜치: `before-main`\n브랜치: `main`\n")
    put("spec-broken.md", "브랜치: `beside-bare`\n브랜치: bare\n")
    const out = await sweep()
    has(out, "spec-main.md: 브랜치 main 의 워크트리가 남아 있다")
    has(out, "spec-front.md: 브랜치 main 의 워크트리가 남아 있다")
    has(calls(), '"before-main"')
    for (const name of ["main", "after-main", "beside-bare"]) lacks(sweepCalls(BATCH).join("\n") + sweepCalls(ONE).join("\n"), `"${name}"`)
  })

  test("물을 브랜치가 없으면 PR 을 조회하지 않는다", async () => {
    put("spec-main.md", "브랜치: `main`\n")
    put("spec-memo.md", "# 메모\n")
    await sweep()
    assert.deepEqual([...sweepCalls("pulls.byHeads"), ...sweepCalls("pulls.list"), ...sweepCalls("repos.info")], [], calls())
  })

  test("물을 브랜치가 하나면 저장소 주소를 따로 묻지 않고 그 이름만 읽는다", async () => {
    put("spec-1.md", "브랜치: `gone-1`\n")
    fx.prs["gone-1"] = ["MERGED", "a".repeat(40)]
    has(await sweep(), "spec-1.md: 브랜치 gone-1 PR #1 MERGED")
    assert.deepEqual([sweepCalls("repos.info").length, sweepCalls(BATCH).length, sweepCalls(ONE).length], [0, 0, 1], calls())
  })
})
