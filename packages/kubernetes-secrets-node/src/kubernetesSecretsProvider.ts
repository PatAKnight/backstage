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
import { readKubernetesMountConfig } from './mountConfig';
import { parseKubernetesSecretReference } from './reference';
import { readMountedSecret } from './readMountedSecret';

const PROVIDER_ID = 'kubernetes';

class KubernetesSecretProvider implements SecretProvider {
  readonly id = PROVIDER_ID;

  static fromConfig(config: RootConfigService): KubernetesSecretProvider {
    const { root, namespace } = readKubernetesMountConfig(config);
    return new KubernetesSecretProvider(root, namespace);
  }

  private constructor(
    private readonly root: string,
    private readonly namespace: string,
  ) {}

  async resolve({
    reference,
  }: SecretProviderResolveRequest): Promise<ResolvedSecret> {
    const parsed = parseKubernetesSecretReference(reference);
    if (parsed.namespace !== this.namespace) {
      throw new InputError(
        `Mount mode only reads Secrets in namespace '${this.namespace}'`,
      );
    }
    const value = await readMountedSecret({
      root: this.root,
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
 * The provider id is `kubernetes`. Each resolve reads `<root>/<name>/<key>`
 * from a directory mount and returns `{ value }` with no expiry and no lease.
 * The package default export is this factory. Plugin-scoped factories are lazy
 * unless initialization is `always`. The mount block is required for this
 * release, so a backend that registers the provider without that config fails
 * at startup.
 */
export const kubernetesSecretsProvider = createServiceFactory({
  service: secretProviderServiceRef,
  initialization: 'always',
  deps: { config: coreServices.rootConfig },
  factory({ config }) {
    return KubernetesSecretProvider.fromConfig(config);
  },
});

// Typed as BackendFeature so the published API does not name the private
// secrets contract. The value is still the service factory.
/**
 * Kubernetes Secret provider.
 *
 * Register with `backend.add(import('@backstage/kubernetes-secrets-node'))`.
 * The provider id is `kubernetes`. Each resolve reads one key from a mounted
 * Secret and returns that text, with no expiry and no lease.
 *
 * @public
 */
export const kubernetesSecretsFeature: BackendFeature =
  kubernetesSecretsProvider;
