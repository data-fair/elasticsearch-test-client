// Read-only diagnosis of an Elasticsearch cluster: memory and circuit breakers per node, write and
// search rejections, indices referenced by no alias and, given a pattern, the indices, aliases and
// shards it matches. It never writes to the cluster.
//
//   node check.ts                 # the whole cluster
//   node check.ts <pattern>       # plus the indices whose name contains <pattern>

import es from './es.ts'

const pattern = process.argv[2]

// the letters of _cat/nodes, '-' for a coordinating only node
const roleLetters: Record<string, string> = { master: 'm', data: 'd', data_content: 's', data_hot: 'h', data_warm: 'w', data_cold: 'c', data_frozen: 'f', ingest: 'i', ml: 'l', remote_cluster_client: 'r', transform: 't', voting_only: 'v' }
const shortRoles = (roles: string[] = []) => roles.map(r => roleLetters[r] ?? r).sort().join('') || '-'

const gb = (bytes: number | undefined) => bytes === undefined ? '' : (bytes / 1024 ** 3).toFixed(1) + 'gb'

const section = async (title: string, fn: () => Promise<unknown>) => {
  console.log(`\n=== ${title}`)
  try {
    const res = await fn()
    if (Array.isArray(res)) console.table(res)
    else console.log(typeof res === 'string' ? res : JSON.stringify(res, null, 2))
  } catch (err: any) {
    console.log('ERROR', err.message)
  }
}

await es.connect()

await section('cluster health', async () => {
  const h = await es.client.cluster.health()
  return {
    status: h.status,
    nodes: h.number_of_nodes,
    dataNodes: h.number_of_data_nodes,
    activeShards: h.active_shards,
    relocating: h.relocating_shards,
    initializing: h.initializing_shards,
    unassigned: h.unassigned_shards,
    pendingTasks: h.number_of_pending_tasks
  }
})

// the parent breaker trips on the heap of the node that receives the request: with a small heap, a
// coordinating node refuses any request, however small, once its heap is full
await section('memory, circuit breakers and rejections per node (counters since the node started)', async () => {
  const stats: any = await es.client.nodes.stats({ metric: ['jvm', 'breaker', 'indexing_pressure', 'thread_pool'] })
  return Object.values(stats.nodes)
    .map((n: any) => {
      const otherTripped = Object.entries(n.breakers ?? {})
        .filter(([name, b]: [string, any]) => name !== 'parent' && b.tripped > 0)
        .map(([name, b]: [string, any]) => `${name}:${b.tripped}`)
        .join(' ')
      const pressure = n.indexing_pressure?.memory?.total
      return {
        name: n.name,
        roles: shortRoles(n.roles),
        heapMax: gb(n.jvm?.mem?.heap_max_in_bytes),
        heapUsedPct: n.jvm?.mem?.heap_used_percent,
        oldGcCount: n.jvm?.gc?.collectors?.old?.collection_count,
        oldGcSec: Math.round((n.jvm?.gc?.collectors?.old?.collection_time_in_millis ?? 0) / 1000),
        parentLimit: n.breakers?.parent?.limit_size,
        parentTripped: n.breakers?.parent?.tripped,
        otherTripped,
        coordRejections: pressure?.coordinating_rejections,
        primaryRejections: pressure?.primary_rejections,
        writeRejected: n.thread_pool?.write?.rejected,
        searchRejected: n.thread_pool?.search?.rejected
      }
    })
    .sort((a, b) => a.name.localeCompare(b.name))
})

// an index in use is behind an alias (data-fair datasets always are): one without any alias is a
// reindex in progress, or a leftover of a failed one when it is old
await section('largest indices referenced by no alias', async () => {
  const aliases = await es.client.cat.aliases({ format: 'json' })
  const aliased = new Set(aliases.map(a => a.index))
  const indices = await es.client.cat.indices({ format: 'json', bytes: 'b', h: 'index,health,pri,rep,docs.count,store.size,creation.date.string' })
  const unaliased = indices.filter(i => i.index && !i.index.startsWith('.') && !aliased.has(i.index))
  const total = unaliased.reduce((sum, i) => sum + Number(i['store.size'] ?? 0), 0)
  console.log(`${unaliased.length} indices, ${gb(total)} in all (replicas included)`)
  return unaliased
    .sort((a, b) => Number(b['store.size'] ?? 0) - Number(a['store.size'] ?? 0))
    .slice(0, 30)
    .map(i => ({ index: i.index, health: i.health, pri: i.pri, rep: i.rep, docs: i['docs.count'], store: gb(Number(i['store.size'])), created: i['creation.date.string'] }))
})

if (pattern) {
  const index = `*${pattern}*`
  await section(`indices matching ${index} (a reindex in progress shows here too)`, () =>
    es.client.cat.indices({ index, v: true, h: 'index,health,status,pri,rep,docs.count,pri.store.size,store.size,creation.date.string', s: 'index' }))
  await section(`aliases matching ${index}`, () => es.client.cat.aliases({ name: index, v: true }))
  await section(`shards matching ${index}`, () => es.client.cat.shards({ index, v: true, h: 'index,shard,prirep,state,docs,store,node', s: 'index,shard' }))
  await section(`settings matching ${index} (replicas, refresh)`, async () => {
    const settings: any = await es.client.indices.getSettings({ index, name: ['index.number_of_replicas', 'index.refresh_interval'] })
    return Object.entries(settings).map(([name, s]: [string, any]) => ({ index: name, replicas: s.settings?.index?.number_of_replicas, refresh: s.settings?.index?.refresh_interval ?? 'default' }))
  })
}

await es.client.close()
