// 진입 스크립트가 명령 묶음과 같은 폴더(scripts/<묶음>/)에 있고, 저장소 안에 옛 배치(scripts/<파일>.ts)를 가리키는 경로가 남지 않는지 본다.
// 스펙: docs/features/orch/orch-cli/spec.md 의 REQ9, DECISION6. 다른 저장소의 직접 경로 호출은 doctor 의 DIRECT-PATH 가 본다.
//
// 기록 문서(ADR, 기능 문서, 변경 이력과 조각)는 그때의 배치를 적은 것이라 보지 않는다. tests/ 아래 파일과 스크립트 옆 *.spec.ts 는 옛 경로를 판정하는 입력을 갖고 있어 보지 않는다.
// 절 참조 검사는 ADR 의 「적용 범위」 줄도 본다. 이 줄은 현재 규칙의 원본을 가리킨다.
// 호환을 설명하는 줄은 그 줄이나 바로 윗줄의 orch-compat 표지로 뺀다(doctor 와 같은 표지).
// 저장소 파일 목록은 git 을 띄우지 않고 폴더를 훑어 만든다. .gitignore 가 빼는 로컬 흔적 폴더(.git, .omc, .orch, node_modules, __pycache__)는 들어가지 않는다.

import assert from "node:assert/strict"
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs"
import { basename, dirname, join, relative, resolve } from "node:path"
import { describe, test } from "node:test"
import { fileURLToPath } from "node:url"
import { COMMANDS, GROUPS } from "../../scripts/lib/commands.ts"

const SCRIPTS = fileURLToPath(new URL("../../scripts", import.meta.url)).replace(/\/$/, "")
const ROOT = resolve(SCRIPTS, "..", "..", "..")
// 폐기된 명령은 명령 표에 안내만 남기고 스크립트를 지울 수 있다.
const SCRIPT_ROWS = COMMANDS.filter((c) => !c.retired || existsSync(join(SCRIPTS, c.script)))
const FILES = [...new Set(SCRIPT_ROWS.map((c) => c.script))].sort()
const SKIP = [
  // 지난 공통 지시서 틀의 문장을 글자 그대로 담는다. 옛 경로를 고치면 옛 사본과 비교하지 못한다
  /^skills\/orch\/scripts\/spec\/common-history\.json$/,
  /^docs\/adr\//,
  /^docs\/features\//,
  /(^|\/)CHANGELOG\.md$/,
  /(^|\/)changes\//,
  /(^|\/)tests\//,
  /\.spec\.ts$/,
]

// 점으로 시작하는 폴더(에이전트 세션이 남기는 .omc 등)와 python 캐시는 git 이 무시하는 로컬 흔적이라 묶음 검사에서 뺀다.
function isLocalLeftover(name: string): boolean {
  return name.startsWith(".") || name === "__pycache__"
}

// git ls-files 대신 저장소를 훑는다. 커밋하지 않는 로컬 폴더만 빼므로 CI 의 체크아웃에서는 추적 파일 목록과 같다
const IGNORED = new Set([".git", ".omc", ".orch", "node_modules", "__pycache__"])

function repoFiles(dir = ROOT): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    if (IGNORED.has(entry.name)) return []
    const full = join(dir, entry.name)
    if (entry.isDirectory()) return repoFiles(full)
    return entry.isFile() ? [relative(ROOT, full)] : []
  })
}

function marked(rows: string[], i: number): boolean {
  return rows[i].includes("orch-compat") || (i > 0 && rows[i - 1].includes("orch-compat"))
}

