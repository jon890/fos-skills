import type { ProtectionQuery, RepoRef } from "./types.ts"

const page = "totalCount pageInfo { hasNextPage endCursor }"
const pr = "number url state headRefName headRefOid headRepository { id nameWithOwner } baseRefName baseRefOid isDraft"

function selection(query: Exclude<ProtectionQuery, { kind: "source" }>): string {
  const args = query.after ? `first:100, after:${JSON.stringify(query.after)}` : "first:100"
  switch (query.kind) {
    case "forks":
      return `forks(${args}) { ${page} nodes { id nameWithOwner visibility } }`
    case "branch":
      return `pullRequests(${args}, headRefName:${JSON.stringify(query.name)}, states:[OPEN,CLOSED,MERGED]) { ${page} nodes { ${pr} } }`
    case "open":
      return `pullRequests(${args}, states:[OPEN]) { ${page} nodes { number url state headRefOid } }`
    case "labels":
      return query.numbers.map((n) => `p${n}:pullRequest(number:${n}) { ${pr} labels(${args}) { ${page} nodes { name } } }`).join(" ")
  }
}

export function protectionArgs(ref: RepoRef, query: ProtectionQuery, cwd: string) {
  const opts = { cwd, cache: false, host: ref.host }
  const args = ["api", "--hostname", ref.host]
  if (query.kind === "source") return { args: [...args, `repos/${ref.slug}`], opts }
  const [owner, name] = ref.slug.split("/")
  const body = `query { viewer { id } repository(owner:${JSON.stringify(owner)}, name:${JSON.stringify(name)}) { id nameWithOwner viewerPermission isFork parent { id } ${selection(query)} } }`
  return { args: [...args, "graphql", "-f", `query=${body}`], opts }
}
