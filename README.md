# Elasticsearch Test Client

Debug Docker image for testing Elasticsearch connectivity from a Kubernetes pod.

## Environment Variables

| Variable | Description |
|----------|-------------|
| `ES_HOST` | Single ES host (e.g., `localhost:9200`) |
| `ES_NODES` | JSON array of ES nodes |
| `ES_AUTH` | JSON object with `username` and `password` |
| `ES_OPTIONS` | JSON object with additional client options |
| `ES_CA` | CA certificate string |

## Usage

```bash
# Build
docker build -t es-test-client .

# Run
docker run -it -e ES_HOST=localhost:9200 es-test-client
```

## Kubernetes

```yaml
apiVersion: v1
kind: Pod
metadata:
  name: es-test-client
spec:
  containers:
  - name: es-test-client
    image: es-test-client
    env:
    - name: ES_HOST
      value: "elasticsearch:9200"
  restartPolicy: Never
```

## Diagnosis

`check.ts` prints a read-only diagnosis of the cluster: health, heap, old GC, circuit breakers and
write/search rejections per node, and the largest indices referenced by no alias (a reindex in
progress, or the leftover of a failed one). Given a pattern, it adds the indices, aliases, shards and
settings (replicas, refresh) of the indices whose name contains it. It never writes to the cluster.

```bash
kubectl exec deploy/elasticsearch-test-client -- node check.ts
kubectl exec deploy/elasticsearch-test-client -- node check.ts <pattern>
```

A parent breaker that trips on a node with a small heap while the others stay far from their limit
points to that node's heap size, not to the size of the refused requests.

## Connect to Pod

```bash
kubectl exec -it es-test-client -- sh
# Then run node scripts using the es client:
node --loader ts-node/esm -e "import { esClient } from './es.js'; await esClient.connect(); console.log(await esClient.client.cat.indices())"
```
