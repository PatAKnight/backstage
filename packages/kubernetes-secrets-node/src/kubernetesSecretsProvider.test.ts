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

import { createBackendPlugin } from '@backstage/backend-plugin-api';
import {
  createMockDirectory,
  mockServices,
  ServiceFactoryTester,
  startTestBackend,
} from '@backstage/backend-test-utils';
import { InputError, NotAllowedError, NotFoundError } from '@backstage/errors';
import type { JsonObject } from '@backstage/types';
import { secretsServiceRef, type SecretProvider } from '@internal/secrets-node';
import { chmod, mkdir, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import kubernetesSecretsProvider from './index';
import { kubernetesSecretsProvider as kubernetesSecretsFactory } from './kubernetesSecretsProvider';

const SENTINEL = 'SENTINEL_VALUE';
const NAMESPACE = 'rhdh';
const SECRET_NAME = 'github-credentials';

describe('kubernetes secrets provider', () => {
  const mockDir = createMockDirectory();
  const outside = createMockDirectory();

  beforeEach(() => {
    mockDir.clear();
    outside.clear();
  });

  it('returns the mounted bytes unchanged and reads again after the file changes', async () => {
    mockDir.setContent({
      [SECRET_NAME]: {
        'my.key': 'café\n',
        'foo..bar': '',
        other: SENTINEL,
      },
    });
    const provider = await loadProvider(mockDir.path);

    const handle = await resolveKey(provider, 'my.key');
    expect(handle).toEqual({ value: 'café\n' });

    const empty = await resolveKey(provider, 'foo..bar');
    expect(empty).toEqual({ value: '' });

    await writeFile(mockDir.resolve(`${SECRET_NAME}/my.key`), 'next-value');
    const updated = await resolveKey(provider, 'my.key');
    expect(updated).toEqual({ value: 'next-value' });
  });

  it('reads a kubelet directory mount that points at a timestamped data directory', async () => {
    const secretDir = mockDir.resolve(SECRET_NAME);
    const dataDir = join(secretDir, '..2026_12_15_14_00_00.000000001');
    await mkdir(dataDir, { recursive: true });
    await writeFile(join(dataDir, 'token'), 'from-kubelet\n');
    await writeFile(join(dataDir, 'other'), SENTINEL);
    await symlink('..2026_12_15_14_00_00.000000001', join(secretDir, '..data'));
    await symlink(join('..data', 'token'), join(secretDir, 'token'));

    const provider = await loadProvider(mockDir.path);
    await expect(resolveKey(provider, 'token')).resolves.toEqual({
      value: 'from-kubelet\n',
    });
  });

  it('rejects a reference that is not a namespace, name, and key', async () => {
    const provider = await loadProvider(mockDir.path);
    const cases: Array<{ reference: unknown; message: RegExp }> = [
      { reference: ['rhdh'], message: /must be an object/ },
      {
        reference: { namespace: NAMESPACE, name: SECRET_NAME },
        message: /field 'key'/,
      },
      {
        reference: { namespace: 'RHDH', name: SECRET_NAME, key: 'token' },
        message: /field 'namespace'/,
      },
      {
        reference: { namespace: NAMESPACE, name: 'GitHub', key: 'token' },
        message: /field 'name'/,
      },
      {
        reference: { namespace: NAMESPACE, name: '../escaped', key: 'token' },
        message: /field 'name'/,
      },
      {
        reference: { namespace: NAMESPACE, name: SECRET_NAME, key: '..' },
        message: /field 'key'/,
      },
      {
        reference: { namespace: NAMESPACE, name: SECRET_NAME, key: '.' },
        message: /field 'key'/,
      },
      {
        reference: { namespace: NAMESPACE, name: SECRET_NAME, key: 'a/b' },
        message: /field 'key'/,
      },
      {
        reference: {
          namespace: NAMESPACE,
          name: SECRET_NAME,
          key: 'token',
          token: SENTINEL,
        },
        message: /Unexpected field 'token'/,
      },
    ];

    for (const { reference, message } of cases) {
      const error = await rejection(provider, reference);
      expect(error).toBeInstanceOf(InputError);
      expect(error.message).toMatch(message);
      expectNoSentinel(error);
    }
  });

  it('rejects a namespace other than the configured pod namespace', async () => {
    const provider = await loadProvider(mockDir.path);
    const error = await rejection(provider, {
      namespace: 'other',
      name: SECRET_NAME,
      key: 'token',
    });
    expect(error).toBeInstanceOf(InputError);
    expect(error.message).toBe(
      `Mount mode only reads Secrets in namespace '${NAMESPACE}'`,
    );
    expectNoSentinel(error);
  });

  it('reports a missing Secret directory and a missing key without the other keys', async () => {
    mockDir.setContent({
      [SECRET_NAME]: { other: SENTINEL },
    });
    const provider = await loadProvider(mockDir.path);

    const missingKey = await rejection(provider, {
      namespace: NAMESPACE,
      name: SECRET_NAME,
      key: 'token',
    });
    expect(missingKey).toBeInstanceOf(NotFoundError);
    expect(missingKey.message).toBe(
      `Secret '${NAMESPACE}/${SECRET_NAME}' has no key 'token'`,
    );
    expectNoSentinel(missingKey);

    const missingSecret = await rejection(provider, {
      namespace: NAMESPACE,
      name: 'absent-secret',
      key: 'token',
    });
    expect(missingSecret).toBeInstanceOf(NotFoundError);
    expect(missingSecret.message).toBe(
      `Secret '${NAMESPACE}/absent-secret' is not mounted under ${mockDir.path}`,
    );
    expectNoSentinel(missingSecret);
  });

  it('reports permission denied without the file contents', async () => {
    if (process.getuid?.() === 0) {
      return;
    }
    mockDir.setContent({
      [SECRET_NAME]: { token: 'hidden', other: SENTINEL },
    });
    const file = mockDir.resolve(`${SECRET_NAME}/token`);
    await chmod(file, 0o000);
    try {
      const provider = await loadProvider(mockDir.path);
      const error = await rejection(provider, {
        namespace: NAMESPACE,
        name: SECRET_NAME,
        key: 'token',
      });
      expect(error).toBeInstanceOf(NotAllowedError);
      expect(error.message).toBe(
        `Not allowed to read Secret '${NAMESPACE}/${SECRET_NAME}' key 'token'`,
      );
      expectNoSentinel(error);
    } finally {
      await chmod(file, 0o644);
    }

    const secretDir = mockDir.resolve(SECRET_NAME);
    await chmod(secretDir, 0o000);
    try {
      const provider = await loadProvider(mockDir.path);
      const error = await rejection(provider, {
        namespace: NAMESPACE,
        name: SECRET_NAME,
        key: 'token',
      });
      expect(error).toBeInstanceOf(NotAllowedError);
      expect(error.message).toBe(
        `Not allowed to read Secret '${NAMESPACE}/${SECRET_NAME}' key 'token'`,
      );
      expectNoSentinel(error);
    } finally {
      await chmod(secretDir, 0o755);
    }
  });

  it('rejects a symlink that leaves the mount root', async () => {
    outside.setContent({ leaked: SENTINEL });
    mockDir.setContent({
      [SECRET_NAME]: {
        token: ctx => ctx.symlink(outside.resolve('leaked')),
        other: 'kept',
      },
    });
    const provider = await loadProvider(mockDir.path);
    const error = await rejection(provider, {
      namespace: NAMESPACE,
      name: SECRET_NAME,
      key: 'token',
    });
    expect(error).toBeInstanceOf(NotAllowedError);
    expectNoSentinel(error);
  });

  it('uses a generic error when the key path is not a file', async () => {
    mockDir.setContent({
      [SECRET_NAME]: { token: {}, other: SENTINEL },
    });
    const provider = await loadProvider(mockDir.path);
    const error = await rejection(provider, {
      namespace: NAMESPACE,
      name: SECRET_NAME,
      key: 'token',
    });
    expect(error).toBeInstanceOf(Error);
    expect(error).not.toBeInstanceOf(NotFoundError);
    expect(error).not.toBeInstanceOf(NotAllowedError);
    expect(error.message).toBe(
      `Failed to read Secret '${NAMESPACE}/${SECRET_NAME}' key 'token'`,
    );
    expectNoSentinel(error);
  });

  it('fails startup when mount configuration is missing or invalid', async () => {
    await expect(
      startTestBackend({
        features: [
          mockServices.rootConfig.factory({ data: {} }),
          kubernetesSecretsProvider,
          idlePlugin('unused'),
        ],
      }),
    ).rejects.toThrow(/secrets\.providers\.kubernetes\.mount/);

    await expect(loadProvider('relative/secrets')).rejects.toThrow(
      /must be an absolute path/,
    );

    await expect(loadProvider(mockDir.path, 'NOT-A-NAMESPACE')).rejects.toThrow(
      /DNS-1123 label/,
    );

    await expect(
      startFactory({
        secrets: {
          providers: { kubernetes: { mount: { namespace: NAMESPACE } } },
        },
      }),
    ).rejects.toThrow(/secrets\.providers\.kubernetes\.mount\.root/);

    await expect(
      startFactory({
        secrets: {
          providers: { kubernetes: { mount: { root: mockDir.path } } },
        },
      }),
    ).rejects.toThrow(/secrets\.providers\.kubernetes\.mount\.namespace/);
  });

  it('lets two plugins resolve the same mounted key through the secrets service', async () => {
    mockDir.setContent({
      [SECRET_NAME]: { token: 'from-mount\n', other: SENTINEL },
    });
    const seen: string[] = [];

    const resolvingPlugin = (pluginId: string) =>
      createBackendPlugin({
        pluginId,
        register(env) {
          env.registerInit({
            deps: { secrets: secretsServiceRef },
            async init({ secrets }) {
              const handle = await secrets.resolve({
                reference: {
                  provider: 'kubernetes',
                  reference: {
                    namespace: NAMESPACE,
                    name: SECRET_NAME,
                    key: 'token',
                  },
                },
              });
              expect(handle).toEqual({ value: 'from-mount\n' });
              seen.push(pluginId);
            },
          });
        },
      });

    await startTestBackend({
      features: [
        mockServices.rootConfig.factory({
          data: mountData(mockDir.path, NAMESPACE),
        }),
        kubernetesSecretsProvider,
        resolvingPlugin('plugin-one'),
        resolvingPlugin('plugin-two'),
      ],
    });

    expect(seen.sort()).toEqual(['plugin-one', 'plugin-two']);
  });
});

function mountData(root: string, namespace: string) {
  return {
    secrets: {
      providers: {
        kubernetes: {
          mount: { root, namespace },
        },
      },
    },
  };
}

function startFactory(data: JsonObject) {
  const tester = ServiceFactoryTester.from(kubernetesSecretsFactory, {
    dependencies: [mockServices.rootConfig.factory({ data })],
  });
  return tester.getSubject();
}

async function loadProvider(
  root: string,
  namespace = NAMESPACE,
): Promise<SecretProvider> {
  const loaded = await startFactory(mountData(root, namespace));
  const provider = Array.isArray(loaded) ? loaded[0] : loaded;
  if (!provider) {
    throw new Error('expected a kubernetes secret provider');
  }
  return provider;
}

function resolveKey(provider: SecretProvider, key: string) {
  return provider.resolve({
    reference: {
      namespace: NAMESPACE,
      name: SECRET_NAME,
      key,
    },
  });
}

async function rejection(
  provider: SecretProvider,
  reference: unknown,
): Promise<Error> {
  try {
    await provider.resolve({ reference: reference as JsonObject });
  } catch (error) {
    expect(error).toBeInstanceOf(Error);
    return error as Error;
  }
  throw new Error('expected resolve to fail');
}

function expectNoSentinel(error: Error) {
  expect(error.message).not.toContain(SENTINEL);
  expect(error.cause).toBeUndefined();
  expect(JSON.stringify(error)).not.toContain(SENTINEL);
  expect(JSON.stringify(error.cause ?? null)).not.toContain(SENTINEL);
}

function idlePlugin(pluginId: string) {
  return createBackendPlugin({
    pluginId,
    register(env) {
      env.registerInit({
        deps: {},
        async init() {
          // Present so the plugin-scoped provider is initialized at startup.
        },
      });
    },
  });
}
