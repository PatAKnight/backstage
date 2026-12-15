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
import {
  AuthenticationError,
  InputError,
  NotAllowedError,
  NotFoundError,
  ServiceUnavailableError,
} from '@backstage/errors';
import type { JsonObject } from '@backstage/types';
import { secretsServiceRef, type SecretProvider } from '@internal/secrets-node';
import { createServer, type ServerResponse } from 'node:http';
import { existsSync } from 'node:fs';
import type { Socket } from 'node:net';
import { once } from 'node:events';
import { writeFile } from 'node:fs/promises';
import { loadKubernetesSecretApi } from './kubernetesClient';
import { kubernetesSecretsProvider as kubernetesSecretsFactory } from './kubernetesSecretsProvider';
import { readApiSecret } from './readApiSecret';

const SENTINEL = 'SENTINEL_VALUE';
const NAMESPACE = 'rhdh';
const SECRET_NAME = 'github-credentials';
const TOKEN_PATH = '/var/run/secrets/kubernetes.io/serviceaccount/token';

describe('kubernetes secrets provider api mode', () => {
  const files = createMockDirectory();
  const previous = {
    KUBECONFIG: process.env.KUBECONFIG,
    HOME: process.env.HOME,
  };

  beforeEach(() => {
    files.clear();
  });

  afterEach(() => {
    restoreEnv('KUBECONFIG', previous.KUBECONFIG);
    restoreEnv('HOME', previous.HOME);
  });

  it('returns the decoded secret and a later value on the next resolve', async () => {
    const versions = ['café\n', 'next-value'];
    let calls = 0;
    const server = await listen((_request, response) => {
      const value = versions[Math.min(calls, versions.length - 1)];
      calls += 1;
      sendJson(response, 200, secretBody({ token: value, other: SENTINEL }));
    });
    try {
      await useKubeconfig(files, server.port);
      const provider = await loadApiProvider();
      const first = await resolveKey(provider, 'token');
      const second = await resolveKey(provider, 'token');

      expect(first).toEqual({ value: 'café\n' });
      expect(second).toEqual({ value: 'next-value' });
      expect(calls).toBe(2);
      expect(server.requests).toEqual([
        `/api/v1/namespaces/${NAMESPACE}/secrets/${SECRET_NAME}`,
        `/api/v1/namespaces/${NAMESPACE}/secrets/${SECRET_NAME}`,
      ]);
    } finally {
      await server.close();
    }

    const emptyServer = await listen((_request, response) => {
      sendJson(response, 200, secretBody({ empty: '', other: SENTINEL }));
    });
    try {
      await useKubeconfig(files, emptyServer.port);
      const provider = await loadApiProvider();
      await expect(resolveKey(provider, 'empty')).resolves.toEqual({
        value: '',
      });
    } finally {
      await emptyServer.close();
    }
  });

  it('returns the same text as a mounted file for the same bytes', async () => {
    const value = 'café\n';
    files.setContent({
      mount: { [SECRET_NAME]: { token: value, other: SENTINEL } },
    });
    const server = await listen((_request, response) => {
      sendJson(response, 200, secretBody({ token: value, other: SENTINEL }));
    });
    try {
      await useKubeconfig(files, server.port);
      const mounted = await loadMountProvider(files.resolve('mount'));
      const fromApi = await loadApiProvider();
      expect(await resolveKey(fromApi, 'token')).toEqual(
        await resolveKey(mounted, 'token'),
      );
    } finally {
      await server.close();
    }
  });

  it('maps API failures without the response body or sibling keys', async () => {
    const cases: Array<{
      status: number;
      expected: new () => Error;
      message: string;
    }> = [
      {
        status: 404,
        expected: NotFoundError,
        message: `Secret '${NAMESPACE}/${SECRET_NAME}' was not found`,
      },
      {
        status: 403,
        expected: NotAllowedError,
        message: `The backend identity needs get on secrets in namespace '${NAMESPACE}'`,
      },
      {
        status: 401,
        expected: AuthenticationError,
        message: 'The Kubernetes API rejected the backend credentials',
      },
      {
        status: 500,
        expected: ServiceUnavailableError,
        message: 'Kubernetes API request failed (500)',
      },
      {
        status: 429,
        expected: ServiceUnavailableError,
        message: 'Kubernetes API request failed (429)',
      },
    ];

    for (const { status, expected, message } of cases) {
      const server = await listen((_request, response) => {
        sendJson(response, status, { message: SENTINEL, status });
      });
      try {
        await useKubeconfig(files, server.port);
        const provider = await loadApiProvider();
        const error = await rejection(provider, {
          namespace: NAMESPACE,
          name: SECRET_NAME,
          key: 'token',
        });
        expect(error).toBeInstanceOf(expected);
        expect(error.message).toBe(message);
        expectNoSentinel(error);
      } finally {
        await server.close();
      }
    }

    const missingKey = await listen((_request, response) => {
      sendJson(response, 200, {
        ...secretBody({ other: SENTINEL }),
        metadata: {
          name: SECRET_NAME,
          namespace: NAMESPACE,
          annotations: { leak: SENTINEL },
        },
      });
    });
    try {
      await useKubeconfig(files, missingKey.port);
      const provider = await loadApiProvider();
      const error = await rejection(provider, {
        namespace: NAMESPACE,
        name: SECRET_NAME,
        key: 'token',
      });
      expect(error).toBeInstanceOf(NotFoundError);
      expect(error.message).toBe(
        `Secret '${NAMESPACE}/${SECRET_NAME}' has no key 'token'`,
      );
      expectNoSentinel(error);
    } finally {
      await missingKey.close();
    }
  });

  it('reports connection failure, timeout, and a kubeconfig that will not load', async () => {
    const closed = await listen((_request, response) => {
      response.end();
    });
    const closedPort = closed.port;
    await closed.close();
    await useKubeconfig(files, closedPort);
    const refused = await loadApiProvider();
    const refusedError = await rejection(refused, {
      namespace: NAMESPACE,
      name: SECRET_NAME,
      key: 'token',
    });
    expect(refusedError).toBeInstanceOf(ServiceUnavailableError);
    expect(refusedError.message).toBe(
      'Kubernetes API request failed (ECONNREFUSED)',
    );
    expectNoSentinel(refusedError);

    const hanging = await listen(() => {
      // Leave the socket open so the request hits the deadline.
    });
    try {
      await useKubeconfig(files, hanging.port);
      const client = await loadKubernetesSecretApi();
      const error = await readApiSecret({
        client,
        namespace: NAMESPACE,
        name: SECRET_NAME,
        key: 'token',
        timeoutMs: 200,
      }).then(
        () => {
          throw new Error('expected the request to time out');
        },
        caught => caught as Error,
      );
      expect(error).toBeInstanceOf(ServiceUnavailableError);
      expect(error.message).toBe('Kubernetes API request failed (aborted)');
      expectNoSentinel(error);
    } finally {
      await hanging.close();
    }

    const broken = files.resolve('broken-kubeconfig');
    await writeFile(broken, `${SENTINEL}\n: [\n`);
    process.env.KUBECONFIG = broken;
    const unloadable = await loadApiProvider();
    const loadError = await rejection(unloadable, {
      namespace: NAMESPACE,
      name: SECRET_NAME,
      key: 'token',
    });
    expect(loadError).toBeInstanceOf(ServiceUnavailableError);
    expect(loadError.message).toMatch(
      /^Kubernetes configuration could not be loaded/,
    );
    expectNoSentinel(loadError);
  });

  it('retries after a missing kubeconfig', async () => {
    if (existsSync(TOKEN_PATH)) {
      return;
    }
    const server = await listen((_request, response) => {
      sendJson(
        response,
        200,
        secretBody({ token: 'from-api\n', other: SENTINEL }),
      );
    });
    try {
      delete process.env.KUBECONFIG;
      process.env.HOME = files.path;
      const provider = await loadApiProvider();
      const missing = await rejection(provider, {
        namespace: NAMESPACE,
        name: SECRET_NAME,
        key: 'token',
      });
      expect(missing).toBeInstanceOf(ServiceUnavailableError);
      expect(missing.message).toBe('no Kubernetes configuration found');
      expectNoSentinel(missing);

      await useKubeconfig(files, server.port);
      await expect(resolveKey(provider, 'token')).resolves.toEqual({
        value: 'from-api\n',
      });
      expect(server.requests).toEqual([
        `/api/v1/namespaces/${NAMESPACE}/secrets/${SECRET_NAME}`,
      ]);
    } finally {
      await server.close();
    }
  });

  it('does not call the API for an invalid reference', async () => {
    const server = await listen((_request, response) => {
      sendJson(
        response,
        200,
        secretBody({ token: 'from-api\n', other: SENTINEL }),
      );
    });
    try {
      await useKubeconfig(files, server.port);
      const provider = await loadApiProvider();
      await expect(resolveKey(provider, 'token')).resolves.toEqual({
        value: 'from-api\n',
      });

      const invalid = await rejection(provider, {
        namespace: NAMESPACE,
        name: SECRET_NAME,
        key: '..',
      });
      expect(invalid).toBeInstanceOf(InputError);
      expect(server.requests).toEqual([
        `/api/v1/namespaces/${NAMESPACE}/secrets/${SECRET_NAME}`,
      ]);
      expectNoSentinel(invalid);
    } finally {
      await server.close();
    }
  });

  it('lets two plugins resolve through one backend client', async () => {
    const server = await listen((_request, response) => {
      sendJson(
        response,
        200,
        secretBody({ token: 'shared\n', other: SENTINEL }),
      );
    });
    try {
      await useKubeconfig(files, server.port);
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
                expect(handle).toEqual({ value: 'shared\n' });
                seen.push(pluginId);
              },
            });
          },
        });

      await startTestBackend({
        features: [
          mockServices.rootConfig.factory({ data: {} }),
          kubernetesSecretsFactory,
          resolvingPlugin('plugin-one'),
          resolvingPlugin('plugin-two'),
        ],
      });

      expect(seen.sort()).toEqual(['plugin-one', 'plugin-two']);
      expect(server.requests).toHaveLength(2);
    } finally {
      await server.close();
    }
  });
});

