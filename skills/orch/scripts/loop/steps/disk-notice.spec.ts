// 디스크 알림은 주입한 여유, 시각, 전송, 잠금으로 본다. 루프 프로세스는 띄우지 않는다.
import assert from "node:assert/strict"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, test } from "node:test"
import { ConfigError } from "../../core/config.ts"
import { DIGEST_KINDS } from "../../lib/coordinator/notice-digest.ts"
import { LockTimeout } from "../../../../../modules/file-lock.ts"
import { notifyDiskLow, runDiskNotice, type DiskNoticeDeps, type DiskNoticeIo } from "./disk-notice.ts"

import { readDiskNotice } from "../disk-reclaim.ts"

const DAY_MS = 24 * 60 * 60 * 1000
const GIB = 1024 ** 3
const NOW = 1_800_000_000_000
const TEXT = "홈 폴더 디스크 여유 10GB → 10GB (기준 50GB). 회수 완료. machine-cleanup 을 돌린다."

const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

type Sent = { kind: string; pr: null; text: string; run: string; repo: string }

function scene(over: Partial<DiskNoticeDeps> = {}) {
  const sent: Sent[] = []
  const writes: number[] = []
  const lines: string[] = []
  const deps: DiskNoticeDeps = {
    freeBytes: () => 10 * GIB,
    thresholdGb: 50,
    nowMs: NOW,
    readNotice: () => null,
    writeNotice: (notice) => writes.push(notice.sent_at!),
    reclaim: (_, freeBytes) => ({ kind: "result", beforeBytes: freeBytes, result: { outcome: "done", detail: "회수 완료" } }),
    primary: "run-1",
    repo: "repo-a",
    sendNotice: (kind, pr, text, run, repo) => sent.push({ kind, pr, text, run, repo }),
    log: (line) => lines.push(line),
    ...over,
  }
  return { sent, writes, lines, deps }
}

test("기준 아래의 첫 호출은 주 Run 에 DISK-LOW 를 보내고 시각을 남긴다", () => {
  const { sent, writes, deps } = scene()
  const result = notifyDiskLow(deps)
  assert.equal(result.sent, true)
  assert.deepEqual(sent, [{ kind: "DISK-LOW", pr: null, text: TEXT, run: "run-1", repo: "repo-a" }])
  assert.deepEqual(writes, [NOW])
})

test("마지막 알림 후 24시간이 지나기 전에는 저장소가 달라도 다시 보내지 않는다", () => {
  const { sent, writes, deps } = scene({
    readNotice: () => ({ sent_at: NOW - DAY_MS + 1 }),
    repo: "repo-b",
    reclaim: () => assert.fail("회수하면 안 된다"),
  })
  const result = notifyDiskLow(deps)
  assert.equal(result.sent, false)
  assert.deepEqual(sent, [])
  assert.deepEqual(writes, [])
})

test("마지막 알림 후 딱 24시간이 지났으면 다시 보내고 시각을 갱신한다", () => {
  const { sent, writes, deps } = scene({
    readNotice: () => ({ sent_at: NOW - DAY_MS }),
  })
  const result = notifyDiskLow(deps)
  assert.equal(result.sent, true)
  assert.equal(sent.length, 1)
  assert.deepEqual(writes, [NOW])
})

test("여유가 기준 이상이면 알림도 시각 기록도 하지 않는다", () => {
  const { sent, writes, deps } = scene({ freeBytes: () => 50 * GIB, reclaim: () => assert.fail("회수하면 안 된다") })
  const result = notifyDiskLow(deps)
  assert.equal(result.sent, false)
  assert.deepEqual(sent, [])
  assert.deepEqual(writes, [])
})

test("기준이 0 이면 여유가 0 이어도 알림을 보내지 않는다", () => {
  const { sent, writes, deps } = scene({ thresholdGb: 0, freeBytes: () => assert.fail("여유를 재면 안 된다"), reclaim: () => assert.fail("회수하면 안 된다") })
  const result = notifyDiskLow(deps)
  assert.equal(result.sent, false)
  assert.deepEqual(sent, [])
  assert.deepEqual(writes, [])
})

test("주 Run 이 없으면 시각을 남기지 않고 건너뜀을 로그에 남긴다", () => {
  const { sent, writes, lines, deps } = scene({ primary: null })
  const result = notifyDiskLow(deps)
  assert.equal(result.sent, false)
  assert.deepEqual(sent, [])
  assert.deepEqual(writes, [])
  assert.deepEqual(lines, ["DISK-NOTICE-SKIP no-run"])
})

