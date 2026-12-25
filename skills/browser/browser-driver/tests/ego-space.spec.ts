// ego 백엔드의 공간 선택을 가짜 ego API 로 본다. 실제 브라우저는 부르지 않는다.
// 가짜 ego-browser 가 드라이버가 stdin 으로 넘긴 스크립트에 가짜 API 를 붙여 Node 로 돌리고 그 stdout 을 낸다.

import assert from "node:assert/strict"
import { describe, test } from "node:test"
import { Box, egoOut, type T } from "./helpers.ts"

const FAKE_API = `
const profiles = async () => [{id: 'Default', name: 'Personal', isDefault: true}];
const listTaskSpaces = async () => fixture;
const fakePage = {
  label: 'p1', goto: async () => {}, waitForLoadState: async () => {},
  close: async () => { throw new Error('reset 은 page 를 하나씩 닫지 않고 finish 로 닫는다'); },
  url: async () => 'https://example.com'
};
const taskSpace = async (key, options) => {
  if (typeof key === 'string' && (!options || options.profileId !== 'Default')) {
    throw new Error('잘못된 프로필로 공간을 만들었다');
  }
  const spaceId = typeof key === 'number' ? key : 99;
  return {
    spaceId, page: () => fakePage, newPage: async () => fakePage,
    tabs: async () => tabsFixture,
    // 실제 ego 와 같은 규칙이다 (실측). 관리 중인 page 는 keep 에 없으면 닫고,
    // 사용자 탭(label 이 없는 것)이 남아 있거나 keep 이 있으면 공간을 닫지 않는다.
    finish: async (options) => {
      const labels = tabsFixture.filter((t) => t.label).map((t) => t.label);
      const kept = labels.filter((l) => options.keep.includes(l));
      const unmanaged = tabsFixture.filter((t) => !t.label).length;
      return {
        spaceId, closedSpace: kept.length === 0 && unmanaged === 0,
        keptManagedLabels: kept, closedManagedLabels: labels.filter((l) => !kept.includes(l)),
        preservedUnmanagedCount: unmanaged,
      };
    }
  };
};
`

type Space = { id: number; name: string; ownership: string; profileId?: string }
type Tab = { label?: string; openedBy: string; url: string }

function space(name: string, opts: { ownership?: string; profile?: string | null; id?: number } = {}): Space {
  const item: Space = { id: opts.id ?? 7, name, ownership: opts.ownership ?? "agent" }
  const profile = opts.profile === undefined ? "Default" : opts.profile
  if (profile !== null) item.profileId = profile
  return item
}

function setup(t: T, spaces: Space[] = [], tabs?: Tab[]) {
  const box = new Box(t)
  box.env.BROWSER_DRIVER = "ego"
  const tabList = tabs ?? [{ label: "p1", openedBy: "agent", url: "about:blank" }]
  const prelude = `const fixture = ${JSON.stringify(spaces)};\nconst tabsFixture = ${JSON.stringify(tabList)};\n${FAKE_API}`
  const fake = box.fake("ego-browser", [{ prelude }])
  return { box, fake }
}

function exec(t: T, args: string[], env: Record<string, string | undefined> = {}, spaces: Space[] = [], tabs?: Tab[]) {
  const { box, fake } = setup(t, spaces, tabs)
  const done = box.run(args, env)
  return { done, fake, stdout: done.stdout.replace(/\n$/, ""), box }
}

