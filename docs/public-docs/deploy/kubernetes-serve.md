# Serve your own agent on Kubernetes
<!-- page: type=how-to status=ready backed-by=examples/docs/deploy/kubernetes-serve -->

Build a packaged agent image with `omega deploy build` and run it as a single-replica Kubernetes Deployment backed by a PersistentVolumeClaim.

## Before you start

- A built checkout (`pnpm install && pnpm build`), Docker, `kind`, and `kubectl`.
- Commands below run from the repository root; `omega` means `node packages/cli/dist/index.js`.
- The `support-bot` sample (`examples/docs/deploy/omega-deploy/support-bot`) uses the keyless `echo` model, so no external API key is needed.
- Read [Run the built image on your own runtime](run-the-image.md) for the container contract. For multi-replica lease coordination, see [Deploy on Kubernetes](kubernetes.md).

## Steps

<!-- steps -->
### 1. Build the support-bot image

Build the sample project into an explicit versioned image tag. Never use `:latest`.

<!-- verified-by: examples/docs/deploy/kubernetes-serve/prove-kind-serve.docker.test.ts -->
```bash
omega deploy build --project examples/docs/deploy/omega-deploy/support-bot --tag support-bot:1.0
```

### 2. Generate the omega serve bearer token

Create an owner-only bearer token file (`0600`) and capture its `sha256:` digest. Clients send the file's bearer token; the pod receives only the digest.

<!-- verified-by: examples/docs/deploy/kubernetes-serve/prove-kind-serve.docker.test.ts -->
```bash
TOKEN_DIGEST=$(omega serve token --file .omega/serve/token)
```

### 3. Load the image into kind

Create a local `kind` cluster if you do not have one, then side-load the image into the cluster nodes.

<!-- verified-by: examples/docs/deploy/kubernetes-serve/prove-kind-serve.docker.test.ts -->
```bash
kind create cluster --name omega-serve
kind load docker-image support-bot:1.0 --name omega-serve
```

### 4. Create the omega-serve Secret

Create the `omega-serve` namespace and store `$TOKEN_DIGEST` in Secret `omega-serve` under key `digest`.

<!-- verified-by: examples/docs/deploy/kubernetes-serve/prove-kind-serve.docker.test.ts -->
```bash
kubectl apply -f examples/docs/deploy/kubernetes-serve/00-namespace.yaml
kubectl -n omega-serve create secret generic omega-serve \
  --from-literal=digest="$TOKEN_DIGEST"
```

When deploying from a container registry instead of `kind load`, push the image and pin `image:` by its immutable `@sha256:` manifest digest.

### 5. Apply the PVC, Deployment, and Service

Apply `examples/docs/deploy/kubernetes-serve/` to create the `ReadWriteOnce` PVC, the single-replica `Recreate` Deployment (`imagePullPolicy: IfNotPresent`, `fsGroup: 1000`, `/health` probes), and the port `8080` Service.

<!-- verified-by: examples/docs/deploy/kubernetes-serve/prove-kind-serve.docker.test.ts -->
```bash
kubectl apply -f examples/docs/deploy/kubernetes-serve/
kubectl -n omega-serve rollout status deployment/omega
```

| File | Resource | Key settings |
| --- | --- | --- |
| `00-namespace.yaml` | Namespace `omega-serve` | Isolates every object in one namespace |
| `10-pvc.yaml` | PVC `omega-data` | `ReadWriteOnce`, `1Gi` for `/data/studio.sqlite` |
| `20-deployment.yaml` | Deployment `omega` | `replicas: 1`, `Recreate`, `IfNotPresent`, `fsGroup: 1000`, `/health` probes |
| `30-service.yaml` | Service `omega-serve` | ClusterIP on port `8080` to `targetPort: 8080` |

<!-- include: examples/docs/deploy/kubernetes-serve/20-deployment.yaml -->
```yaml
apiVersion: apps/v1
kind: Deployment
metadata:
  name: omega
  namespace: omega-serve
  labels:
    app: omega
    app.kubernetes.io/name: omega-serve
    app.kubernetes.io/part-of: omega-serve
spec:
  replicas: 1
  strategy:
    type: Recreate
  selector:
    matchLabels:
      app: omega
  template:
    metadata:
      labels:
        app: omega
        app.kubernetes.io/name: omega-serve
    spec:
      terminationGracePeriodSeconds: 30
      securityContext:
        runAsUser: 1000
        runAsGroup: 1000
        fsGroup: 1000
      containers:
        - name: omega
          # Built with `omega deploy build --tag support-bot:1.0` and loaded via `kind load docker-image`.
          # Pin an explicit version tag or @sha256: digest; avoid mutable tags.
          image: support-bot:1.0
          imagePullPolicy: IfNotPresent
          ports:
            - name: http
              containerPort: 8080
          env:
            - name: OMEGA_SERVE_TOKEN
              valueFrom:
                secretKeyRef:
                  name: omega-serve
                  key: digest
          volumeMounts:
            - name: data
              mountPath: /data
          readinessProbe:
            httpGet:
              path: /health
              port: 8080
            initialDelaySeconds: 2
            periodSeconds: 5
          livenessProbe:
            httpGet:
              path: /health
              port: 8080
            initialDelaySeconds: 15
            periodSeconds: 10
      volumes:
        - name: data
          persistentVolumeClaim:
            claimName: omega-data
```
<!-- /steps -->