function secretBody(data: { [key: string]: string }) {
  return {
    apiVersion: 'v1',
    kind: 'Secret',
    metadata: { name: SECRET_NAME, namespace: NAMESPACE },
    data: Object.fromEntries(
      Object.entries(data).map(([key, value]) => [
        key,
        Buffer.from(value, 'utf8').toString('base64'),
      ]),
    ),
  };
}

/**
 * The client rejects plain HTTP unless insecure-skip-tls-verify is set.
 * The mock server is HTTP, so the test kubeconfig sets that flag. It has no token.
 */
function kubeconfig(port: number): string {
  return [
    'apiVersion: v1',
    'kind: Config',
    'current-context: test',
    'clusters:',
    '- name: test',
    '  cluster:',
    `    server: http://127.0.0.1:${port}`,
    '    insecure-skip-tls-verify: true',
    'contexts:',
    '- name: test',
    '  context:',
    '    cluster: test',
    '    user: test',
    'users:',
    '- name: test',
    '  user: {}',
    '',
  ].join('\n');
}

async function useKubeconfig(
  files: ReturnType<typeof createMockDirectory>,
  port: number,
): Promise<void> {
  const path = files.resolve('kubeconfig');
  await writeFile(path, kubeconfig(port));
  process.env.KUBECONFIG = path;
}