describe("open 의 공간 이름", () => {
  test("변수가 없거나 비면 기본 이름을 쓴다", (t) => {
    for (const value of [undefined, ""]) {
      const { done } = exec(t, ["open", "https://example.com"], { BROWSER_EGO_SPACE: value })
      assert.equal(done.code, 0, done.stderr)
      assert.equal(done.stdout, "99:p1\n")
      assert.ok(done.stderr.includes("공간: browser-driver/Default"))
    }
  })

  test("이름 양끝 공백은 지우고 한 줄로 알린다", (t) => {
    const { done } = exec(t, ["open", "https://example.com"], { BROWSER_EGO_SPACE: '  월 공수 "등록"  ', BROWSER_EGO_PROFILE: "Personal" })
    assert.equal(done.stdout, "99:p1\n")
    assert.ok(done.stderr.includes('공간: 월 공수 "등록"'))
    assert.ok(done.stderr.includes("BROWSER_EGO_PROFILE=Personal"))
    assert.equal(done.stderr.trimEnd().split("\n").length, 1)
    assert.equal(done.stderr, '프로필: Default (Personal) — BROWSER_EGO_PROFILE=Personal; 공간: 월 공수 "등록"\n')
  })

  test("사용자가 제어권을 가져간 공간 뒤에는 번호를 붙여 새로 만든다", (t) => {
    const spaces = [space("작업", { ownership: "user" }), space("작업 #2", { ownership: "user" })]
    const { done } = exec(t, ["open", "https://example.com"], { BROWSER_EGO_SPACE: "작업" }, spaces)
    assert.equal(done.stdout, "99:p1\n")
    assert.ok(done.stderr.includes("공간: 작업 #3"))
  })

  test("번호 붙은 에이전트 공간은 다시 쓴다", (t) => {
    const spaces = [space("작업", { ownership: "user" }), space("작업 #2", { id: 8 })]
    const { done } = exec(t, ["open", "https://example.com"], { BROWSER_EGO_SPACE: "작업" }, spaces)
    assert.equal(done.stdout, "8:p1\n")
    assert.ok(done.stderr.includes("공간: 작업 #2"))
  })

  test("이름 준 공간은 프로필이 맞을 때만 다시 쓴다", (t) => {
    for (const profile of [null, "Other"]) {
      const { done } = exec(t, ["open", "https://example.com"], { BROWSER_EGO_SPACE: "작업" }, [space("작업", { profile })])
      assert.equal(done.stdout, "99:p1\n")
      assert.ok(done.stderr.includes("공간: 작업 #2"))
    }
  })

  test("기본 이름의 공간은 프로필 없는 옛 공간도 다시 쓴다", (t) => {
    const { done } = exec(t, ["open", "https://example.com"], {}, [space("browser-driver/Default", { profile: null })])
    assert.equal(done.stdout, "7:p1\n")
  })

  test("프로필을 정하지 않으면 경고를 낸다", (t) => {
    const { done } = exec(t, ["open", "https://example.com"])
    assert.equal(done.stderr, "경고: 프로필을 정하지 않아 ego 의 기본 프로필로 돈다 (Default / Personal); 공간: browser-driver/Default\n")
  })

  test("빈 page 가 있으면 새로 만들지 않고 쓴다", (t) => {
    const { done, fake } = exec(t, ["open", "https://example.com/a b"])
    assert.equal(done.code, 0)
    const script = fake.calls().at(-1)!.stdin
    assert.ok(script.includes("for (const t of await task.tabs())"))
    assert.ok(script.includes('await page.goto("https://example.com/a b");'))
    assert.ok(script.includes("await page.waitForLoadState('load', { timeout: 30000 });"))
  })

  test("open 의 준비 시간 인자를 스크립트에 넣는다", (t) => {
    const { fake, box } = setup(t)
    assert.equal(box.run(["open", "about:blank", "1234"]).code, 0)
    assert.ok(fake.calls().at(-1)!.stdin.includes("{ timeout: 1234 }"))
  })
})

