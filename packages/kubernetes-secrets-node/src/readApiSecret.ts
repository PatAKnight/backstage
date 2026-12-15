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
  AuthenticationError,
  NotAllowedError,
  NotFoundError,
  ServiceUnavailableError,
} from '@backstage/errors';
import type { KubernetesSecretApi } from './kubernetesClient';

/**
 * Reads one key through the Kubernetes API.
 *
 * Secret `data` values are base64. Decoding them as UTF-8 matches a mounted
 * file read with `fs.readFile(..., 'utf8')`, including a trailing newline.
 *
 * The client error is not attached as `cause`. `ApiException` puts the
 * response body in its message, and `@backstage/errors` copies `cause` into
 * the message.
 */
export async function readApiSecret(options: {
  client: KubernetesSecretApi;
  namespace: string;
  name: string;
  key: string;
  timeoutMs?: number;
}): Promise<string> {
  const { client, namespace, name, key, timeoutMs } = options;
  let secret: { data?: { [key: string]: string } };
  try {
    secret = await client.readNamespacedSecret(
      { name, namespace },
      { timeoutMs },
    );
  } catch (error) {
    throw mapApiError(error, namespace, name);
  }

  const encoded = secret.data?.[key];
  if (encoded === undefined) {
    throw new NotFoundError(
      `Secret '${namespace}/${name}' has no key '${key}'`,
    );
  }
  return Buffer.from(encoded, 'base64').toString('utf8');
}

function mapApiError(error: unknown, namespace: string, name: string): Error {
  const status = httpStatus(error);
  if (status === 404) {
    return new NotFoundError(`Secret '${namespace}/${name}' was not found`);
  }
  if (status === 403) {
    return new NotAllowedError(
      `The backend identity needs get on secrets in namespace '${namespace}'`,
    );
  }
  if (status === 401) {
    return new AuthenticationError(
      'The Kubernetes API rejected the backend credentials',
    );
  }

  const code = status ?? failureCode(error);
  const suffix = code !== undefined ? ` (${code})` : '';
  return new ServiceUnavailableError(`Kubernetes API request failed${suffix}`);
}

/**
 * `ApiException.code` is the HTTP status. The body stays unread: the client
 * copies it into `message`.
 */
function httpStatus(error: unknown): number | undefined {
  if (typeof error !== 'object' || error === null || !('body' in error)) {
    return undefined;
  }
  if (!('code' in error)) {
    return undefined;
  }
  const code = (error as { code: unknown }).code;
  if (typeof code === 'number' && Number.isInteger(code) && code >= 100) {
    return code;
  }
  return undefined;
}

function failureCode(error: unknown): string | undefined {
  if (isAbort(error)) {
    return 'aborted';
  }
  const code = errnoCode(error);
  if (code === 'ABORT_ERR') {
    return 'aborted';
  }
  return code;
}

function isAbort(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) {
    return false;
  }
  if ('type' in error && (error as { type: unknown }).type === 'aborted') {
    return true;
  }
  if ('name' in error) {
    const name = (error as { name: unknown }).name;
    return name === 'AbortError' || name === 'TimeoutError';
  }
  return false;
}

function errnoCode(error: unknown): string | undefined {
  const direct = readErrno(error);
  if (direct) {
    return direct;
  }
  if (typeof error === 'object' && error !== null && 'cause' in error) {
    return readErrno((error as { cause: unknown }).cause);
  }
  return undefined;
}

function readErrno(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null || !('code' in error)) {
    return undefined;
  }
  const code = (error as { code: unknown }).code;
  if (typeof code === 'string' && /^[A-Z][A-Z0-9_]*$/.test(code)) {
    return code;
  }
  return undefined;
}