function missingScriptPaths(file: string, text: string): string[] {
  const paths = [...text.matchAll(/\$\{HERE\}\/([^`'"\s]+)/g)].map((m) => m[1])
  for (const form of [/resolve\(HERE,\s*(["'])([^'"]+)\1\)/g, /new URL\((["'])(\.[^'"]+)\1,\s*import\.meta\.url\)/g, /^import [^'"\n]*(["'])(\.\.?\/[^'"\n]+)\1/gm]) {
    for (const match of text.matchAll(form)) paths.push(match[2])
  }
  // join(dirname(fileURLToPath(import.meta.url)), "..", "templates", ...)처럼 조각으로 적은 경로
  for (const match of text.matchAll(/(?:join|resolve)\(dirname\(fileURLToPath\(import\.meta\.url\)\),\s*((?:(["'])[^'"]+\2\s*,?\s*)+)\)/g)) {
    paths.push(join(...[...match[1].matchAll(/(["'])([^'"]+)\1/g)].map((part) => part[2])))
  }
  return paths.filter((path) => !existsSync(resolve(SCRIPTS, dirname(file), path))).map((path) => `${file}: ${path}`)
}

// 절은 맨 위의 연속된 // 주석에서만 찾는다. 본문이나 옮긴 곳을 안내하는 문장으로 통과시키지 않는다.
function headerSections(text: string): string[] {
  const rows = text.replace(/^#![^\n]*\n/, "").split("\n")
  const header: string[] = []
  for (const row of rows) {
    if (!row.startsWith("//")) break
    header.push(row.replace(/^\/\/\s*(?:-\s+)?/, ""))
  }
  return header
}

function hasSection(text: string, section: string): boolean {
  return headerSections(text).some((row) => row.startsWith(section) && /^(?:[:：(]|\s{2,}|$)/.test(row.slice(section.length)))
}

function headerPointerErrors(source: string, text: string, scripts: Map<string, string>): string[] {
  const errors: string[] = []
  const pointer = /(?:`([^`\s]+\.ts)`|([\w./-]+\.ts))\s+머리 주석의\s+((?:「[^」]+」)(?:\s*(?:와|과|,)\s*「[^」]+」)*)/g
  // 줄바꿈은 남겨 매치가 시작한 원래 줄을 알린다. 주석 기호만 빼야 다음 줄의 절도 읽힌다.
  const content = text
    .split("\n")
    .map((row) => row.replace(/^\s*\/\/[^\S\n]*/, ""))
    .join("\n")
  for (const match of content.matchAll(pointer)) {
    const line = content.slice(0, match.index).split("\n").length
    const target = match[1] ?? match[2]
    const local = relative(ROOT, resolve(dirname(join(ROOT, source)), target))
    const candidates = [...scripts.keys()].filter((file) => file === target || file.endsWith(`/${target}`))
    // 파일명만 썼으면 같은 폴더를 먼저 본다. 다른 폴더를 뜻하면 폴더 경로를 붙여 쓴다.
    const file = scripts.has(local) ? local : candidates.length === 1 ? candidates[0] : undefined
    if (!file && candidates.length > 1) {
      errors.push(`${source}:${line}: ${target} 이 여러 파일과 맞는다: ${candidates.join(", ")}. 폴더를 붙여 쓴다`)
      continue
    }
    for (const section of match[3].matchAll(/「([^」]+)」/g)) {
      if (!file || !hasSection(scripts.get(file)!, section[1])) {
        errors.push(`${source}:${line}: ${target} 의 「${section[1]}」 절을 파일 맨 위 설명에서 찾을 수 없다`)
      }
    }
  }
  return errors
}

describe("스크립트 폴더", () => {
  test("명령 표의 모든 스크립트가 그 행의 묶음 폴더에 있다", () => {
    for (const c of SCRIPT_ROWS) {
      assert.equal(dirname(c.script), c.group, c.script)
      assert.ok(existsSync(join(SCRIPTS, c.script)), c.script)
    }
  })

  test("scripts 바로 아래에는 .ts 가 없고 폴더는 묶음, core, lib, handlers 뿐이다", () => {
    const entries = readdirSync(SCRIPTS)
    assert.deepEqual(
      entries.filter((n) => n.endsWith(".ts")),
      [],
    )
    // 로컬 흔적(.omc, __pycache__ 등)은 빼고 본다. 에이전트 세션이 남긴 폴더가 있어도 이 규칙은 깨지지 않아야 한다.
    const dirs = entries.filter((n) => !isLocalLeftover(n) && statSync(join(SCRIPTS, n)).isDirectory()).sort()
    assert.deepEqual(dirs, [...GROUPS, "core", "handlers", "lib"].sort())
  })

  test("점으로 시작하는 폴더와 __pycache__ 는 로컬 흔적으로 빼고, 다른 이름의 폴더는 그대로 센다", () => {
    assert.equal(isLocalLeftover(".omc"), true)
    assert.equal(isLocalLeftover("__pycache__"), true)
    assert.equal(isLocalLeftover("lib"), false)
    assert.equal(isLocalLeftover("pycache"), false)
  })

  test("묶음 폴더의 .ts 는 명령 표의 스크립트이거나 그 스크립트가 부르는 보조 스크립트다", () => {
    // 명령 표에 넣지 않는 보조 스크립트와 그 이유
    const helpers: Record<string, string> = {
      "board/board-activity.ts": "board-sync 와 board-tidy 가 항목의 worker, 열린 PR, 바꿀 상태를 함께 정하는 모듈이다. 직접 실행하지 않는다",
      "board/board-links.ts": "board-sync 와 board-audit 이 이을 PR 과 반영할 PR 을 같은 규칙으로 고르는 모듈이다. 직접 실행하지 않는다",
      "cleanup/discard-ended.ts": "discard 가 --ended 를 받으면 부르는 모듈이다. 직접 실행하지 않는다",
      "cleanup/legacy-notices.ts": "cleanup-sweep 가 옛 알림을 이전할 때 부르는 단계다. 직접 실행하지 않는다",
      "dashboard/task-tokens.ts": "orch-dashboard 가 작업과 코디네이터 토큰을 별도 스레드에서 읽을 때 부른다. 직접 실행하지 않는다",
      "loop/inspection.ts": "orch-loop 가 격리 실행기의 점검 요청을 처리한다. 직접 실행하지 않는다",
      "loop/launch-overlap.ts": "루프 부모가 이번 틱의 조회를 받고 대기 확인 자식을 띄우는 공통 모듈이다",
      "loop/launch-owner.ts": "루프 부모가 앞 담당과 자식의 종료를 확인하고 보류를 알릴 때 띄우는 자식이다",
      "loop/completion-watch.ts": "orch-loop 가 완료 보고를 확인할 때 부르는 단계다. 직접 실행하지 않는다",
      "loop/disk-reclaim.ts": "디스크 알림 단계가 배경에서 런타임 회수를 실행할 때 부르는 스크립트다",
      "loop/plugin-auto-update.ts": "orch-loop 부모가 설치본을 확인하고 갱신할 때 쓰는 모듈이다. 직접 실행하지 않는다",
      "loop/plugin-hook-trust.ts": "orch-loop 부모가 Codex 설치본의 변경을 감지하고 훅 신뢰를 갱신할 때 쓴다",
      "loop/self-update.ts": "orch-loop 의 부모가 옛 번들 판정과 다시 뜨기에 쓰는 모듈이다. 직접 실행하지 않는다",
      "loop/folder-move-tick.ts": "orch-loop 의 부모가 틱 사이에 작업 폴더의 이동을 알리고 맡은 일을 하는 모듈이다. 직접 실행하지 않는다",
      "paths/folder-command.ts": "orch paths folder 가 부르는 모듈이다. 직접 실행하지 않는다",
      "loop/state-move-tick.ts": "orch-loop 의 부모가 틱 사이에 상태를 새 배치로 옮기는 모듈이다. 직접 실행하지 않는다",
      "night/night-report.ts": "night-log 가 밤사이 보고서를 만들고 핵심을 넣어 다시 그릴 때 부르는 모듈이다. 직접 실행하지 않는다",
      "paths/state-layout-command.ts": "orch paths layout 이 부르는 모듈이다. 직접 실행하지 않는다",
      "loop/takeover.ts": "orch-loop --start 의 메인 넘겨받기가 쓰는 worker 옮기기 모듈이다. 직접 실행하지 않는다",
      "loop/refresh.ts": "상주 루프가 한 시간마다 별도 자식으로 보드를 조사한다",
      "loop/model-watch.ts": "orch-loop 부모가 하루 한 번 새 모델과 새 세대를 보는 모듈이다. 직접 실행하지 않는다",
      "loop/pr-ownership.ts": "충돌 알림과 자동 머지 단계가 같은 PR 담당 판정을 쓰도록 한다. 직접 실행하지 않는다",
      "doctor/codex-version.ts": "orch-doctor 가 낡은 Codex CLI 를 판정할 때 부르는 모듈이다. 직접 실행하지 않는다",
      "doctor/codex-orca-args.ts": "orch-doctor 가 Orca 의 Codex 기본 인자를 판정할 때 부르는 모듈이다. 직접 실행하지 않는다",
      "doctor/gh-usage-report.ts": "gh-usage 가 한도 카운터 줄과 최근 한 시간의 표를 만들 때 부르는 모듈이다. 직접 실행하지 않는다",
      "doctor/orca-flags.ts": "orch-doctor 가 Orca 가 거절한 옵션을 판정할 때 부르는 모듈이다. 직접 실행하지 않는다",
      "session/remaining.ts": "session-wrapup 이 루프를 끌지 정하는 남은 일 판정 모듈이다. 직접 실행하지 않는다",
      "session/report.ts": "session-wrapup 이 정리 뒤에 읽는 보고 묶음 모듈이다. 직접 실행하지 않는다",
      "loop/lifecycle.ts": "orch-loop 가 부르는 루프의 시작·멈춤·잠금과 틱 자식을 띄우는 부모다. 직접 실행하지 않는다",
      "config/config-reference.ts": "진입점과 루프가 참고 파일이 낡았을 때 띄우는 생성기다. 직접 실행하지 않는다",
      "slot/docker-gate.ts": "docker-slot 이 빌드 자리를 잡은 뒤 heavy-slot 을 거쳐 부르는 여유 확인이다. 코디네이터가 직접 부르지 않는다",
      "slot/remote-run.ts": "heavy-slot 이 원격 대상 검사를 원격 호스트로 보낼 때 쓰는 모듈이다. 직접 실행하지 않는다",
      "worker/cloud-run.ts": "상주 루프(lib/cloud/start.ts)가 연 터미널에서 `claude --cloud` 를 부르는 실행기다. 코디네이터가 직접 부르지 않는다",
      "worker/resume-exec.ts": "worker/resume-worker.ts 가 연 새 터미널의 셸이 부르는 실행기다. 코디네이터가 직접 부르지 않는다",
      "knowledge/verify-public-merge.ts": "보호된 공개 지식 검사기가 신뢰한 checkout 에서 부르는 머지 검사 진입점이다. 코디네이터가 직접 부르지 않는다",
    }
    // 스크립트 옆에 둔 테스트(*.spec.ts)와 저장 파일의 형식 정의(*.schema.ts)는 진입 스크립트가 아니다
    const found = GROUPS.flatMap((g) =>
      readdirSync(join(SCRIPTS, g))
        .filter((n) => n.endsWith(".ts") && !n.endsWith(".spec.ts") && !n.endsWith(".schema.ts"))
        .map((n) => `${g}/${n}`),
    ).sort()
    assert.deepEqual(found, [...FILES, ...Object.keys(helpers)].sort())
  })

  test("옮긴 스크립트가 자기 위치 기준으로 적은 파일 경로가 모두 있다", () => {
    // 테스트는 다른 스크립트 경로를 환경 변수로 덮어 이 경로를 실행하지 않는다. 묶음이 다른 스크립트와 다른 스킬 파일을 여기서 본다
    const files = [...FILES, ...readdirSync(join(SCRIPTS, "handlers")).map((n) => `handlers/${n}`)]
    assert.deepEqual(
      files.flatMap((file) => missingScriptPaths(file, readFileSync(join(SCRIPTS, file), "utf8"))),
      [],
    )
  })

  test("따옴표 종류에 관계없이 실제 파일은 허용하고 없는 경로를 알린다", () => {
    const file = "dashboard/orch-dashboard.ts"
    const source = [
      "import './task-tokens.ts'",
      'import "./missing-import.ts"',
      'new URL("./page.html", import.meta.url)',
      'new URL("./missing-page.html", import.meta.url)',
      'resolve(HERE, "missing-resolve.ts")',
      'join(dirname(fileURLToPath(import.meta.url)), \'..\', "dashboard", "missing-join.ts")',
    ].join("\n")
    assert.deepEqual(missingScriptPaths(file, source).sort(), [`${file}: ../dashboard/missing-join.ts`, `${file}: ./missing-import.ts`, `${file}: ./missing-page.html`, `${file}: missing-resolve.ts`])
  })

  test("저장소의 코드와 문서가 옛 배치 경로(scripts/<파일>.ts)를 가리키지 않는다", () => {
    const names = [...new Set(COMMANDS.map((c) => basename(c.script, ".ts")))].sort((a, b) => b.length - a.length)
    // scripts/<이름>.ts 와 $ORCH_SCRIPTS/<이름>.ts, join(ORCH_SCRIPTS, '<이름>.ts') 꼴
    const old = new RegExp(`(?:(?<![\\w-])scripts/|ORCH_SCRIPTS\\}?/|ORCH_SCRIPTS\\s*,\\s*['"])(?:${names.map((n) => n.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|")})\\.ts\\b`)
    const tracked = repoFiles()
    const found: string[] = []
    for (const rel of tracked) {
      if (SKIP.some((re) => re.test(rel)) || !/\.(?:md|ts|js|json|py|sh|ya?ml)$/.test(rel)) continue
      let text: string
      try {
        text = readFileSync(join(ROOT, rel), "utf8")
      } catch {
        continue
      }
      const rows = text.split("\n")
      rows.forEach((row, i) => {
        if (old.test(row) && !marked(rows, i)) found.push(`${rel}:${i + 1}`)
      })
    }
    assert.deepEqual(found, [], "스크립트는 scripts/<묶음>/<파일>.ts 에 있다. 호환 설명이면 그 줄이나 윗줄에 orch-compat 를 둔다")
  })

  test("파일 맨 위 설명의 절을 가리키는 코드와 문서의 참조가 유효하다", () => {
    const tracked = repoFiles()
    const scripts = new Map(tracked.filter((f) => /^skills\/orch\/scripts\/.*\.ts$/.test(f)).map((f) => [f, readFileSync(join(ROOT, f), "utf8")]))
    const sources = tracked.filter(
      (f) => (!SKIP.some((re) => re.test(f)) || f.startsWith("docs/adr/")) && (/^skills\/orch\/(?:scripts|references)\//.test(f) || f.startsWith("docs/")) && /\.(?:md|ts|js|py|sh)$/.test(f),
    )
    const errors = sources.flatMap((f) => {
      const raw = readFileSync(join(ROOT, f), "utf8")
      const text = f.startsWith("docs/adr/")
        ? raw
            .split("\n")
            .map((row) => (row.includes("**적용 범위**") ? row : ""))
            .join("\n")
        : raw
      // 스크립트에서는 주석만 본다. 문자열 입력은 참조가 아니다.
      const comments = f.endsWith(".md")
        ? text
        : text
            .split("\n")
            .map((row) => (/^\s*\/\//.test(row) ? row : ""))
            .join("\n")
      return headerPointerErrors(f, comments, scripts)
    })
    assert.deepEqual(errors, [])
  })

  test("절 검사에서 본문과 참조 문장은 제외하고 파일과 줄을 알린다", () => {
    const scripts = new Map([
      ["skills/orch/scripts/lib/sample.ts", "// 실제 절: 설명\n//   - 세부 함수  설명\n\n// 사라진 절: 본문\n"],
      ["skills/orch/scripts/core/sample.ts", "// 옮긴 곳의 설명이다. 「사라진 절」 을 참조한다\n"],
    ])
    const source = "skills/orch/scripts/lib/caller.ts"
    const text =
      "// sample.ts 머리 주석의 「실제 절」 와 「세부 함수」\n// lib/sample.ts 머리 주석의 「사라진 절」\n// `missing.ts` 머리 주석의 「없는 절」\n// `../lib/sample.ts` 머리 주석의 「실제 절」"
    assert.deepEqual(headerPointerErrors(source, text, scripts), [
      `${source}:2: lib/sample.ts 의 「사라진 절」 절을 파일 맨 위 설명에서 찾을 수 없다`,
      `${source}:3: missing.ts 의 「없는 절」 절을 파일 맨 위 설명에서 찾을 수 없다`,
    ])
    assert.equal(hasSection(scripts.get("skills/orch/scripts/core/sample.ts")!, "사라진 절"), false)
    assert.equal(hasSection("// 기록 형식은 다른 파일을 따른다\n", "기록"), false)
    assert.equal(hasSection("#!/usr/bin/env node\n// 기록: 설명\n", "기록"), true)
  })

  test("줄이 나뉜 코드 주석과 문서 참조도 시작 줄을 알린다", () => {
    const scripts = new Map([["skills/orch/scripts/lib/sample.ts", "// 실제 절: 설명\n"]])
    for (const prefix of ["// ", ""]) {
      const text = `${prefix}설명\n${prefix}lib/sample.ts 머리 주석의\n${prefix}「없는 절」 와\n${prefix}「실제 절」`
      assert.deepEqual(headerPointerErrors("docs/example.md", text, scripts), ["docs/example.md:2: lib/sample.ts 의 「없는 절」 절을 파일 맨 위 설명에서 찾을 수 없다"])
    }
  })

  test("같은 이름의 파일이 겹치면 후보 경로와 고치는 방법을 알린다", () => {
    const scripts = new Map([
      ["skills/orch/scripts/lib/sample.ts", "// lib 절: 설명\n"],
      ["skills/orch/scripts/core/sample.ts", "// core 절: 설명\n"],
    ])
    assert.deepEqual(headerPointerErrors("docs/example.md", "sample.ts 머리 주석의 「lib 절」", scripts), [
      "docs/example.md:1: sample.ts 이 여러 파일과 맞는다: skills/orch/scripts/lib/sample.ts, skills/orch/scripts/core/sample.ts. 폴더를 붙여 쓴다",
    ])
    assert.deepEqual(headerPointerErrors("skills/orch/scripts/lib/caller.ts", "sample.ts 머리 주석의 「lib 절」", scripts), [])
    assert.deepEqual(headerPointerErrors("docs/example.md", "core/sample.ts 머리 주석의 「core 절」", scripts), [])
  })
})
