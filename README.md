# Elasticsearch Test Client

Debug image to diagnose an Elasticsearch cluster from inside a Kubernetes cluster: Node.js 24 with the official client [`@elastic/elasticsearch`](https://www.elastic.co/guide/en/elasticsearch/client/javascript-api/current/index.html) (v8, also used against 7.17 clusters), connected with the same nodes, credentials and CA as the applications. The pod stays idle (`index.ts` checks the connection and waits); you run scripts in it with `kubectl exec`.

`es.ts` exports the client (`es.client`, once `await es.connect()` is done) and two write helpers for cluster operations (`drainNode`, `toggleAllocation`).

For the indices of a [data-fair](https://github.com/data-fair/data-fair) instance, its admin page `/admin/elasticsearch` already shows the cluster and nodes health (heap, breakers, rejections, GC), and `GET /api/v1/datasets/<id>/_diagnose` the indices of one dataset. This client is for what goes beyond them.

## Environment variables

| Variable | Description |
|----------|-------------|
| `ES_HOST` | Single ES host (e.g. `localhost:9200`, `http://` is added when missing) |
| `ES_NODES` | JSON array of ES nodes (wins over `ES_HOST`) |
| `ES_AUTH` | JSON object with `username` and `password` |
| `ES_OPTIONS` | JSON object with additional client options |
| `ES_CA` | CA certificate (PEM string) |

## Deployment

A Deployment of `ghcr.io/data-fair/elasticsearch-test-client:main`, with `ES_NODES`, `ES_AUTH` and `ES_CA` read from the secrets the applications use:

```yaml
apiVersion: apps/v1
kind: Deployment
metadata:
  name: elasticsearch-test-client
spec:
  replicas: 1
  selector:
    matchLabels:
      app: elasticsearch-test-client
  template:
    metadata:
      labels:
        app: elasticsearch-test-client
    spec:
      containers:
        - name: debug
          image: ghcr.io/data-fair/elasticsearch-test-client:main
          imagePullPolicy: Always
          env:
            - name: ES_NODES
              value: '["https://es-node-1:9200","https://es-node-2:9200"]'
            - name: ES_AUTH
              valueFrom:
                secretKeyRef: { name: elasticsearch-auth, key: json }
            - name: ES_CA
              valueFrom:
                secretKeyRef: { name: elasticsearch-ca, key: ca.pem }
```

Every push to `main` builds the image; restart the Deployment (or let an image updater do it) to get it.

## Running scripts

Three ways. Imports resolve from the image's working directory, `/app`, where `es.ts` lives.

**A prepared script, sent on stdin** (best for anything longer than a line, or written ahead by someone else):

```bash
kubectl exec -i deploy/elasticsearch-test-client -- node --input-type=module - < nodes.mjs
```

```js
// nodes.mjs
import es from './es.ts'
await es.connect()
console.table(await es.client.cat.nodes({ h: 'name,node.role,heap.percent,heap.max,disk.used_percent', s: 'name', format: 'json' }))
```

**A one-liner:**

```bash
kubectl exec deploy/elasticsearch-test-client -- node --input-type=module -e "import es from './es.ts'; await es.connect(); console.log(await es.client.cluster.health())"
```

**The REPL:**

```bash
kubectl exec -it deploy/elasticsearch-test-client -- node
```

```js
const { default: es, drainNode, toggleAllocation } = require('./es.ts')
await es.connect()
await es.client.cluster.health()
```

Tips:

- `es.connect()` prints a line (`Elasticsearch cluster is reachable`) before your output.
- Node prints nested objects as `[Object]` past 2 levels: use `console.log(JSON.stringify(x, null, 1))`, or `console.table` for a list of flat rows. With `cat.*` APIs, pass `format: 'json'` to get rows.
- A long request (snapshot deletion, large `_delete_by_query`) can exceed the client timeout while it goes on in the cluster: pass `{ requestTimeout: '30m' }` as the second argument.
- An API the client does not wrap, or wraps for another ES version: `await es.client.transport.request({ method: 'GET', path: '/_cat/shards', querystring: { format: 'json' } })`.

## Recipes

All read-only. Each one is a whole script for the stdin mode.

**Heap, circuit breakers, GC and write rejections per node.** A heap that stays high with a growing old GC count is too small for its load. A tripped `parent` breaker refuses requests with a 429 `circuit_breaking_exception`. `requestMb` is the memory booked by the searches and aggregations the node is computing or merging (on a coordinating node: the reduce phase).

```js
import es from './es.ts'
await es.connect()
const { nodes } = await es.client.nodes.stats({ metric: ['breaker', 'jvm', 'indexing_pressure'] })
console.table(Object.values(nodes).map((n) => ({
  name: n.name,
  heapPercent: n.jvm.mem.heap_used_percent,
  parentPercent: Math.round(100 * n.breakers.parent.estimated_size_in_bytes / n.breakers.parent.limit_size_in_bytes),
  parentTripped: n.breakers.parent.tripped,
  requestMb: Math.round(n.breakers.request.estimated_size_in_bytes / 1e6),
  inFlightMb: Math.round(n.breakers.inflight_requests.estimated_size_in_bytes / 1e6),
  oldGcCount: n.jvm.gc.collectors.old.collection_count,
  oldGcSeconds: Math.round(n.jvm.gc.collectors.old.collection_time_in_millis / 1000),
  writeRejections: (n.indexing_pressure?.memory?.total?.coordinating_rejections ?? 0) + (n.indexing_pressure?.memory?.total?.primary_rejections ?? 0)
})).sort((a, b) => a.name.localeCompare(b.name)))
```

The counters (`tripped`, GC, rejections) are cumulative since the node started: run the script twice a few minutes apart to see what moves.

**Search and write thread pools** (`rejected` grows when a queue is full):

```js
import es from './es.ts'
await es.connect()
console.table(await es.client.cat.threadPool({ thread_pool_patterns: 'search,write', h: 'node_name,name,active,queue,rejected', s: 'node_name,name', format: 'json' }))
```

**The searches running now**, longest first, with the node that coordinates them:

```js
import es from './es.ts'
await es.connect()
const { nodes } = await es.client.tasks.list({ actions: 'indices:data/read/search', detailed: true })
const tasks = Object.values(nodes).flatMap((n) => Object.values(n.tasks).map((t) => ({ node: n.name, seconds: Math.round(t.running_time_in_nanos / 1e9), description: t.description?.slice(0, 300) })))
for (const t of tasks.sort((a, b) => b.seconds - a.seconds).slice(0, 20)) console.log(JSON.stringify(t))
```

**Unassigned or moving shards**, and why the first unassigned one is not allocated:

```js
import es from './es.ts'
await es.connect()
const health = await es.client.cluster.health()
console.log(health.status, 'unassigned:', health.unassigned_shards, 'relocating:', health.relocating_shards)
const shards = await es.client.cat.shards({ h: 'index,shard,prirep,state,node,unassigned.reason', format: 'json' })
console.table(shards.filter((s) => s.state !== 'STARTED'))
// allocationExplain errors when every shard is assigned
if (health.unassigned_shards) console.log(JSON.stringify(await es.client.cluster.allocationExplain(), null, 1))
```

**The indices and aliases of a data-fair dataset.** data-fair names an index `<prefix>-<datasetId>-<12 hex>[-<timestamp>]`, its alias `<prefix>-<datasetId>`, and the alias of a draft `<prefix>_draft-<datasetId>` (`<prefix>` is the instance's `indicesPrefix`). The pattern also matches the datasets whose id starts with `<datasetId>-`:

```js
import es from './es.ts'
await es.connect()
const prefix = 'dataset-production' // the indicesPrefix of the data-fair instance
const datasetId = 'my-dataset'
console.table(await es.client.cat.indices({ index: `${prefix}-${datasetId}-*`, h: 'index,health,pri,rep,docs.count,store.size,creation.date.string', format: 'json' }))
console.log(JSON.stringify(await es.client.indices.getAlias({ index: `${prefix}-${datasetId}-*` }), null, 1))
```

**Dangling indices** (folders of indices deleted while a node was away, never cleaned up in 7.x):

```js
import es from './es.ts'
await es.connect()
console.log(JSON.stringify((await es.client.danglingIndices.listDanglingIndices()).dangling_indices, null, 1))
```

## Write operations

These change the cluster: run them only as part of a planned operation.

- `await drainNode('<node name>')`: excludes the node from shard allocation, so that its shards move away before it is removed.
- `await toggleAllocation('primaries')` before restarting a node during an upgrade, `await toggleAllocation('on')` once it is back.
- Deleting a dangling index: `await es.client.danglingIndices.deleteDanglingIndex({ index_uuid, accept_data_loss: true })`.

## Local development

```bash
npm ci
ES_HOST=localhost:9200 node index.ts                              # the idle client, as in the image
ES_HOST=localhost:9200 node --input-type=module - < script.mjs   # a script
```
