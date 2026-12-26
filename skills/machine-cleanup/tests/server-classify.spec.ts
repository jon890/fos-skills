// server_classify.ts 가 서버 등급 규칙대로 후보를 나누는지 본다(스펙 REQ6, REQ8, REQ9, REQ10, REQ7 의 sudo 넘기기).

import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { describe, test } from "node:test"
import { Sandbox, write } from "./helpers.ts"
import { DAY, sampleConfig } from "./server-samples.ts"
import {
  backupGrade,
  backupOverRetention,
  blockedOf,
  classify,
  clearanceOf,
  commonImageGrade,
  imageItems,
  hermesBySource,
  hermesCandidates,
  imageGrade,
  imageOverRetention,
  memorySuggestions,
  report,
} from "../scripts/server_classify.ts"
import { digest, type Target } from "../scripts/lib/server_state.ts"

const PRUNE = 1_800_000_000
const before = PRUNE - DAY
const after = PRUNE + 3600

describe("백업 등급(REQ6)", () => {
  test("보관 칸을 등급으로 옮긴다", () => {
    assert.equal(backupGrade("매일 정리가 최신 5개를 남긴다").grade, "유지")
    assert.equal(backupGrade("최신 7개").grade, "유지")
    assert.deepEqual(backupGrade("결과 검토 뒤 명시적 정리로 최신 5개"), { grade: "안전", reason: "최신 5개만 남기고 오래된 것을 지운다(결과 검토 뒤 명시적 정리로 최신 5개)", keep: 5 })
    assert.equal(backupGrade("결과 검토 뒤 명시적 정리").grade, "확인 필요")
    assert.equal(backupGrade("명시적 정리로 서비스별 최신 1개").grade, "확인 필요")
    assert.equal(backupGrade("확인이 끝나면 사람이 지운다").grade, "확인 필요")
    // 자동 정리의 말이 섞여 있어도 사람이 정한다고 적었으면 그 말을 따른다
    assert.equal(backupGrade("매일 정리와 별개로 사람이 지운다").grade, "확인 필요")
    assert.equal(backupGrade("며칠 두었다가 지운다").grade, "확인 필요")
    assert.deepEqual(backupGrade(null), { grade: "확인 필요", reason: "보관 규칙 표에 없다" })
  })

  test("매일 정리, 타이머, 보존 기간이 맡는 백업은 개수가 없어도 후보가 되지 않고, 두 자리 개수도 줄여 읽지 않는다", () => {
    for (const rule of ["매일 정리가 지운다", "systemd timer 가 지운다", "타이머가 지운다", "보존 기간 30일", "최신 14개"]) assert.equal(backupGrade(rule).grade, "유지", rule)
    assert.equal(backupGrade("검토 뒤 명시적 정리로 최신 14개").keep, 14)
  })

  test("유지인데 규칙보다 많으면 매일 정리 시각과 비교해 정상이나 원인 확인 필요를 붙인다", () => {
    const row = (mtimes: (number | null)[]) => ({ label: "db", rule: "최신 2개", rule_key: "db", entries: mtimes.map((m, i) => ({ name: String(i), mtime: m })) })
    assert.equal(backupOverRetention(row([before, before]), PRUNE), null)
    assert.equal(backupOverRetention(row([before, before, after]), PRUNE), "정상(마지막 매일 정리 뒤에 생김)")
    assert.equal(backupOverRetention(row([before, before, before]), PRUNE), "원인 확인 필요: db")
    assert.equal(backupOverRetention(row([before, before, PRUNE]), PRUNE), "원인 확인 필요: db", "정리한 그 시각에 있던 것도 남은 것이다")
    for (const times of [
      [null, null, null],
      [before, after, null],
    ])
      assert.equal(backupOverRetention(row(times), PRUNE), "원인 확인 필요: db", "시각을 모르는 백업이 있으면 정상이라고 하지 않는다")
    assert.equal(backupOverRetention(row([null, null]), PRUNE), null)
    assert.match(backupOverRetention(row([before, before, before]), null)!, /^판정하지 못함/)
    for (const rule of [null, "", "매일 정리가 지운다"]) assert.equal(backupOverRetention({ ...row([before, before, before]), rule }, PRUNE), null)
    assert.equal(backupOverRetention({ label: "db", rule: "최신 2개" }, PRUNE), null)
  })

  test("자리 없는 용도의 「서비스별」 개수 규칙은 판정하지 않는다", () => {
    const row = { label: "deploy-all", rule: "매일 정리가 서비스별 최신 1개를 남긴다", rule_key: "deploy-all", entries: [{ mtime: before }, { mtime: before }] }
    assert.equal(backupOverRetention(row, PRUNE), null)
    assert.equal(backupOverRetention({ ...row, rule_key: undefined }, PRUNE), null)
    assert.equal(backupOverRetention({ ...row, rule_key: "deploy-{서비스}" }, PRUNE), "원인 확인 필요: deploy-all", "서비스마다 폴더가 따로면 판정한다")
  })
})