test("전송이 실패하면 시각을 남기지 않고 실패 로그만 남긴다", () => {
  const { writes, lines, deps } = scene({
    sendNotice: () => {
      throw new Error("전송 실패")
    },
  })
  const result = notifyDiskLow(deps)
  assert.equal(result.sent, false)
  assert.deepEqual(writes, [])
  assert.match(lines[0], /DISK-NOTICE-FAIL/)
})

test("잠금을 못 잡으면 알림을 보내지 않는다", () => {
  const sent: string[] = []
  const lines: string[] = []
  const io: DiskNoticeIo = {
    reclaim: () => assert.fail("회수하면 안 된다"),
    thresholdGb: () => 50,
    lock: () => {
      throw new LockTimeout("busy")
    },
    freeBytes: () => 0,
    nowMs: () => NOW,
    readNotice: () => null,
    writeNotice: () => {
      throw new Error("쓰면 안 된다")
    },
    primary: "run-1",
    repo: "repo-a",
    sendNotice: () => {
      sent.push("sent")
    },
    log: (line) => lines.push(line),
  }
  runDiskNotice(io)
  assert.deepEqual(sent, [])
  assert.deepEqual(lines, ["DISK-NOTICE-SKIP lock"])
})

test("디스크가 가득 차 잠금 파일을 만들지 못하면 알림을 건너뛰고 예외를 던지지 않는다", () => {
  const sent: string[] = []
  const lines: string[] = []
  const io: DiskNoticeIo = {
    reclaim: () => assert.fail("회수하면 안 된다"),
    thresholdGb: () => 50,
    lock: () => {
      const error = new Error("no space") as NodeJS.ErrnoException
      error.code = "ENOSPC"
      throw error
    },
    freeBytes: () => 0,
    nowMs: () => NOW,
    readNotice: () => null,
    writeNotice: () => {
      throw new Error("쓰면 안 된다")
    },
    primary: "run-1",
    repo: "repo-a",
    sendNotice: () => {
      sent.push("sent")
    },
    log: (line) => lines.push(line),
  }
  runDiskNotice(io)
  assert.deepEqual(sent, [])
  assert.deepEqual(lines, ["DISK-NOTICE-SKIP lock"])
})

test("잠금이 파일 오류가 아닌 예외면 그대로 다시 던진다", () => {
  const io: DiskNoticeIo = {
    reclaim: () => assert.fail("회수하면 안 된다"),
    thresholdGb: () => 50,
    lock: () => {
      throw new Error("잠금 버그")
    },
    freeBytes: () => 0,
    nowMs: () => NOW,
    readNotice: () => null,
    writeNotice: () => {},
    primary: "run-1",
    repo: "repo-a",
    sendNotice: () => {},
    log: () => {},
  }
  assert.throws(() => runDiskNotice(io), /잠금 버그/)
})

test("알림을 보낸 뒤 시각을 쓰지 못하면 실패 로그만 남기고 예외를 던지지 않는다", () => {
  const { sent, writes, lines, deps } = scene({
    writeNotice: () => {
      const error = new Error("no space") as NodeJS.ErrnoException
      error.code = "ENOSPC"
      throw error
    },
  })
  const result = notifyDiskLow(deps)
  assert.equal(result.sent, true)
  assert.equal(sent.length, 1)
  assert.deepEqual(writes, [])
  assert.match(lines[0], /DISK-NOTICE-FAIL write/)
})

test("머신 폴더가 파일이면 잠금 실패로 알림을 건너뛰고 예외를 던지지 않는다", () => {
  const sent: string[] = []
  const lines: string[] = []
  const io: DiskNoticeIo = {
    reclaim: () => assert.fail("회수하면 안 된다"),
    thresholdGb: () => 50,
    lock: () => {
      const error = new Error("not a directory") as NodeJS.ErrnoException
      error.code = "ENOTDIR"
      throw error
    },
    freeBytes: () => 0,
    nowMs: () => NOW,
    readNotice: () => null,
    writeNotice: () => {
      throw new Error("쓰면 안 된다")
    },
    primary: "run-1",
    repo: "repo-a",
    sendNotice: () => {
      sent.push("sent")
    },
    log: (line) => lines.push(line),
  }
  runDiskNotice(io)
  assert.deepEqual(sent, [])
  assert.deepEqual(lines, ["DISK-NOTICE-SKIP lock"])
})

test("디스크를 읽지 못하면 알림을 보내지 않고 읽기 실패를 남긴다", () => {
  const { sent, writes, lines, deps } = scene({
    freeBytes: () => {
      throw new Error("statfs 실패")
    },
  })
  const result = notifyDiskLow(deps)
  assert.equal(result.sent, false)
  assert.deepEqual(sent, [])
  assert.deepEqual(writes, [])
  assert.match(lines[0], /DISK-NOTICE-SKIP statfs/)
})

