# @backstage/kubernetes-secrets-node

Kubernetes Secret provider for the Backstage secrets service. It reads one key
from a Secret that is mounted into the backend pod, on every resolve.

The provider id is `kubernetes`. A reference is the Secret's namespace, name,
and key. The resolved handle is the file's text. It has no expiry and no lease,
because a mounted Secret is not a leased credential.

This package is experimental. Scaffolder does not call the secrets service yet,
so registering the provider does not change templates on its own.

## Install

The package's default export is the backend service factory. Add it where the
backend is assembled:

```ts
backend.add(import('@backstage/kubernetes-secrets-node'));
```

This release is mount mode. A later read through the Kubernetes API keeps this
provider id and the same `{ namespace, name, key }` reference. Only backend
configuration changes. Until that mode exists, registering this provider
requires the mount block below. The backend fails to start when that block is
missing, or when `root` or `namespace` is missing.

## Configure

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

The file is read as UTF-8 with no trimming. A Secret created from a file often
ends in a newline, and that newline is part of the value.

The mounted files stay on the pod filesystem for the life of the pod. Any code
in the container can read them, including child processes. Mount mode does not
add a service account token or a Role.

For local development, point `root` at any directory with the same layout. No
cluster access is required.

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

Mount mode only reads Secrets in the configured namespace. The provider cannot
discover the pod namespace on its own when the service account token is
disabled, so the namespace is configuration.

Adding a Secret means adding a volume and rolling the pod. Changing a key
inside a Secret that is already mounted does not. The next resolve reads the
updated file. Nothing is cached.

## Freshness

The value is the file at resolve time. It is not just-in-time from an external
store. When the External Secrets Operator fills the Secret, the file lags that
store by the `ExternalSecret` `refreshInterval`, and then by the time the
kubelet takes to refresh the mount (often a minute or two). There is no lease
to renew or revoke.

## Errors

Messages include the namespace, name, and key. They do not include the secret
value.

| Condition                                                                        | Error                                                                      |
| -------------------------------------------------------------------------------- | -------------------------------------------------------------------------- |
| Secret directory is not in the mount                                             | `NotFoundError`: `Secret '<namespace>/<name>' is not mounted under <root>` |
| Key file is missing                                                              | `NotFoundError`: `Secret '<namespace>/<name>' has no key '<key>'`          |
| Permission denied                                                                | `NotAllowedError`                                                          |
| Reference namespace is not the configured namespace, or the reference is invalid | `InputError`                                                               |
| The path escapes the mount, including a symlink that points outside it           | `NotAllowedError`                                                          |
| Any other read failure                                                           | `Error`: `Failed to read Secret '<namespace>/<name>' key '<key>'`          |

## Development

From the repository root:

```sh
CI=1 yarn test packages/kubernetes-secrets-node
```

Tests use a temporary directory as the mount.