describe("이미지 등급", () => {
  const owned = [{ pattern: "recovery/app-*", owner: "매일 정리", keep: 1 }]
  test("소유, 설정이 가리킴은 유지이고 그 밖은 확인 필요다", () => {
    assert.equal(imageGrade({ tags: ["recovery/app-1:x"], repos: ["recovery/app-1"] }, owned).grade, "유지")
    assert.equal(imageGrade({ tags: ["browser:v2"], repos: ["browser"], configured: true }, owned).grade, "유지")
    assert.equal(imageGrade({ tags: ["app:0"], repos: ["app"], running_other_version: true }, owned).grade, "확인 필요")
    // 태그가 없거나 저장소 이름이 없어도 남은 이름으로 소유를 안다
    assert.equal(imageGrade({ repos: ["recovery/app-1"] }, owned).grade, "유지")
    assert.equal(imageGrade({ tags: ["recovery/app-1:x"] }, owned).grade, "유지")
  })

  test("받거나 만든 지 24시간이 안 된 이미지는 남기고, 다시 받을 수 있다고 확인하지 못한 이미지는 하나씩 고르게 한다", () => {
    const iso = (sec: number) => new Date(sec * 1000).toISOString()
    const pulled = { tags: ["app:1"], digests: ["ghcr.io/x/app@sha256:1"], created: iso(before - DAY) }
    const grade = (image: object, containerd = false) => {
      const g = commonImageGrade({ ...pulled, ...image }, PRUNE, containerd)
      return [g.grade, Boolean(g.single)]
    }
    assert.deepEqual(grade({}), ["확인 필요", false])
    assert.deepEqual(grade({ created: iso(PRUNE - 60) }), ["유지", false])
    assert.deepEqual(grade({ tagged: PRUNE - 60 }), ["유지", false])
    assert.deepEqual(grade({ created: "모름", tagged: PRUNE - 60 }), ["유지", false])
    assert.deepEqual(grade({ created: "모름" }), ["확인 필요", false])
    assert.deepEqual(grade({ created: iso(before) }), ["확인 필요", false])
    assert.deepEqual(grade({ digests: undefined }), ["확인 필요", true])
    assert.deepEqual(grade({}, true), ["확인 필요", true])
  })

  test("개수 규칙보다 많이 남은 소유 이미지에 판정을 붙인다", () => {
    const imgs = [
      { tags: ["recovery/app-a:1"], repos: ["recovery/app-a"], created: new Date(before * 1000).toISOString() },
      { tags: ["recovery/app-b:1"], repos: ["recovery/app-b"], created: new Date(before * 1000).toISOString() },
    ]
    assert.deepEqual(imageOverRetention(imgs, owned, PRUNE), [{ pattern: "recovery/app-*", count: 2, keep: 1, verdict: "원인 확인 필요: recovery/app-*" }])
    // 개수 규칙이 없거나, 규칙만큼만 있으면 판정하지 않는다. 다른 이미지는 세지 않는다
    assert.deepEqual(imageOverRetention([imgs[0], { tags: ["app:1"] }], [{ pattern: "app*", owner: "x" }, ...owned], PRUNE), [])
    const verdict = (created: string, prune: number | null = PRUNE) => imageOverRetention([imgs[0], { ...imgs[1], created }], owned, prune).map((o) => o.verdict)
    assert.match(verdict(imgs[1].created, null).join(), /^판정하지 못함[^,]*$/)
    assert.deepEqual(verdict(new Date(after * 1000).toISOString()), ["정상(마지막 매일 정리 뒤에 생김)"])
    assert.deepEqual(verdict(new Date(PRUNE * 1000).toISOString()), ["원인 확인 필요: recovery/app-*"])
    assert.deepEqual(verdict("모름"), ["원인 확인 필요: recovery/app-*"])
  })
})

