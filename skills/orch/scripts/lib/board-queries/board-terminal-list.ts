export type BoardTerminal = { host: string; handle: string; lastOutputAt: number | null }

export async function readBoardTerminals(workers: readonly { host?: string; terminal: string }[], run: (argv: string[]) => Promise<string>): Promise<BoardTerminal[]> {
  const hosts = new Map<string, Set<string>>()
  for (const { host, terminal } of workers) {
    if (!host || !terminal) continue
    if (!hosts.has(host)) hosts.set(host, new Set())
    hosts.get(host)?.add(terminal)
  }
  const results = await Promise.allSettled(
    [...hosts].map(async ([host, handles]) => {
      const data = JSON.parse(await run(['orca', 'terminal', 'list', '--environment', host, '--limit', '10000', '--json']))
      if (data?.ok !== true || !Array.isArray(data.result?.terminals)) throw new Error('터미널 목록을 읽지 못했어요')
      const terminals: BoardTerminal[] = []
      for (const row of data.result.terminals) {
        if (row?.executionHostId !== host || row.connected !== true || row.orphaned !== false || !handles.has(row.handle)) continue
        const at = row.lastOutputAt
        terminals.push({ host, handle: row.handle, lastOutputAt: Number.isSafeInteger(at) && at > 0 ? at : null })
      }
      return terminals
    }),
  )
  return results.flatMap((result) => (result.status === 'fulfilled' ? result.value : []))
}