test("머신 설정 절이 틀리면 알림을 보내지 않고 설정 건너뜀을 남긴다", () => {
  const sent: string[] = []
  const lines: string[] = []
  const io: DiskNoticeIo = {
    reclaim: () => assert.fail("회수하면 안 된다"),
    thresholdGb: () => {
      throw new ConfigError("절이 틀렸다")
    },
    lock: () => {
      throw new Error("잠그면 안 된다")
    },
    freeBytes: () => 0,
    nowMs: () => NOW,
    readNotice: () => null,
    writeNotice: () => {
      throw new Error("쓰면 안 된다")
    },
    primary: "run-1",
    repo: "repo-a",
    sendNotice: () => {
      sent.push("sent")
    },
    log: (line) => lines.push(line),
  }
  runDiskNotice(io)
  assert.deepEqual(sent, [])
  assert.match(lines[0], /DISK-NOTICE-SKIP config/)
})

test("DISK-LOW 는 모아 보내는 종류가 아니다", () => {
  assert.equal(DIGEST_KINDS.has("DISK-LOW"), false)
})

test("배경 회수가 진행 중이면 알림을 보내거나 보낸 시각을 기록하지 않는다", () => {
  const { sent, writes, deps } = scene({ reclaim: () => ({ kind: "pending" }) })
  assert.deepEqual(notifyDiskLow(deps), { sent: false })
  assert.deepEqual(sent, [])
  assert.deepEqual(writes, [])
})

test("뒤 틱에서 기준을 충족하면 회수 전후 여유를 모음에 한 줄로 보낸다", () => {
  const { sent, writes, deps } = scene({
    readNotice: () => ({ reclaim: { id: "job", pid: 42, started_at: NOW - 1000, before_bytes: 10 * GIB } }),
    freeBytes: () => 60 * GIB,
    reclaim: () => ({ kind: "result", beforeBytes: 10 * GIB, result: { outcome: "done", detail: "회수 완료" } }),
  })
  assert.deepEqual(notifyDiskLow(deps), { sent: true })
  assert.deepEqual(
    sent.map(({ kind, text }) => [kind, text]),
    [["DISK-RECOVERED", "홈 폴더 디스크 여유 10GB → 60GB. 기준 50GB를 충족했다."]],
  )
  assert.ok(DIGEST_KINDS.has("DISK-RECOVERED"))
  assert.deepEqual(writes, [NOW])
})

for (const [scenario, outcome, detail] of [
  ["회수할 런타임이 없으면", "no-runtime", "회수할 런타임이 없다"],
  ["런타임 회수에 실패하면", "failed", "회수 실패"],
  ["회수 시간 상한을 넘기면", "timeout", "회수 시간 상한을 넘겼다"],
  ["최근에 회수해 건너뛰면", "failed", "마지막 회수 뒤 6시간이 지나지 않았다"],
] as const) {
  test(`${scenario} 이유를 담은 DISK-LOW 를 보낸다`, () => {
    const { sent, writes, deps } = scene({ reclaim: () => ({ kind: "result", beforeBytes: 10 * GIB, result: { outcome, detail } }) })
    notifyDiskLow(deps)
    assert.equal(sent[0]?.kind, "DISK-LOW")
    assert.ok(sent[0]?.text.includes(detail))
    assert.deepEqual(writes, [NOW])
  })
}

test("회수를 등록하지 못해도 실패 이유를 담아 DISK-LOW 를 보낸다", () => {
  const { sent, lines, deps } = scene({
    reclaim: () => {
      throw new Error("공간 부족")
    },
  })
  notifyDiskLow(deps)
  assert.equal(sent[0]?.kind, "DISK-LOW")
  assert.match(sent[0].text, /회수를 시작하거나 결과를 기록하지 못했다/)
  assert.match(lines[0], /공간 부족/)
})

test("없는 파일과 깨진 JSON 은 시각이 없는 것으로 보아 알림을 보낸다", () => {
  const root = mkdtempSync(join(tmpdir(), "disk-notice-"))
  roots.push(root)
  const missing = join(root, "disk-notice.json")
  const broken = join(root, "broken.json")
  writeFileSync(broken, "{")
  assert.equal(readDiskNotice(missing), null)
  assert.equal(readDiskNotice(broken), null)
  const { sent, deps } = scene({ readNotice: () => readDiskNotice(broken) })
  const result = notifyDiskLow(deps)
  assert.equal(result.sent, true)
  assert.equal(sent.length, 1)
})
