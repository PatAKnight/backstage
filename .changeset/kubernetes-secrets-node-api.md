---
'@backstage/kubernetes-secrets-node': patch
---

With no mount configured, the Kubernetes secret provider reads a key through the Kubernetes API on each resolve. The provider id and the reference stay the same as the mounted-file mode. The returned value has no expiry and no lease.