describe("Hermes 후보(REQ10)", () => {
  const now = PRUNE
  const old = now - 40 * DAY
  const hermes = (linked: string[], sessions: any[]) => ({ profiles: [{ profile: "p1", sessions }], linked })

  test("연결된 세션이나 30일 안의 활동이 트리 안에 있으면 트리 전체를 뺀다", () => {
    const sessions = [
      ["a", null, "cron", old],
      ["a1", "a", "cron", old],
      ["b", null, "api", old],
      ["b1", "b", "api", old],
      ["c", null, "discord", old],
      ["c1", "c", "discord", now - DAY],
    ]
    const r = hermesCandidates(hermes(["b1"], sessions), now)
    assert.ok("candidates" in r)
    assert.deepEqual(
      r.candidates.map((x) => [x.profile, x.root, x.sessions]),
      [["p1", "a", 2]],
    )
  })

  test("출처별로 묶고 채팅 출처(discord)는 권장 묶음 뒤에 둔다", () => {
    const sessions = [
      ["d1", null, "discord", old],
      ["d2", null, "discord", old],
      ["d3", null, "discord", old],
      ["c1", null, "cron", old],
      ["t1", null, "tui", old],
      ["t2", null, "tui", old],
    ]
    const r = hermesCandidates(hermes([], sessions), now)
    assert.ok("candidates" in r)
    assert.deepEqual(
      hermesBySource(r.candidates).map(([s, items]) => [s, items.length]),
      [
        ["tui", 2],
        ["cron", 1],
        ["discord", 3],
      ],
    )
  })

  test("연결 조회가 실패했으면 후보를 하나도 내지 않는다", () => {
    const r = hermesCandidates({ profiles: [{ profile: "p1", sessions: [["a", null, "cron", old]] }], linked_error: "db down" }, now)
    assert.deepEqual(r, { error: "db down" })
    // 목록이 함께 있어도 조회가 실패했으면 믿지 않는다
    const sessions = [["a", null, "cron", old]]
    assert.deepEqual(hermesCandidates({ ...hermes([], sessions), linked_error: "db down" }, now), { error: "db down" })
    assert.deepEqual(hermesCandidates({ ...hermes([], sessions), error: "컨테이너가 없다" }, now), { error: "컨테이너가 없다" })
    assert.deepEqual(hermesCandidates(undefined as any, now), { error: "Hermes 조사 결과가 없다" })
    for (const linked of [undefined, "a"]) assert.deepEqual(hermesCandidates({ ...hermes([], sessions), linked }, now), { error: "assistant 연결 세션 목록이 없다" })
  })

  test("연결 목록이 세션과 하나도 맞지 않으면 후보를 내지 않고, 비교할 세션이 없으면 오류가 아니다", () => {
    const wrong = hermesCandidates(hermes(["ID", "----"], [["a", null, "cron", old]]), now)
    assert.match((wrong as { error: string }).error, /하나도 맞지 않는다/)
    assert.deepEqual(hermesCandidates(hermes(["a"], []), now), { candidates: [] })
    assert.deepEqual(hermesCandidates({ linked: ["a"] }, now), { candidates: [] })
  })

  test("읽지 못한 profile 은 건너뛰고, 정확히 30일 전의 활동은 남기며, 부모가 없어졌거나 서로를 가리켜도 끝난다", () => {
    const sessions = [
      ["orphan", "gone", "cron", old],
      ["edge", null, "cron", now - 30 * DAY],
      ["x", "y", "cron", now],
      ["y", "x", "cron", now],
    ]
    const survey = {
      profiles: [
        { profile: "p0", error: "잠김", sessions: [["z", null, "cron", old]] },
        { profile: "p1", sessions },
        { profile: "p2", error: "잠김" },
      ],
      linked: [],
    }
    const r = hermesCandidates(survey, now)
    assert.ok("candidates" in r)
    assert.deepEqual(
      r.candidates.map((c) => `${c.profile}:${c.root}`),
      ["p1:orphan"],
    )
  })
})

describe("실행 차단(REQ12)", () => {
  test("필수 조사가 실패한 범주를 모은다", () => {
    const cfg = sampleConfig("/r")
    const survey = {
      tools: ["flock"],
      paths: [],
      trash: [],
      docker: { error: "docker 에 닿지 못했다" },
      backups: { rows: [] },
      sessions: {},
      git: { repos: [{ path: "~/r", error: "git 저장소가 아니다" }] },
      hermes: { profiles: [{ profile: "p", error: "x" }], linked_error: "db down" },
    }
    const blocked = blockedOf(survey, { state: "ok", problems: [], config: cfg })
    assert.deepEqual(
      blocked.map((b) => b.category),
      ["Docker 이미지", "git 저장소 ~/r", "Hermes 세션", "Hermes 세션 p"],
    )
  })

  test("설정에 적은 항목의 결과가 없으면 막고, 건너뛴 이유가 있거나 적지 않았으면 막지 않는다(REQ3)", () => {
    const empty = { tools: ["flock"], paths: [], trash: [], docker: {}, sessions: {}, skipped: [{ section: "백업", reason: "Node 가 없다" }] }
    const names = (config: any, state: "ok" | "none" = "ok") => blockedOf(empty, { state, problems: [], config }).map((b) => b.category)
    assert.deepEqual(names(sampleConfig("/r")), ["git 저장소", "Hermes 세션"])
    assert.deepEqual(names({ host: "h", backup: {} }), [])
    assert.deepEqual(names(null, "none"), [])
    assert.deepEqual(blockedOf(empty, { state: "error", problems: ["a", "b"], config: null }).length, 2)
    // 이유를 모르는 설정 오류도 막는다
    assert.deepEqual(blockedOf(empty, { state: "error", problems: [], config: null }), [{ category: "설정 파일", reason: "설정을 쓰지 못한다" }])
    assert.deepEqual(blockedOf(empty, { state: "none", problems: [], config: {} }), [])
    assert.deepEqual(
      blockedOf({}, { state: "none", problems: [], config: null }).map((b) => b.category),
      ["잠금"],
    )
    const docker = (survey: object) => blockedOf({ ...empty, ...survey }, { state: "ok", problems: [], config: {} }).map((b) => `${b.category}: ${b.reason}`)
    for (const missing of [undefined, null]) assert.deepEqual(docker({ docker: missing }), ["Docker 이미지: 조사 결과가 없다"])
    assert.deepEqual(docker({ docker: undefined, skipped: [{ section: "Docker" }] }), [])
  })

  test("유지가 아닌 이미지만 태그=ID 로 승인 목록에 낸다", () => {
    assert.deepEqual(
      imageItems([
        { grade: "유지", id: "sha256:a", tags: ["k:1"] },
        { grade: "확인 필요", id: "sha256:b", tags: ["x:1", "x:2"] },
        { grade: "확인 필요", id: "sha256:c", tags: [] },
      ]),
      [
        ["확인 필요", "x:1=sha256:b", "묶음"],
        ["확인 필요", "x:2=sha256:b", "묶음"],
        ["확인 필요", "sha256:c", "묶음"],
      ],
    )
  })
})

