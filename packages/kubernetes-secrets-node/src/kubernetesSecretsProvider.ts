/*
 * Copyright 2026 The Backstage Authors
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 *     http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */

import {
  coreServices,
  createServiceFactory,
  type RootConfigService,
} from '@backstage/backend-plugin-api';
// Kept separate so the API report imports BackendFeature as a type.
import type { BackendFeature } from '@backstage/backend-plugin-api';
import { InputError } from '@backstage/errors';
import {
  secretProviderServiceRef,
  type ResolvedSecret,
  type SecretProvider,
  type SecretProviderResolveRequest,
} from '@internal/secrets-node';
import { LazyKubernetesClient } from './kubernetesClient';
import {
  readKubernetesMountConfig,
  type KubernetesMountConfig,
} from './mountConfig';
import { parseKubernetesSecretReference } from './reference';
import { readApiSecret } from './readApiSecret';
import { readMountedSecret } from './readMountedSecret';

const PROVIDER_ID = 'kubernetes';

type KubernetesSecretsContext =
  | { mode: 'mount'; mount: KubernetesMountConfig }
  | { mode: 'api'; clients: LazyKubernetesClient };

class KubernetesMountSecretProvider implements SecretProvider {
  readonly id = PROVIDER_ID;

  constructor(private readonly mount: KubernetesMountConfig) {}

  async resolve({
    reference,
  }: SecretProviderResolveRequest): Promise<ResolvedSecret> {
    const parsed = parseKubernetesSecretReference(reference);
    if (parsed.namespace !== this.mount.namespace) {
      throw new InputError(
        `Mount mode only reads Secrets in namespace '${this.mount.namespace}'`,
      );
    }
    const value = await readMountedSecret({
      root: this.mount.root,
      namespace: parsed.namespace,
      name: parsed.name,
      key: parsed.key,
    });
    return { value };
  }
}

class KubernetesApiSecretProvider implements SecretProvider {
  readonly id = PROVIDER_ID;

  constructor(private readonly clients: LazyKubernetesClient) {}

  async resolve({
    reference,
  }: SecretProviderResolveRequest): Promise<ResolvedSecret> {
    const parsed = parseKubernetesSecretReference(reference);
    const client = await this.clients.get();
    const value = await readApiSecret({
      client,
      namespace: parsed.namespace,
      name: parsed.name,
      key: parsed.key,
    });
    return { value };
  }
}

/**
 * Service factory for the Kubernetes Secret provider.
 *
 * The provider id is `kubernetes`. A mount block reads `<root>/<name>/<key>`
 * from a directory. No mount block reads the same reference through the
 * Kubernetes API. Either way the handle is `{ value }`, with no expiry and
 * no lease. The client is created on the first API resolve and shared by
 * every plugin. Plugin-scoped factories are lazy unless initialization is
 * `always`, which is what makes an incomplete mount block fail startup.
 */
export const kubernetesSecretsProvider = createServiceFactory({
  service: secretProviderServiceRef,
  initialization: 'always',
  deps: { config: coreServices.rootConfig },
  createRootContext({ config }): KubernetesSecretsContext {
    return kubernetesSecretsContext(config);
  },
  factory(_deps, context) {
    if (context.mode === 'mount') {
      return new KubernetesMountSecretProvider(context.mount);
    }
    return new KubernetesApiSecretProvider(context.clients);
  },
});

/**
 * Selects mount mode or API mode from backend config.
 * An incomplete mount block throws here so startup fails.
 */
function kubernetesSecretsContext(
  config: RootConfigService,
  clients: LazyKubernetesClient = new LazyKubernetesClient(),
): KubernetesSecretsContext {
  const mount = readKubernetesMountConfig(config);
  if (mount) {
    return { mode: 'mount', mount };
  }
  return { mode: 'api', clients };
}

// Typed as BackendFeature so the published API does not name the private
// secrets contract. The value is still the service factory.
/**
 * Kubernetes Secret provider.
 *
 * Register with `backend.add(import('@backstage/kubernetes-secrets-node'))`.
 * The provider id is `kubernetes`. Each resolve reads one key from a Secret,
 * either from a directory mount or through the Kubernetes API, and returns
 * that text with no expiry and no lease.
 *
 * @public
 */
export const kubernetesSecretsFeature: BackendFeature =
  kubernetesSecretsProvider;
