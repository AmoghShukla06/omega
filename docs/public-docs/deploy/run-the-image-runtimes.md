# Adapt the server image to Kubernetes, ECS and VMs
<!-- page: type=reference status=ready backed-by=examples/docs/deploy/run-the-image -->

This page holds Kubernetes, ECS and VM deployment manifests and notes for [Run the image omega deploy build makes on your own runtime](run-the-image.md).

## Adapt to your runtime

`omega deploy build` builds for the CPU architecture Docker targets, normally the build host's. Check the result with `docker image inspect --format '{{.Architecture}}' support-bot:1.0` and run the image on nodes of that architecture.

The image is built `FROM` the runtime image `omega-serve-runtime:local`, which `omega deploy build` builds on the build host from the omega that is running when it is missing. No runtime image is published. To build somewhere else, write the Dockerfile with [`omega deploy dockerfile`](../reference/cli/deploy.md#omega-deploy-dockerfile): for a Node 22 Debian project it builds `FROM` `--runtime-image`, else the image `OMEGA_RUNTIME_IMAGE` names, else `omega-serve-runtime:local`, so build it on a host that has that image.

When the runtime image is missing, pnpm may fetch packages (only from a source checkout, with `--prefer-offline`) and Docker fetches the base image `node:22-bookworm-slim` if the host lacks it; the Dockerfile has no package-install step. [Each step](../reference/cli/deploy.md#what-building-the-runtime-image-does-with-the-network) is listed on the `omega deploy` page.

<details><summary>Source</summary>

- `packages/agent-server/src/deploy/runtime-source.ts:105`: the `pnpm deploy` arguments.
- `packages/agent-server/src/deploy/runtime-image.ts:104-105`: the `docker build` arguments.
- `packages/agent-server/src/deploy/dockerfile.ts:45`, `packages/agent-server/src/deploy/dockerfile.ts:125-152`: the base image and the Dockerfile's instructions.

</details>

### Kubernetes

For the complete `kind` and `kubectl` walkthrough using the checked manifests in `examples/docs/deploy/kubernetes-serve/`, see [Serve your own agent on Kubernetes](kubernetes-serve.md).

Push the image to your registry and replace the image reference. Create Secret `omega-serve` with key `digest` containing `TOKEN_DIGEST`. Choose a persistent block-backed storage class; ensure its permissions support `fsGroup`. `Recreate` prevents overlapping replicas during updates.

<!-- verified-by: examples/docs/deploy/run-the-image/run.docker.test.ts -->
```yaml
apiVersion: v1
kind: PersistentVolumeClaim
metadata:
  name: omega-data
spec:
  accessModes: [ReadWriteOnce]
  resources:
    requests:
      storage: 1Gi
---
apiVersion: apps/v1
kind: Deployment
metadata:
  name: omega
spec:
  replicas: 1
  strategy:
    type: Recreate
  selector:
    matchLabels: {app: omega}
  template:
    metadata:
      labels: {app: omega}
    spec:
      terminationGracePeriodSeconds: 30
      securityContext:
        runAsUser: 1000
        runAsGroup: 1000
        fsGroup: 1000
      containers:
        - name: omega
          image: registry.example.com/team/support-bot:1.0
          ports:
            - containerPort: 8080
          env:
            - name: OMEGA_SERVE_TOKEN
              valueFrom:
                secretKeyRef: {name: omega-serve, key: digest}
          volumeMounts:
            - {name: data, mountPath: /data}
          readinessProbe:
            httpGet: {path: /health, port: 8080}
          livenessProbe:
            httpGet: {path: /health, port: 8080}
            initialDelaySeconds: 30
      volumes:
        - name: data
          persistentVolumeClaim: {claimName: omega-data}
```

### ECS

This CloudFormation task-definition fragment shows EFS mounting and Secrets Manager injection, **not a qualified SQLite deployment**: [SQLite WAL does not support network filesystems](https://sqlite.org/wal.html). Prefer ECS on EC2 with host-local persistent storage for this store. Do not treat EFS persistence alone as database compatibility.

Replace placeholders; set `CpuArchitecture` to the image's architecture (`ARM64` for `arm64`, `X86_64` for `amd64`). The execution role needs image-pull and secret-read permissions. The secret holds only the digest. The EFS access point must provide UID/GID 1000 and a writable root; provision mount targets/network access separately. Keep one task and stop the old writer before starting its replacement.

<!-- verified-by: examples/docs/deploy/run-the-image/run.docker.test.ts -->
```yaml
Resources:
  OmegaTask:
    Type: AWS::ECS::TaskDefinition
    Properties:
      RequiresCompatibilities: [FARGATE]
      NetworkMode: awsvpc
      Cpu: "512"
      Memory: "1024"
      RuntimePlatform:
        CpuArchitecture: X86_64
        OperatingSystemFamily: LINUX
      ExecutionRoleArn: arn:aws:iam::123456789012:role/replace-execution-role
      ContainerDefinitions:
        - Name: omega
          Image: registry.example.com/team/support-bot:1.0
          Essential: true
          PortMappings:
            - ContainerPort: 8080
          StopTimeout: 30
          Secrets:
            - Name: OMEGA_SERVE_TOKEN
              ValueFrom: arn:aws:secretsmanager:us-east-1:123456789012:secret:replace-token-digest
          MountPoints:
            - SourceVolume: data
              ContainerPath: /data
              ReadOnly: false
      Volumes:
        - Name: data
          EFSVolumeConfiguration:
            FilesystemId: fs-replace
            RootDirectory: /
            TransitEncryption: ENABLED
            AuthorizationConfig:
              AccessPointId: fsap-replace
```

### VM

Use the same Docker command with `--restart unless-stopped`, or supervise it with systemd. Keep the named volume across replacements and allow at least 30 seconds for shutdown. A serverless runtime without persistent `/data` loses the store when it replaces the container.

> **Limits:** One replica per volume (SQLite); no TLS in the container—terminate TLS at your proxy.