describe("메모리 제안(REQ8)", () => {
  test("한도에 가까운 컨테이너와 스왑 상위 프로세스를 제안으로만 낸다", () => {
    const s = memorySuggestions({ mem_total: 100, mem_available: 50, swap_used: 2048, swap_top: [{ name: "java", swap: 2048 }], containers: [{ name: "web", usage: 95, limit: 100 }] })
    assert.equal(s.length, 2)
    assert.match(s[0], /web: 메모리 사용이 한도의 95%/)
    assert.match(s[1], /java/)
    const quiet = {
      mem_total: 100,
      mem_available: 10,
      swap_used: 0,
      swap_top: [{ name: "java", swap: 0 }],
      containers: [
        { name: "a", usage: 89, limit: 100 },
        { name: "b", usage: 95, limit: 0 },
        { name: "c", usage: null, limit: 100 },
      ],
    }
    assert.deepEqual(memorySuggestions(quiet), [])
    assert.deepEqual(memorySuggestions({ ...quiet, mem_available: null, swap_used: 5, swap_top: undefined }), [])
    assert.deepEqual(memorySuggestions({ error: "x", mem_total: 100, mem_available: 1 }), [])
    assert.equal(memorySuggestions({ ...quiet, mem_available: 9 }).length, 1)
  })
})

function sampleSurvey(root: string) {
  return {
    target_digest: "",
    tools: ["flock", "npm"],
    tool_caches: { npm: { places: ["/home/example-user/.npm"] } } as object | undefined,
    now: PRUNE + 7200,
    last_daily_prune: PRUNE,
    home: "/home/example-user",
    host: { disk_total: 1000, disk_free: 500 },
    memory: { mem_total: 100, mem_available: 40, swap_total: 10, swap_used: 0, swap_top: [], containers: [] },
    docker: {
      summary: [],
      dangling_volumes: 0,
      unused_images: [{ id: "sha256:0123456789abcdef0123", tags: ["recovery/app-x:1"], repos: ["recovery/app-x"], created: "2026-01-01T00:00:00Z", size: 10 }],
    },
    backups: {
      root: "/srv/backup",
      rules_found: true,
      rows: [
        { label: "db", rule: "최신 7개", rule_key: "db", entries: [], size: 10, complete: true },
        { label: "ops", rule: "결과 검토 뒤 명시적 정리로 최신 5개", rule_key: "ops", entries: [], size: 3, complete: true },
        { label: "oneoff-20261001", rule: null, rule_key: null, entries: [{ name: "x", mtime: 1 }], size: 5, complete: true },
      ],
    },
    paths: [
      { path: "/var/cache/apt", owner: null, size: 9, complete: true },
      { path: "~/ci/logs", owner: "CI 실행 스크립트", size: 3, complete: true },
    ],
    home_dirs: {
      complete: false,
      rows: [
        { name: ".hermes.failed-20261118T042930Z", size: 11 * 1024 ** 3, copy: true },
        { name: "repos", size: 2 * 1024 ** 3, copy: false },
      ],
    },
    cache_dirs: [],
    owned_links: { "~/ci/logs": [] },
    trash: [],
    journal: "1.2G",
    snaps: [{ name: "core", revision: "17", size: 1, homes: [] }],
    git: {
      cwd_check: "완료",
      repos: [
        {
          path: join(root, "ops"),
          repo: join(root, "ops"),
          ops: true,
          survey_only: false,
          build_worktrees: [],
          fetch: "완료",
          base: "origin/main",
          gh_errors: [],
          worktrees: [],
          branches: [{ name: "merged-one", class: "삭제 후보(-d)", tip: "a" }],
        },
        {
          path: "~/agents",
          repo: "/home/example-user/agents",
          ops: false,
          survey_only: true,
          build_worktrees: ["~/agents/.build-*"],
          fetch: "완료",
          base: "origin/main",
          gh_errors: [],
          worktrees: [{ path: "/home/example-user/agents/.build-1", class: "제거 후보" }],
          branches: [{ name: "main", class: "유지" }],
        },
      ],
    },
    sessions: { agents: [], logs: [], log_age_days: 30, orphans: { base: "/home/example-user/.claude/projects", created: 1, orphans: [] } },
    hermes: { profiles: [{ profile: "default", sessions: [["old", null, "cron", PRUNE - 40 * DAY]] }], linked: [] },
  }
}

const sampleTarget = (root: string): Target => ({
  host: "example-host",
  label: "example-host",
  identity: "i",
  stamp: "s",
  names: [],
  home: "/home/example-user",
  uid: 1000,
  node: "24.0.0",
  state: "ok",
  problems: [],
  config_path: "/c.md",
  sources_digest: "",
  overlay: null,
  config: sampleConfig(root),
})