// 공간의 page 를 기억하는 가짜 ego 다. 끝날 때 남은 page 를 stderr 에 적는다(실패한 호출의 stderr 는 드라이버가 그대로 낸다)
describe("open 이 쓰는 page", () => {
  function open(t: T, opts: { spaces?: Space[]; pages: Record<string, string>; failGoto?: boolean; failClose?: boolean; slowGoto?: number; env?: Record<string, string> }) {
    const box = new Box(t)
    box.env.BROWSER_DRIVER = "ego"
    const prelude = `
const opts = ${JSON.stringify({ spaces: [], ...opts })};
const pages = opts.pages;
// 기다리는 시간을 50배 빠르게 흘린다
const setTimeout = (fn, ms) => globalThis.setTimeout(fn, ms / 50);
process.on('exit', () => process.stderr.write('남은 page: ' + JSON.stringify(pages) + '\\n'));
const profiles = async () => [{ id: 'Default', name: 'Personal', isDefault: true }];
const listTaskSpaces = async () => opts.spaces;
const pageOf = (label) => ({
  label,
  goto: async (url) => { pages[label] = url; if (opts.failGoto) throw new Error('net::ERR_NAME_NOT_RESOLVED');
    if (opts.slowGoto) await new Promise((done) => setTimeout(done, opts.slowGoto)); },
  waitForLoadState: async () => {},
  close: async () => { if (opts.failClose) throw new Error('닫기 실패'); delete pages[label]; },
});
const taskSpace = async (key) => ({
  spaceId: typeof key === 'number' ? key : 99,
  page: pageOf,
  newPage: async () => { const label = 'p' + (Object.keys(pages).length + 1); pages[label] = 'about:blank'; return pageOf(label); },
  tabs: async () => Object.entries(pages).map(([label, url]) => ({ label, url, openedBy: 'agent' })),
});
`
    box.fake("ego-browser", [{ prelude }])
    return box.run(["open", "https://b.example"], { BROWSER_EGO_PROFILE: "Default", ...opts.env })
  }
  const shared = [space("browser-driver/Default", { id: 12 })]

  test("새 공간의 빈 p1 은 다시 쓴다", (t) => {
    const done = open(t, { pages: { p1: "about:blank" } })
    assert.deepEqual([done.code, done.stdout], [0, "99:p1\n"], done.stderr)
  })

  test("이미 있던 공간의 빈 page 는 다른 호출이 연 것이라 쓰지 않는다", (t) => {
    // 다른 호출이 about:blank 로 열었거나, 새 공간의 p1 을 잡고 아직 주소를 옮기는 중이다
    const done = open(t, { spaces: shared, pages: { p1: "about:blank" } })
    assert.deepEqual([done.code, done.stdout], [0, "12:p2\n"], done.stderr)
  })

  test("주소로 가지 못하면 새로 만든 page 만 닫는다", (t) => {
    const done = open(t, { spaces: shared, pages: { p1: "https://other.example" }, failGoto: true })
    assert.deepEqual([done.code, done.stdout], [1, ""])
    assert.ok(done.stderr.includes("ERR_NAME_NOT_RESOLVED"))
    assert.ok(done.stderr.endsWith('남은 page: {"p1":"https://other.example"}\n'), done.stderr)
  })

  test("닫지 못했거나 공간의 첫 page 라 남긴 것은 핸들을 알린다", (t) => {
    const stuck = open(t, { spaces: shared, pages: { p1: "https://other.example" }, failGoto: true, failClose: true })
    assert.equal(stuck.code, 1)
    assert.ok(stuck.stderr.includes("ERR_NAME_NOT_RESOLVED") && stuck.stderr.includes("열다 만 page 가 남았다: 12:p2"), stuck.stderr)
    const first = open(t, { pages: { p1: "about:blank" }, failGoto: true })
    assert.equal(first.code, 1)
    assert.ok(first.stderr.includes("열다 만 page 가 남았다: 99:p1"), first.stderr)
  })

  test("이동이 늦으면 ego 프로세스가 강제로 끝나기 전에 만든 page 를 닫는다", (t) => {
    // 기본 대기 30초에 5초를 더한 뒤 프로세스가 강제로 끝난다. 그때까지 기다리면 page 를 닫을 코드가 돌지 않는다
    const done = open(t, { spaces: shared, pages: { p1: "https://other.example" }, slowGoto: 34500 })
    assert.deepEqual([done.code, done.stdout], [1, ""], done.stderr)
    assert.ok(done.stderr.endsWith('남은 page: {"p1":"https://other.example"}\n'), done.stderr)
  })

  test("새 공간의 유일한 page 는 close 로 닫으라고 하지 않는다", (t) => {
    // 에이전트 page 를 모두 닫으면 공간이 사용자에게 넘어가 reset 으로도 닫을 수 없다
    const named = open(t, { pages: { p1: "about:blank" }, failGoto: true, env: { BROWSER_EGO_SPACE: "작업" } })
    assert.ok(named.stderr.includes("reset") && !named.stderr.includes("close 로 닫"), named.stderr)
    const base = open(t, { pages: { p1: "about:blank" }, failGoto: true })
    assert.ok(base.stderr.includes("nav") && !/reset|close 로 닫/.test(base.stderr), base.stderr)
  })
})

