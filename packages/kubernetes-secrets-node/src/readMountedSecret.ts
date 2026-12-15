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

import { resolveSafeChildPath } from '@backstage/backend-plugin-api';
import { NotAllowedError, NotFoundError } from '@backstage/errors';
import { readFile, stat } from 'node:fs/promises';

/**
 * Reads one key from a Secret mounted as a directory.
 *
 * The safe-path check uses the mount root as its base. A kubelet mount stores
 * the key behind a `..data` symlink into a sibling directory whose name starts
 * with `..`. Checking from the Secret directory treats that real path as an
 * escape. Checking from the mount root does not.
 *
 * Errors name the coordinate only. The filesystem error is not attached as
 * `cause`, because `@backstage/errors` copies `cause` into the message.
 */
export async function readMountedSecret(options: {
  root: string;
  namespace: string;
  name: string;
  key: string;
}): Promise<string> {
  const { root, namespace, name, key } = options;
  const coordinate = `${namespace}/${name}`;

  const secretDir = safeChild(root, name, coordinate, key);
  let directory;
  try {
    directory = await stat(secretDir);
  } catch (error) {
    throw mapIoError(error, {
      coordinate,
      key,
      notFound: new NotFoundError(
        `Secret '${coordinate}' is not mounted under ${root}`,
      ),
    });
  }
  if (!directory.isDirectory()) {
    throw failed(coordinate, key);
  }

  const filePath = safeChild(root, `${name}/${key}`, coordinate, key);
  try {
    return await readFile(filePath, 'utf8');
  } catch (error) {
    throw mapIoError(error, {
      coordinate,
      key,
      notFound: new NotFoundError(`Secret '${coordinate}' has no key '${key}'`),
    });
  }
}

function safeChild(
  root: string,
  child: string,
  coordinate: string,
  key: string,
): string {
  try {
    return resolveSafeChildPath(root, child);
  } catch (error) {
    // Name check, not instanceof. A published install can load two copies of
    // @backstage/errors, and the path helper throws the other copy.
    if (NotAllowedError.is(error)) {
      throw error;
    }
    const code = errnoCode(error);
    if (code === 'EACCES' || code === 'EPERM') {
      throw new NotAllowedError(
        `Not allowed to read Secret '${coordinate}' key '${key}'`,
      );
    }
    throw failed(coordinate, key);
  }
}

function mapIoError(
  error: unknown,
  options: { coordinate: string; key: string; notFound: NotFoundError },
): Error {
  const code = errnoCode(error);
  if (code === 'ENOENT') {
    return options.notFound;
  }
  if (code === 'EACCES' || code === 'EPERM') {
    return new NotAllowedError(
      `Not allowed to read Secret '${options.coordinate}' key '${options.key}'`,
    );
  }
  return failed(options.coordinate, options.key);
}

function failed(coordinate: string, key: string): Error {
  return new Error(`Failed to read Secret '${coordinate}' key '${key}'`);
}

function errnoCode(error: unknown): string | undefined {
  if (typeof error === 'object' && error !== null && 'code' in error) {
    const code = (error as { code: unknown }).code;
    if (typeof code === 'string') {
      return code;
    }
  }
  return undefined;
}