// 조사와 설정의 일부를 바꿔 분류하고 승인 파일까지 만든다. 경로 확인은 모두 끝난 것으로 둔다
function cleared(survey: any = {}, config: any = {}, target: Partial<Target> = {}) {
  const s: any = { ...sampleSurvey("/r"), ...survey }
  const t = { ...sampleTarget("/r"), config: { ...sampleConfig("/r"), ...config }, ...target }
  s.owned_links = Object.fromEntries((t.config.owned_paths ?? []).map((o: any) => [o.path, []]))
  const c = classify(s, t)
  return { c, clearance: clearanceOf(s, t, c, { git: "[]", orphans: "{}" }) }
}

describe("승인 후보", () => {
  const image = { id: "sha256:b", tags: ["app:1"], repos: ["app"], created: "2026-01-01T00:00:00Z", digests: ["ghcr.io/x/app@sha256:1"] }
  const docker = (...images: object[]) => ({ docker: { containerd: false, unused_images: images } })

  test("설정이 가리키는지 모르는 이미지와 소유한 이미지는 후보가 아니고, 받을 이미지를 모르는 서버는 배포 잠금이 있어도 24시간을 기다린다", () => {
    const recent = { ...image, tagged: PRUNE + 7000 }
    const mine = { ...image, tags: ["recovery/app-x:1"], repos: ["recovery/app-x"] }
    const items = (images: object[], config = {}) => {
      const { clearance } = cleared(docker(...images), config)
      return [clearance.images.length, clearance.image_grace_sec]
    }
    assert.deepEqual(items([image, mine, { ...image, configured: "unknown" }]), [1, 0])
    assert.deepEqual(items([recent]), [1, 0])
    assert.deepEqual(items([mine, recent], { configured_images: undefined }), [0, DAY])
    assert.deepEqual(items([recent], { lock: undefined }), [0, DAY])
  })

  test("그 서버의 레지스트리에서 받은 이미지는 서버와 함께 사라질 수 있어 묶음으로 고르게 하지 않는다", () => {
    const pulled = (host: string) => ({ ...image, tags: [`${host}/app:1`], digests: [`${host}/app@sha256:1`] })
    for (const config of [{}, { configured_images: undefined }]) {
      const { c } = cleared(docker(pulled("registry.example.com:5000"), pulled("ghcr.io")), config, { names: ["registry.example.com"] })
      assert.deepEqual(
        c.images.map((i: any) => Boolean(i.single)),
        [true, false],
      )
    }
  })

  test("실행 중인 다른 버전이 있어도 다시 받을 수 있는 이미지만 그렇게 알린다", () => {
    const other = { ...image, running_other_version: true }
    const reason = (img: object, engine = {}) => cleared({ docker: { containerd: false, unused_images: [img], ...engine } }, {}, { names: ["registry.example.com"] }).c.images[0].reason
    assert.equal(reason(other), "실행 중인 다른 버전이 있다. 레지스트리에서 다시 받을 수 있다")
    const lost = "실행 중인 다른 버전이 있다. 다시 받을 수 없거나 확인하지 못했다"
    for (const digests of [[], undefined, ["registry.example.com:5000/app@sha256:1"]]) assert.equal(reason({ ...other, digests }), lost)
    assert.equal(reason(other, { containerd: true }), `${lost}(이 엔진은 직접 빌드한 이미지에도 digest 를 붙인다)`)
  })

  test("소유한 이미지가 규칙보다 많이 남았으면 묻지 않고 원인을 확인하게 한다", () => {
    const imgs = ["a", "b", "c"].map((n) => ({ ...image, tags: [`recovery/app-${n}:1`] }))
    assert.deepEqual(cleared(docker(...imgs)).c.image_over, [{ pattern: "recovery/app-*", count: 3, keep: 2, verdict: "원인 확인 필요: recovery/app-*" }])
  })

  test("지킬 백업과 보관 칸을 읽지 못한 백업은 후보도 표에 올릴 용도도 아니고, 유지 백업에만 개수 판정을 붙인다", () => {
    const entries = [1, 2, 3].map((n) => ({ name: String(n), mtime: before, mark: `m${n}` }))
    const row = { rule: null, rule_key: null, entries, size: 1, complete: true }
    const rows = [
      { ...row, label: "kept", kept: "CI 가 소유한다" },
      { ...row, label: "mine" },
      { ...row, label: "misread", misread: true },
      { ...row, label: "auto", rule: "매일 정리가 최신 2개를 남긴다", rule_key: "auto" },
      { ...row, label: "manual", rule: "검토 뒤 명시적 정리로 최신 2개", rule_key: "manual" },
      { ...row, label: "unknown" },
    ]
    const { c, clearance } = cleared({ backups: { root: "/srv/backup", rows } }, { owned_paths: [{ path: "/srv/backup/mine", owner: "배포" }] })
    const marks = entries.map((e) => [e.name, e.mark])
    assert.deepEqual(clearance.backups, [
      { label: "manual", entries: marks },
      { label: "unknown", entries: marks },
    ])
    assert.deepEqual(c.to_table, ["unknown"])
    const over = Object.fromEntries(c.backups.map((b: any) => [b.label, b.over]))
    assert.match(over.misread, /규칙을 읽지 못했다/)
    assert.deepEqual({ ...over, misread: "" }, { kept: "CI 가 소유한다", mine: "배포 가 소유한다", misread: "", auto: "원인 확인 필요: auto", manual: null, unknown: null })
  })

  test("워크트리는 지울 수 있는 등급만 후보고, 조사만 하는 저장소와 읽지 못한 저장소의 것은 넣지 않는다", () => {
    const wt = (path: string, cls: string) => ({ path, class: cls })
    const repo = { path: "/srv/app", repo: "/srv/app", build_worktrees: ["/srv/build-*"], branches: [] }
    const worktrees = [wt("/srv/a", "제거 후보"), wt("/srv/b", "제거 후보(PR 머지됨)"), wt("/srv/c", "기록만 남음"), wt("/srv/d", "확인 필요"), wt("/srv/build-1", "유지")]
    const repos = [
      { ...repo, worktrees },
      { ...repo, survey_only: true, worktrees: [wt("/srv/e", "제거 후보")] },
    ]
    const { c, clearance } = cleared({ git: { repos } })
    assert.deepEqual(clearance.worktrees, ["/srv/a", "/srv/b", "/srv/c"])
    assert.deepEqual(c.repos[0].build_worktrees_found, ["/srv/build-1"])
    // 읽지 못한 저장소가 있으면 서버 전체를 막는다. 후보를 모으는 자리도 따로 뺀다
    const t = sampleTarget("/r")
    const open = { ...c, repos: [{ ...repo, error: "잠김", worktrees }, { ...repo }] }
    assert.deepEqual(clearanceOf(sampleSurvey("/r"), t, open, { git: null, orphans: null }).worktrees, [])
  })

  test("지킬 경로가 안에 든 워크트리는 후보가 되지 않고, 이름만 비슷한 옆 워크트리는 후보로 남는다", () => {
    const worktrees = ["/srv/wt", "/srv/wt-2"].map((path) => ({ path, class: "제거 후보" }))
    const { c, clearance } = cleared({ git: { repos: [{ path: "/srv/app", repo: "/srv/app", branches: [], worktrees }] } }, { owned_paths: [{ path: "/srv/wt/data", owner: "배포" }] })
    assert.deepEqual(clearance.worktrees, ["/srv/wt-2"])
    // 삭제 스크립트가 받는 조사 파일에도 유지로 적힌다
    assert.equal(c.repos[0].worktrees[0].class, "유지(배포 가 소유한다)")
  })

  test("Hermes 후보는 profile 과 루트로 적고, 막힌 서버의 승인 파일에는 후보도 삭제 입력의 digest 도 없다", () => {
    const { c, clearance } = cleared()
    assert.deepEqual([clearance.hermes, clearance.git_digest, clearance.orphans_digest], [["default:old"], digest("[]"), digest("{}")])
    assert.equal(clearance.caches.length, 0)
    const none = clearanceOf(sampleSurvey("/r"), sampleTarget("/r"), { ...c, hermes: { error: "x" } }, { git: null, orphans: null })
    assert.deepEqual([none.hermes, none.git_digest, none.orphans_digest], [[], null, null])
    const npm = { path: "~/.npm", owner: null, size: 1 }
    const blocked = cleared({ paths: [npm], trash: { error: "읽지 못함" }, cache_dirs: { error: "읽지 못함" } })
    assert.deepEqual(
      blocked.clearance.blocked.map((b) => b.category),
      ["휴지통", "경로"],
    )
    assert.deepEqual(blocked.clearance, { ...blocked.clearance, images: [], trash: [], caches: [], backups: [], worktrees: [], hermes: [], git_digest: null, orphans_digest: null })
    assert.deepEqual([blocked.c.sudo, blocked.c.paths[0].command], [[], undefined])
    assert.deepEqual(cleared({ paths: { error: "읽지 못함" } }).c.paths, [])
  })
})