describe("pages 와 reset", () => {
  test("pages 는 기본 이름을 그대로 쓴다", (t) => {
    const spaces = [space("browser-driver/Default", { id: 5 }), space("작업")]
    for (const value of [undefined, ""]) {
      const { stdout } = exec(t, ["pages"], { BROWSER_EGO_SPACE: value }, spaces)
      assert.ok(stdout.startsWith("5:p1\t"), stdout)
      assert.equal(stdout, "5:p1\tagent\tabout:blank")
    }
  })

  test("기본 공간의 reset 은 ego 를 부르지 않고 거절한다", (t) => {
    for (const value of [undefined, ""]) {
      const { done, fake } = exec(t, ["reset"], { BROWSER_EGO_SPACE: value })
      assert.equal(done.code, 2, done.stderr)
      assert.ok(done.stderr.includes("BROWSER_EGO_SPACE"))
      assert.equal(fake.calls().length, 0)
    }
  })

  test("pages 와 reset 은 고른 이름과 프로필의 공간만 대상으로 한다", (t) => {
    const spaces = [space("browser-driver/Default", { id: 1 }), space("作業", { profile: "Other", id: 2 }), space("作業 #2", { id: 3 }), space("다른 작업", { id: 4 })]
    for (const cmd of ["pages", "reset"]) {
      const { done } = exec(t, [cmd, "Personal"], { BROWSER_EGO_SPACE: "作業" }, spaces)
      assert.equal(done.code, 0, `${cmd}: ${done.stderr}`)
      assert.ok(done.stdout.startsWith("3:p1\t"), done.stdout)
    }
  })

  test("이름 뒤에 다른 글이 붙은 남의 공간은 쓰거나 닫지 않는다", (t) => {
    // 드라이버가 붙이는 번호는 ` #2` 부터다. 그 꼴이 아니면 다른 작업이 지은 이름이다
    for (const other of ["작업 #1523 로그 확인", "작업 #2 후속", "작업 #1", "작업 #"]) {
      const spaces = [space(other, { id: 5 })]
      const reset = exec(t, ["reset"], { BROWSER_EGO_SPACE: "작업" }, spaces).done
      assert.deepEqual([reset.code, reset.stdout], [0, ""], other)
      assert.ok(reset.stderr.endsWith("reset 대상 공간: (공간 없음)\n"), reset.stderr)
      assert.equal(exec(t, ["pages"], { BROWSER_EGO_SPACE: "작업" }, spaces).done.stdout, "", other)
      assert.equal(exec(t, ["open", "https://example.com"], { BROWSER_EGO_SPACE: "작업" }, spaces).done.stdout, "99:p1\n", other)
    }
  })

  test("이름이 정확히 같은 공간을 번호 붙은 공간보다 먼저 고른다", (t) => {
    const spaces = [space("작업 #12", { id: 5 }), space("작업", { id: 6 })]
    assert.equal(exec(t, ["reset"], { BROWSER_EGO_SPACE: "작업" }, spaces).done.stdout, "6:p1\tabout:blank\n")
  })

  test("공간 이름 변수에 기본 공간의 이름을 줘도 reset 을 거절한다", (t) => {
    for (const name of ["browser-driver/Default", "browser-driver/Default #2"]) {
      const { done, fake } = exec(t, ["reset"], { BROWSER_EGO_SPACE: name }, [space(name, { id: 5 })])
      assert.deepEqual([done.code, done.stdout], [2, ""], name)
      assert.match(done.stderr, /^기본 공간에서는 reset 하지 않는다\./)
      assert.equal(fake.calls().length, 0)
    }
  })

  test("reset 은 공간을 닫고 닫은 탭을 알린다", (t) => {
    const { done } = exec(t, ["reset"], { BROWSER_EGO_SPACE: "작업" }, [space("작업", { id: 3 })])
    assert.equal(done.stdout, "3:p1\tabout:blank\n")
    assert.equal(done.stderr, "reset 대상 프로필: (ego 의 기본 프로필) — 아무 호출자도 정하지 않았다\nreset 대상 공간: 3\n공간 3 를 닫았다\n")
  })

  test("reset 은 사용자 탭이 남으면 공간을 남긴다", (t) => {
    const tabs: Tab[] = [
      { label: "p1", openedBy: "agent", url: "https://a" },
      { openedBy: "user", url: "https://user" },
    ]
    const { done } = exec(t, ["reset"], { BROWSER_EGO_SPACE: "작업" }, [space("작업", { id: 3 })], tabs)
    assert.equal(done.stdout, "3:p1\thttps://a\n")
    assert.ok(done.stderr.includes("공간 3 는 닫지 않았다: 사용자 탭 1개"))
    assert.ok(!done.stderr.includes("공간 3 를 닫았다"))
    assert.ok(done.stderr.endsWith("에이전트가 연 page 만 닫았다. 남은 탭은 사용자가 닫는다\n"))
  })

  test("reset 은 소유를 모르는 page 를 남긴다", (t) => {
    const tabs: Tab[] = [
      { label: "p1", openedBy: "agent", url: "https://a" },
      { label: "p2", openedBy: "unknown", url: "https://u" },
    ]
    const { done } = exec(t, ["reset"], { BROWSER_EGO_SPACE: "작업" }, [space("작업", { id: 3 })], tabs)
    assert.equal(done.stdout, "3:p1\thttps://a\n")
    assert.ok(done.stderr.includes("소유를 판정하지 못한 page p2"))
  })

  test("reset --space-id 는 공간 이름 변수를 보지 않는다", (t) => {
    const spaces = [space("남은 작업", { id: 9 })]
    for (const value of [undefined, "", "다른 이름"]) {
      const { done } = exec(t, ["reset", "--space-id", "9"], { BROWSER_EGO_SPACE: value }, spaces)
      assert.equal(done.stdout, "9:p1\tabout:blank\n")
      assert.equal(done.stderr, "reset 대상 공간: 9\n공간 9 를 닫았다\n")
    }
  })

  test("reset --space-id 는 사용자 공간, 기본 공간, 없는 공간을 거절한다", (t) => {
    const spaces = [space("남은 작업", { ownership: "user", id: 5 }), space("browser-driver/Default", { id: 6 })]
    const cases: [string, string][] = [
      ["5", "공간 5 는 에이전트가 가진 공간이 아니다. 사용자가 제어권을 가져간 공간은 닫지 않는다"],
      ["6", "공간 6 는 기본 공간이라 닫지 않는다. 같은 프로필의 다른 호출자가 나눠 쓴다. pages 로 핸들을 보고 close 로 골라 닫는다"],
      ["77", "공간 77 가 없다. spaces 로 남은 공간을 다시 본다"],
    ]
    for (const [id, message] of cases) {
      const { done } = exec(t, ["reset", "--space-id", id], {}, spaces)
      assert.equal(done.code, 2, id)
      assert.equal(done.stderr, `${message}\n`)
    }
  })

  test("reset --space-id 는 유니코드 숫자 id 도 받는다", (t) => {
    const { done, fake } = exec(t, ["reset", "--space-id", "٩"], {}, [space("남은 작업", { id: 9 })])
    assert.equal(done.code, 0, done.stderr)
    assert.ok(fake.calls().at(-1)!.stdin.includes("const targetId = 9;"))
  })

  test("공간이 없으면 없다고 알리고 아무것도 내지 않는다", (t) => {
    const { done } = exec(t, ["reset"], { BROWSER_EGO_SPACE: "작업" }, [space("다른", { id: 1 })])
    assert.equal(done.code, 0)
    assert.equal(done.stdout, "")
    assert.ok(done.stderr.endsWith("reset 대상 공간: (공간 없음)\n"))
  })

  test("reset 이 다른 프로필로 연 같은 이름의 공간을 남기면 마지막 줄로 알린다", (t) => {
    const env = { BROWSER_EGO_SPACE: "작업" }
    const spaces = [space("작업", { profile: "Profile 2", id: 47 }), space("다른 작업", { profile: "Profile 2", id: 48 }), space("작업", { profile: "Profile 3", ownership: "user", id: 49 })]
    const done = exec(t, ["reset"], env, spaces).done
    assert.deepEqual([done.code, done.stdout], [0, ""])
    const last = done.stderr.trimEnd().split("\n").at(-1)!
    assert.ok(last.startsWith('공간 47 는 닫지 않았다: "작업" 은 다른 프로필(Profile 2)의 공간이다.'), done.stderr)
    assert.ok(!/4[89]/.test(done.stderr), done.stderr)
    // 프로필을 인자로 준 호출은 환경변수를 붙여도 같은 프로필에서 돈다. 공간 id 로 닫는 길을 알린다
    assert.ok(last.includes("reset --space-id 47"), last)
  })

  test("reset 이 이 프로필의 공간을 닫아도 다른 프로필에 남은 같은 이름의 공간을 알린다", (t) => {
    const spaces = [space("작업", { profile: "Profile 2", id: 47 }), space("작업 #2", { id: 3 })]
    const { done } = exec(t, ["reset"], { BROWSER_EGO_SPACE: "작업" }, spaces)
    assert.deepEqual([done.code, done.stdout], [0, "3:p1\tabout:blank\n"])
    const lines = done.stderr.trimEnd().split("\n")
    // 마지막 줄은 help 가 적은 대로 이 공간을 닫았는지다
    assert.equal(lines.at(-1), "공간 3 를 닫았다")
    assert.ok(lines.at(-3)!.startsWith('공간 47 는 닫지 않았다: "작업" 은 다른 프로필(Profile 2)의 공간이다.'), done.stderr)
  })

  test("reset 이 같은 프로필에 남긴 이름이 같은 공간도 알린다", (t) => {
    // 사용자가 제어권을 가져간 동안 open 이 `작업 #2` 를 만들고, 그 뒤 제어권이 돌아온 경우다
    const spaces = [space("작업", { id: 3 }), space("작업 #2", { id: 4 }), space("작업 #3", { id: 5, ownership: "user" }), space("작업 #2 후속", { id: 6 })]
    const { done } = exec(t, ["reset"], { BROWSER_EGO_SPACE: "작업" }, spaces)
    assert.deepEqual([done.code, done.stdout], [0, "3:p1\tabout:blank\n"])
    const lines = done.stderr.trimEnd().split("\n")
    assert.deepEqual(lines.slice(1), [
      '공간 4 는 닫지 않았다: "작업 #2" 은 이름이 같거나 번호만 붙은 공간이다. 이 작업의 open 이 낸 핸들이 4: 로 시작할 때만 reset --space-id 4 로 닫는다',
      "reset 대상 공간: 3",
      "공간 3 를 닫았다",
    ])
  })

  test("pages 와 reset 은 관계없는 공간을 만들거나 쓰지 않는다", (t) => {
    const spaces = [space("browser-driver/Default"), space("작업", { ownership: "user" })]
    for (const cmd of ["pages", "reset"]) {
      const { done } = exec(t, [cmd], { BROWSER_EGO_SPACE: "작업" }, spaces)
      assert.equal(done.code, 0, done.stderr)
      assert.equal(done.stdout, "")
    }
  })
})