## Check that it works

### 6. Port-forward and verify the endpoints

Forward port `8080` from `svc/omega-serve` to localhost and check health, token enforcement, and a synchronous run.

<!-- verified-by: examples/docs/deploy/kubernetes-serve/prove-kind-serve.docker.test.ts -->
```bash
kubectl -n omega-serve port-forward svc/omega-serve 8080:8080 &
PF_PID=$!
trap "kill $PF_PID" EXIT

curl --fail http://127.0.0.1:8080/health

# Without a token: 401
curl -s -o /dev/null -w "%{http_code}\n" http://127.0.0.1:8080/studio/v1/entries

# With the bearer token: 200
{ printf 'Authorization: Bearer '; cat .omega/serve/token; } |
  curl --fail --header @- http://127.0.0.1:8080/studio/v1/entries

# Start a synchronous run on the support entry: 200
{ printf 'Authorization: Bearer '; cat .omega/serve/token; } |
  curl --fail --header @- -H 'Content-Type: application/json' \
  -d '{"entry":"support","input":"hello"}' \
  http://127.0.0.1:8080/studio/v1/runs
```

Run the static manifest contract test without a cluster, or run the full ephemeral `kind` prover end to end:

<!-- verified-by: examples/docs/deploy/kubernetes-serve/check-manifests.test.ts -->
```bash
node --import tsx --import ./examples/docs/_shared/preload.ts \
  --test examples/docs/deploy/kubernetes-serve/check-manifests.test.ts
```

<!-- verified-by: examples/docs/deploy/kubernetes-serve/prove-kind-serve.docker.test.ts -->
```bash
node --import tsx examples/docs/deploy/kubernetes-serve/prove-kind-serve.ts
```

<details><summary>Source</summary>

- Container contract constants: `packages/agent-server/src/deploy/dockerfile.ts:46-49` and `packages/agent-server/src/serve/token.ts:17`.
- Sample project: `examples/docs/deploy/omega-deploy/support-bot/omega.studio.json:1-6` and `examples/docs/deploy/omega-deploy/support-bot/agent.ts:1-10`.
- Deployment and Service manifests: `examples/docs/deploy/kubernetes-serve/20-deployment.yaml:1-61` and `examples/docs/deploy/kubernetes-serve/30-service.yaml:1-16`.
- Live prover and CI workflow: `examples/docs/deploy/kubernetes-serve/prove-kind-serve.ts:1-25` and `.github/workflows/kind-serve.yml:1-69`.

</details>

## If something goes wrong

| What you see | Why | Do this |
| --- | --- | --- |
| ErrImageNeverPull or ImagePullBackOff | The `kind` node lacks `support-bot:1.0` | Run `kind load docker-image support-bot:1.0 --name omega-serve` |
| CreateContainerConfigError | Secret `omega-serve` is missing in `omega-serve` | Create Secret `omega-serve` with key `digest` holding `$TOKEN_DIGEST` |
| `401 Unauthorized` on `/studio/v1/entries` | Caller sent `$TOKEN_DIGEST` instead of `.omega/serve/token` | Send the raw token from `.omega/serve/token` as `Authorization: Bearer` |
| Pod fails opening `/data/studio.sqlite` | Volume lacks write permissions for UID/GID `1000` | Keep `fsGroup: 1000` on a block-backed storage class |

## Related

<!-- cards -->
- [Run the built image on your own runtime](run-the-image.md): build and run the same image on Docker.
- [Adapt the server image to Kubernetes, ECS and VMs](run-the-image-runtimes.md): reference snippets for Kubernetes, ECS, and systemd.
- [Deploy on Kubernetes](kubernetes.md): multi-replica lease coordination with Postgres.
- [Start and cancel runs over HTTP](run-api.md): `/studio/v1/runs` request fields and responses.
<!-- /cards -->