describe("경로와 관리자 명령", () => {
  const at = (path: string, owner: string | null = null) => ({ path, owner, size: 1, complete: true })
  const owns = (...paths: string[]) => ({ owned_paths: paths.map((path) => ({ path, owner: "배포" })) })

  test("도구 명령이 있는 캐시만 후보로 내고, 다른 도구가 없다고 시스템 캐시까지 빼지 않는다", () => {
    const paths = [at("~/.npm"), at("~/.local/share/pnpm"), at("/var/cache/apt"), at("~/.cache")]
    const { c, clearance } = cleared({ paths, journal: "", snaps: [] })
    assert.deepEqual(clearance.caches, ["npm"])
    // npm 은 관리자 권한이 필요 없고, 하위 폴더별로 고르는 자리에는 명령이 없다
    assert.deepEqual(c.sudo, ["ssh -t example-host 'sudo apt-get clean'"])
    const bare = cleared({ paths, tools: ["flock"], journal: { error: "x" }, snaps: [] })
    assert.deepEqual([bare.clearance.caches, bare.c.sudo], [[], ["ssh -t example-host 'sudo apt-get clean'"]])
  })

  test("실제 캐시 폴더를 조사하지 않은 옛 조사 파일이면 캐시를 후보로 내지 않는다", () => {
    const { c, clearance } = cleared({ paths: [at("~/.npm")], tool_caches: undefined })
    assert.deepEqual([clearance.caches, c.paths[0].grade, c.paths[0].command], [[], "유지", undefined])
    assert.equal(c.paths[0].reason, "npm 캐시가 실제로 어느 폴더인지 확인하지 못했다(조사 결과가 없다)")
  })

  test("홈 아래 지킬 경로가 든 캐시, 패키지 사본의 바깥쪽, snap 이 지우는 다른 사용자의 홈을 남긴다", () => {
    const npm = cleared({ paths: [at("~/.npm")] }, owns("/home/example-user/.npm/keep"))
    assert.deepEqual(npm.clearance.caches, [])
    const apt = cleared({ paths: [at("/var/cache/apt")], journal: "", snaps: [] }, owns("/var/cache/apt/lists"))
    assert.deepEqual(apt.c.sudo, [])
    // 다른 사용자의 홈을 조사하지 못했으면 홈 전체를 본다
    const snaps = [{ name: "core", revision: "17", size: 1 }]
    for (const [paths, count] of [
      [["/root/data"], 0],
      [["/srv/data"], 1],
    ] as const)
      assert.equal(cleared({ paths: [], journal: "", snaps }, owns(...paths)).c.sudo.length, count)
  })

  test("상위 폴더가 실제로 어디인지 모르면 그 아래 캐시 폴더를 남긴다", () => {
    const keep = (real: object) => cleared({ cache_dirs: [{ name: "x", size: 1 }], real_paths: real }).c.cache_dirs[0].keep
    assert.match(keep({ "~/.cache": null }), /실제로 어디인지 확인하지 못했다/)
    assert.equal(keep({ "~/.cache": "/data/cache" }), null)
  })

  test("같은 경로가 기본 목록과 지킬 경로에 모두 있으면 소유한 줄만 남기고, 안쪽 경로도 소유한 것으로 본다", () => {
    const { c } = cleared({ paths: [at("/var/log"), at("/var/log/", "감사"), at("/srv/data/x")] }, owns("/srv/data"))
    assert.deepEqual(
      c.paths.map((p: any) => [p.path, p.grade, p.reason]),
      [
        ["/var/log/", "유지", "감사 가 소유한다"],
        ["/srv/data/x", "유지", "배포 가 소유한다"],
      ],
    )
  })

  test("snap 이름이나 리비전에 셸이 읽을 글자가 있으면 관리자 명령을 만들지 않는다", () => {
    const names: [string, string][] = [
      ["core;id", "17"],
      ["$(id)core", "17"],
      ["core", "17;id"],
      ["core", "$(id)17"],
      ["core", ""],
      ["core", "x18"],
    ]
    const { c } = cleared({ paths: [], journal: "", snaps: names.map(([name, revision]) => ({ name, revision, size: 1, homes: [] })) })
    assert.deepEqual(c.sudo, ["ssh -t example-host 'sudo snap remove core --revision=x18'"])
  })
})