describe("spaces", () => {
  const spaces = [space("fos 확인", { id: 3 }), space("fos 다른", { ownership: "user", id: 4 }), space("다른 저장소", { id: 5 })]
  const tabs: Tab[] = [
    { label: "p1", openedBy: "agent", url: "a" },
    { label: "p2", openedBy: "agent", url: "b" },
  ]

  test("에이전트 공간만 탭 수와 함께 낸다", (t) => {
    assert.equal(exec(t, ["spaces"], {}, spaces, tabs).done.stdout, "3\tfos 확인\t2\n5\t다른 저장소\t2\n")
    assert.equal(exec(t, ["spaces", "fos"], {}, spaces, tabs).done.stdout, "3\tfos 확인\t2\n")
  })

  test("에이전트 공간이 없으면 아무것도 내지 않는다", (t) => {
    const { done } = exec(t, ["spaces"], {}, [space("작업", { ownership: "user" })])
    assert.deepEqual([done.code, done.stdout], [0, ""])
  })

  test("공간 이름 변수가 틀려도 상관하지 않는다", (t) => {
    const { done } = exec(t, ["spaces"], { BROWSER_EGO_SPACE: "\n" }, [space("작업", { id: 3 })])
    assert.equal(done.code, 0, done.stderr)
    assert.ok(done.stdout.startsWith("3\t작업\t"))
  })
})

