# @backstage/kubernetes-secrets-node

Kubernetes Secret provider for the Backstage secrets service. It reads one key
from a Secret on every resolve.

The provider id is `kubernetes`. A reference is the Secret's namespace, name,
and key. The resolved handle is the key's text. It has no expiry and no lease.

Which read path runs is backend configuration. Aliases keep the same provider
id and the same reference. Switching modes is adding or removing the `mount`
block below.

This package is experimental. Scaffolder does not call the secrets service yet,
so registering the provider does not change templates on its own.

## Install

The package's default export is the backend service factory. Add it where the
backend is assembled:

```ts
backend.add(import('@backstage/kubernetes-secrets-node'));
```

## Choose a mode

Use a directory mount when the pod should not have a service account token and
every Secret is in the pod's namespace. That is the usual fit for the RHDH
operator, which does not mount a service account token by default.

Use the Kubernetes API when a Secret lives in another namespace, when a missing
Secret must not stop the pod from starting, or when the value must stay off the
pod filesystem. API mode needs a service account token and permission to `get`
those Secrets. Helm mounts a token by default. Turning the token on for an
RHDH operator install is a separate product decision.

Both modes return the same text for the same Secret bytes. A value created
from a file often ends in a newline, and that newline is part of the value.

## Mount mode

```yaml
secrets:
  providers:
    kubernetes:
      mount:
        # Absolute directory. Each Secret is one subdirectory.
        root: /opt/app-root/src/secrets
        # The pod's namespace. Other namespaces are rejected.
        namespace: rhdh
```

Mount each Secret as a directory at `<root>/<secret-name>`. For a Secret named
`github-credentials`, the key `token` is the file
`/opt/app-root/src/secrets/github-credentials/token`.

Use a directory mount. Do not mount a single key with `subPath`. The kubelet
updates a directory mount when the Secret changes, and it does not update a
`subPath` mount. On the RHDH operator, `extraFiles.secrets` with only
`mountPath` set is a directory mount. Setting `key` switches that entry to
`subPath`.

The file is read as UTF-8 with no trimming. The mounted files stay on the pod
filesystem for the life of the pod. Any code in the container can read them,
including child processes. Mount mode does not add a service account token or
a Role.

Mount mode only reads Secrets in the configured namespace. The provider cannot
discover the pod namespace on its own when the service account token is
disabled, so the namespace is configuration.

Adding a Secret means adding a volume and rolling the pod. Changing a key
inside a Secret that is already mounted does not. The next resolve reads the
updated file. Nothing is cached.

An incomplete `mount` block fails startup. A missing `root`, a missing
`namespace`, a relative `root`, or a namespace that is not a DNS-1123 label
stops the backend. Omitting the block entirely selects API mode.

For local development, point `root` at any directory with the same layout. No
cluster access is required.

## API mode

Omit `secrets.providers.kubernetes.mount`. The provider then reads
`GET /api/v1/namespaces/<namespace>/secrets/<name>` on every resolve and
decodes the key from the Secret's base64 `data`. Nothing is cached, and the
provider does not list or watch Secrets.

The backend process needs a kubeconfig. In a cluster that is the service
account token at `/var/run/secrets/kubernetes.io/serviceaccount/token`. For
local development, set `KUBECONFIG` or use `~/.kube/config`. On Windows that
file is `%USERPROFILE%\.kube\config` or `%HOMEDRIVE%%HOMEPATH%\.kube\config`.
A kubeconfig that exists only inside WSL still needs `KUBECONFIG`. A backend
with none of those still starts. The first resolve fails with:

`no Kubernetes configuration found`

The pod's identity needs `get` on each Secret an alias names. `list` and
`watch` are not required. Limit the Role with `resourceNames`, and bind that
Role to the backend service account.

`rhdh` in this sample is the namespace and the service account name.