describe("server_classify 명령", () => {
  test("막힌 서버면 3 으로 끝나고, 삭제에 넘기는 파일을 모두 비워 쓴다", () => {
    const box = new Sandbox("hsc-")
    const target = JSON.stringify(sampleTarget(box.root))
    const orphans = { base: "/b", created: 1, orphans: [{ path: "/b/old" }] }
    const survey = { ...sampleSurvey(box.root), target_digest: digest(target), sessions: { agents: [], logs: [], log_age_days: 30, orphans } }
    const image = { id: "sha256:b", tags: ["app:1"], repos: ["app"], created: "2026-01-01T00:00:00Z" }
    survey.docker.unused_images.push({ ...image, size: 1 })
    write(join(box.root, "target.json"), target)
    const kinds = ["git", "orphans", "hermes", "images", "clearance"]
    const outs = kinds.flatMap((n) => [`--${n}-out`, join(box.root, n)])
    const run = (extra: object) => {
      const r = box.run("server_classify", [
        write(join(box.root, "survey.json"), JSON.stringify({ ...survey, ...extra })),
        "--target",
        join(box.root, "target.json"),
        "--json-out",
        join(box.root, "all"),
        ...outs,
      ])
      const [git, orph, hermes, images, clearance] = kinds.map((n) => readFileSync(join(box.root, n), "utf8"))
      return {
        code: r.code,
        git: JSON.parse(git).length,
        orphans: JSON.parse(orph),
        hermes,
        images,
        clearance: JSON.parse(clearance),
        digests: [digest(git), digest(orph)],
        all: JSON.parse(readFileSync(join(box.root, "all"), "utf8")),
      }
    }
    const ok = run({})
    assert.deepEqual([ok.code, ok.git, ok.orphans, ok.hermes], [0, 1, orphans, "cron\tdefault:old\n"])
    assert.equal(ok.images, "확인 필요\tapp:1=sha256:b\t하나씩\n")
    assert.deepEqual([ok.clearance.git_digest, ok.clearance.orphans_digest], ok.digests)
    assert.deepEqual(ok.all.blocked, [])
    const no = run({ trash: { error: "읽지 못함" } })
    assert.deepEqual([no.code, no.git, no.orphans, no.hermes, no.images], [3, 0, { ...orphans, orphans: [] }, "", ""])
    assert.equal(no.clearance.blocked.length, 1)
    // Hermes 조사가 실패하면 그것도 막힌 것이라 빈 파일이다
    const down = run({ hermes: { ...survey.hermes, linked_error: "db down" } })
    assert.deepEqual([down.code, down.hermes], [3, ""])
    // 연결 목록이 세션과 하나도 맞지 않으면 막히지는 않지만 Hermes 후보는 없다
    const wrong = run({ hermes: { ...survey.hermes, linked: ["ID"] } })
    assert.deepEqual([wrong.code, wrong.hermes, wrong.clearance.hermes, wrong.git], [0, "", [], 1])
  })

  test("모르는 옵션이나 빠진 입력은 사용법과 함께 2 로 끝난다", () => {
    const box = new Sandbox("hsc-")
    for (const args of [["--nope"], ["s.json"], ["--target", "t.json"], ["a", "b", "--target", "t.json"]]) {
      const r = box.run("server_classify", args)
      assert.equal(r.code, 2)
      assert.match(r.stderr, /^usage: server_classify\.ts/)
    }
  })

  test("유지는 승인 후보와 나뉘고, 원인 판정과 표에 올릴 용도, sudo 명령을 보고한다(REQ6, REQ7)", () => {
    const box = new Sandbox("hsc-")
    const target = JSON.stringify(sampleTarget(box.root))
    const surveyFile = write(join(box.root, "survey.json"), JSON.stringify({ ...sampleSurvey(box.root), target_digest: digest(target) }))
    const targetFile = write(join(box.root, "target.json"), target)
    const gitOut = join(box.root, "git.json")
    const hermesOut = join(box.root, "hermes.tsv")
    const r = box.run("server_classify", [surveyFile, "--target", targetFile, "--git-out", gitOut, "--orphans-out", join(box.root, "orph.json"), "--hermes-out", hermesOut])
    assert.equal(r.code, 0, r.stderr)
    assert.match(r.stdout, /\| 유지 \| [0-9a-f]+ \| recovery\/app-x:1 /)
    assert.match(r.stdout, /표에 올릴 용도\(지울지와 함께 표에 올릴지 묻는다\):\n- oneoff-20261001/)
    assert.match(r.stdout, /ssh -t example-host 'sudo apt-get clean'/)
    assert.match(r.stdout, /ssh -t example-host 'sudo journalctl --vacuum-size=1G'/)
    assert.match(r.stdout, /ssh -t example-host 'sudo snap remove core --revision=17'/)
    assert.match(r.stdout, /제안\(스킬은 재시작이나 한도 변경을 하지 않는다\)/)
    assert.match(r.stdout, /대화 기록 \(오래된 기준 30일\): 없음/)
    assert.match(r.stdout, /### 출처 cron: 루트 1개, 세션 1개 \(권장 묶음\)\n- default:old {2}마지막 활동=/)
    // 조사만 하는 저장소는 삭제 입력에 없고, 빌드 워크트리는 원인 수정 제안으로 나온다
    assert.match(r.stdout, /~\/agents \(조사만\. 승인 후보에 넣지 않는다\)/)
    assert.match(r.stdout, /원인 수정 제안: 빌드 스크립트가 남긴 워크트리 1개/)
    assert.equal(readFileSync(hermesOut, "utf8"), "cron\tdefault:old\n")
    assert.doesNotMatch(r.stdout, /실행 차단/)
    const git = JSON.parse(readFileSync(gitOut, "utf8"))
    assert.deepEqual(
      git.map((x: any) => x.repo),
      [join(box.root, "ops")],
    )
  })

  test("보고 문서의 등급 결과는 유지 백업을 승인 후보로 두지 않는다", () => {
    const c = classify(sampleSurvey("/r"), sampleTarget("/r"))
    assert.equal(c.backups.find((b: any) => b.label === "db").grade, "유지")
    assert.ok(report(sampleSurvey("/r"), sampleTarget("/r"), c).includes("| 유지 | db |"))
  })

  test("명시적 정리 백업은 남길 개수와 명령을 보이고, 홈 아래 큰 폴더와 사본을 확인 필요로 낸다(묶음 8)", () => {
    const c = classify(sampleSurvey("/r"), sampleTarget("/r"))
    const text = report(sampleSurvey("/r"), sampleTarget("/r"), c)
    assert.ok(text.includes("| 안전 | ops | 0 | 3B | 결과 검토 뒤 명시적 정리로 최신 5개 | 최신 5개를 남긴다: --keep 5 |"))
    assert.match(text, /## 정리 전 수치\n.*\n홈 아래 큰 폴더: ~\/\.hermes\.failed-20261118T042930Z 11\.0G, ~\/repos 2\.0G/)
    assert.match(
      text,
      /## 홈 아래 큰 폴더 \(확인 필요\. sudo 없이 잰 크기다\)\n읽지 못한 곳이 있어 실제보다 작을 수 있다\n- \[확인 필요, 사본\] ~\/\.hermes\.failed-20261118T042930Z: 11\.0G\. 실패한 작업이나 백업이 남긴 사본으로 보인다/,
    )
    assert.match(text, /- \[확인 필요\] ~\/repos: 2\.0G\. 홈 아래 큰 폴더다/)
  })
})