describe("공간 이름 검사", () => {
  test("틀린 이름은 백엔드를 부르기 전에 2 로 끝난다", (t) => {
    const { box, fake } = setup(t)
    const message = "BROWSER_EGO_SPACE 는 공백뿐이거나 줄바꿈이 든 이름을 받을 수 없다\n"
    // 줄 경계는 str.splitlines 가 보는 것이다: \n \r \v \f \x1c~\x1e \x85 \u2028 \u2029
    const bad = ["  ", "\t", "작업\n이름", "작업\r", "\n작업", "작업\u2028이름", "\u0085", "작업\v", "작업\x1c", "작업\u2029", "\u3000"]
    for (const value of bad) {
      for (const args of [["open", "https://example.com"], ["pages"], ["reset"]]) {
        const done = box.run(args, { BROWSER_EGO_SPACE: value })
        assert.equal(done.code, 2, `${JSON.stringify(value)} ${args[0]}`)
        assert.equal(done.stderr, message, `${JSON.stringify(value)} ${args[0]}`)
      }
    }
    assert.equal(fake.calls().length, 0)
  })

  test("가운데 공백이나 줄로 보지 않는 글자는 이름에 쓸 수 있다", (t) => {
    const { box } = setup(t)
    for (const value of ["작업 이름", "작업\u00a0이름", "작업\u200b이름", "작업\ufeff", "작업\x1f"]) {
      const done = box.run(["open", "https://example.com"], { BROWSER_EGO_SPACE: value })
      assert.equal(done.code, 0, `${JSON.stringify(value)}: ${done.stderr}`)
    }
  })

  test("doctor 도 틀린 이름이면 2 로 끝난다", (t) => {
    const { box } = setup(t)
    assert.equal(box.run(["doctor"], { BROWSER_EGO_SPACE: "   " }).code, 2)
  })

  test("doctor 는 기본 이름과 지정한 이름을 설명한다", (t) => {
    const { box } = setup(t)
    assert.ok(box.run(["doctor"]).stdout.includes("browser-driver/<해석된 프로필 id>"))
    assert.ok(box.run(["doctor"], { BROWSER_EGO_SPACE: "작업" }).stdout.includes("공간 해석: 작업"))
  })

  test("핸들을 받는 명령은 공간 이름 변수를 보지 않는다", (t) => {
    const { box, fake } = setup(t)
    fake.setRules([{ stdout: egoOut("") }])
    const cases: [string[], string][] = [
      [["url", "42:p1"], "await page.url()"],
      [["close", "42:p1"], "await page.close();"],
      [["nav", "42:p1", "https://example.com"], 'page.goto("https://example.com")'],
      [["js", "42:p1", "document.title"], "document.title"],
    ]
    for (const [args, token] of cases) {
      const done = box.run(args, { BROWSER_EGO_SPACE: "\n" })
      assert.equal(done.code, 0, `${args[0]}: ${done.stderr}`)
      const script = fake.calls().at(-1)!.stdin
      assert.ok(script.includes("taskSpace(42)"), args[0])
      assert.ok(script.includes(token), args[0])
      assert.ok(!script.includes("listTaskSpaces"), args[0])
    }
  })
})