```yaml
apiVersion: rbac.authorization.k8s.io/v1
kind: Role
metadata:
  name: rhdh-secret-reader
  namespace: rhdh
rules:
  - apiGroups: ['']
    resources: ['secrets']
    resourceNames: ['github-credentials']
    verbs: ['get']
---
apiVersion: rbac.authorization.k8s.io/v1
kind: RoleBinding
metadata:
  name: rhdh-secret-reader
  namespace: rhdh
subjects:
  - kind: ServiceAccount
    name: rhdh
    namespace: rhdh
roleRef:
  apiGroup: rbac.authorization.k8s.io
  kind: Role
  name: rhdh-secret-reader
```

Any code in the pod can present that token. The token is the pod's identity,
limited by this Role to `get` on the named Secrets in that namespace. It is
not the end user's identity. A second namespace repeats the Role and the
RoleBinding there. The subject still names the backend service account in the
pod namespace.

Local development uses the current context of `KUBECONFIG` or `~/.kube/config`,
including the Windows profile paths above. A kubeconfig that exists only
inside WSL still needs `KUBECONFIG`.

A request that does not finish within 10 seconds fails as unavailable. That
deadline is fixed.

The value is the Secret at request time. When the External Secrets Operator
fills the Secret, the value still lags that store by the `ExternalSecret`
`refreshInterval`. API mode has no kubelet delay. There is no lease to renew
or revoke.

## Reference

```yaml
provider: kubernetes
reference:
  namespace: rhdh
  name: github-credentials
  key: token
```

`namespace`, `name`, and `key` are all required. `namespace` is a DNS-1123
label, `name` is a DNS-1123 subdomain, and `key` matches `[-._a-zA-Z0-9]+`.
`.` and `..` are rejected. Unknown fields are rejected.

## Freshness

Mount mode reads the file at resolve time. API mode reads the Secret at
resolve time. Neither is just-in-time from an external store. With the
External Secrets Operator, the Secret lags that store by `refreshInterval`,
and a directory mount then lags the Secret by the time the kubelet takes to
refresh the files (often a minute or two). There is no lease.

## Errors

Messages include the namespace, name, and key. They do not include the secret
value or the Kubernetes response body.

| Condition                                                                            | Error                                                                            |
| ------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------- |
| Mount mode: Secret directory is not in the mount                                     | `NotFoundError`: `Secret '<namespace>/<name>' is not mounted under <root>`       |
| Mount mode: key file is missing                                                      | `NotFoundError`: `Secret '<namespace>/<name>' has no key '<key>'`                |
| Mount mode: permission denied                                                        | `NotAllowedError`                                                                |
| Mount mode: reference namespace is not the configured namespace                      | `InputError`                                                                     |
| Mount mode: the path escapes the mount, including a symlink that points outside      | `NotAllowedError`                                                                |
| Mount mode: any other read failure                                                   | `Error`: `Failed to read Secret '<namespace>/<name>' key '<key>'`                |
| API mode: Secret does not exist                                                      | `NotFoundError`: `Secret '<namespace>/<name>' was not found`                     |
| API mode: Secret exists and the key is absent                                        | `NotFoundError`: `Secret '<namespace>/<name>' has no key '<key>'`                |
| API mode: the identity is not allowed to get the Secret                              | `NotAllowedError`: the backend identity needs `get` on secrets in that namespace |
| API mode: the API rejected the credentials                                           | `AuthenticationError`                                                            |
| API mode: no kubeconfig, or the kubeconfig failed to load                            | `ServiceUnavailableError`                                                        |
| API mode: the API returned another error, or the connection, TLS, or deadline failed | `ServiceUnavailableError`: `Kubernetes API request failed (<status or errno>)`   |
| The reference is invalid                                                             | `InputError`                                                                     |

## Development

From the repository root:

```sh
CI=1 yarn test packages/kubernetes-secrets-node
```

The repository test script enables `--experimental-vm-modules`, which the API
client needs. Mount-mode tests use a temporary directory as the mount.
API-mode tests start a local HTTP server and point `KUBECONFIG` at a temporary
file with no token.