async function listen(
  onRequest: (requestUrl: string, response: ServerResponse) => void,
): Promise<{ port: number; requests: string[]; close: () => Promise<void> }> {
  const requests: string[] = [];
  const sockets = new Set<Socket>();
  const server = createServer((request, response) => {
    const url = request.url ?? '';
    requests.push(url.split('?')[0]);
    onRequest(url, response);
  });
  server.on('connection', socket => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') {
    throw new Error('expected a tcp port');
  }
  return {
    port: address.port,
    requests,
    async close() {
      for (const socket of sockets) {
        socket.destroy();
      }
      if (!server.listening) {
        return;
      }
      server.close();
      await once(server, 'close');
    },
  };
}

function sendJson(response: ServerResponse, status: number, body: unknown) {
  response.writeHead(status, { 'content-type': 'application/json' });
  response.end(JSON.stringify(body));
}

function loadApiProvider(): Promise<SecretProvider> {
  return loadProvider({});
}

function loadMountProvider(root: string): Promise<SecretProvider> {
  return loadProvider({
    secrets: {
      providers: {
        kubernetes: {
          mount: { root, namespace: NAMESPACE },
        },
      },
    },
  });
}

async function loadProvider(data: JsonObject): Promise<SecretProvider> {
  const loaded = await ServiceFactoryTester.from(kubernetesSecretsFactory, {
    dependencies: [mockServices.rootConfig.factory({ data })],
  }).getSubject();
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
  const encoded = Buffer.from(SENTINEL).toString('base64');
  expect(error.message).not.toContain(SENTINEL);
  expect(error.message).not.toContain(encoded);
  expect(error.cause).toBeUndefined();
  expect(JSON.stringify(error)).not.toContain(SENTINEL);
  expect(JSON.stringify(error)).not.toContain(encoded);
  expect(JSON.stringify(error.cause ?? null)).not.toContain(SENTINEL);
  expect(JSON.stringify(error.cause ?? null)).not.toContain(encoded);
}

function restoreEnv(name: 'KUBECONFIG' | 'HOME', value: string | undefined) {
  if (value === undefined) {
    delete process.env[name];
  } else {
    process.env[name] = value;
  }
}
