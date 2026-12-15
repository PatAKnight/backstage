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

import { createMockDirectory } from '@backstage/backend-test-utils';
import { ServiceUnavailableError } from '@backstage/errors';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  LazyKubernetesClient,
  missingKubernetesConfiguration,
  type KubernetesSecretApi,
} from './kubernetesClient';

describe('kubernetes client', () => {
  const home = createMockDirectory();

  beforeEach(() => {
    home.clear();
  });

  it('reports no configuration only when every default source is missing', () => {
    const absent = join(home.path, 'no-token');
    const missing = missingKubernetesConfiguration({
      kubeconfig: undefined,
      homeDir: home.path,
      tokenPath: absent,
    });
    expect(missing).toBeInstanceOf(ServiceUnavailableError);
    expect(missing?.message).toBe('no Kubernetes configuration found');

    expect(
      missingKubernetesConfiguration({
        kubeconfig: join(home.path, 'custom'),
        homeDir: home.path,
        tokenPath: absent,
      }),
    ).toBeUndefined();
  });

  it('treats a home kubeconfig or a token file as configuration', async () => {
    const absent = join(home.path, 'no-token');
    await mkdir(join(home.path, '.kube'), { recursive: true });
    await writeFile(join(home.path, '.kube', 'config'), 'placeholder\n');
    expect(
      missingKubernetesConfiguration({
        kubeconfig: '',
        homeDir: home.path,
        tokenPath: absent,
      }),
    ).toBeUndefined();

    home.clear();
    const profile = join(home.path, 'profile');
    await mkdir(join(profile, '.kube'), { recursive: true });
    await writeFile(join(profile, '.kube', 'config'), 'placeholder\n');
    expect(
      missingKubernetesConfiguration({
        kubeconfig: undefined,
        homeDir: join(home.path, 'empty-home'),
        otherHomeDirs: [profile],
        tokenPath: absent,
      }),
    ).toBeUndefined();

    home.clear();
    const token = join(home.path, 'token');
    await writeFile(token, 'placeholder\n');
    expect(
      missingKubernetesConfiguration({
        kubeconfig: undefined,
        homeDir: home.path,
        tokenPath: token,
      }),
    ).toBeUndefined();
  });

  it('shares one in-flight load and retries after that load fails', async () => {
    let calls = 0;
    const client: KubernetesSecretApi = {
      readNamespacedSecret: async () => ({ data: { token: '' } }),
    };
    const clients = new LazyKubernetesClient(async () => {
      calls += 1;
      await new Promise(resolve => {
        setTimeout(resolve, 20);
      });
      if (calls === 1) {
        throw new Error('load failed');
      }
      return client;
    });

    const first = clients.get();
    const second = clients.get();
    await expect(first).rejects.toThrow('load failed');
    await expect(second).rejects.toThrow('load failed');
    expect(calls).toBe(1);

    await expect(clients.get()).resolves.toBe(client);
    expect(calls).toBe(2);
    await expect(clients.get()).resolves.toBe(client);
    expect(calls).toBe(2);
  });
});
