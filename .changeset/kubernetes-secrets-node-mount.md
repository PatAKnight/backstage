---
'@backstage/kubernetes-secrets-node': patch
---

Added a Kubernetes secret provider that reads a key from a mounted Secret on each resolve. The provider id is `kubernetes`, and the reference is the Secret namespace, name, and key. The returned value has no expiry and no lease.
