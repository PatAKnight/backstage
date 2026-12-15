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

import type { RootConfigService } from '@backstage/backend-plugin-api';
import { isAbsolute } from 'node:path';
import { assertDns1123Label } from './reference';

/** @internal */
export interface KubernetesMountConfig {
  root: string;
  namespace: string;
}

const MOUNT_PATH = 'secrets.providers.kubernetes.mount';

/**
 * Reads mount mode settings.
 *
 * A missing block selects API mode, so this returns undefined. A present
 * block is mount mode. An incomplete block fails startup, because treating
 * it as API mode would hide a typo in the mount config.
 */
export function readKubernetesMountConfig(
  config: RootConfigService,
): KubernetesMountConfig | undefined {
  const mount = config
    .getOptionalConfig('secrets.providers.kubernetes')
    ?.getOptionalConfig('mount');
  if (!mount) {
    return undefined;
  }

  const root = mount.getOptionalString('root');
  const namespace = mount.getOptionalString('namespace');
  if (!root || !namespace) {
    const missing = [
      ...(root ? [] : [`${MOUNT_PATH}.root`]),
      ...(namespace ? [] : [`${MOUNT_PATH}.namespace`]),
    ];
    throw new Error(
      `Missing required config value at '${missing.join("' and '")}'`,
    );
  }

  if (!isAbsolute(root)) {
    throw new Error(`'${MOUNT_PATH}.root' must be an absolute path`);
  }

  try {
    assertDns1123Label(namespace, `'${MOUNT_PATH}.namespace'`);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(message);
  }

  return { root, namespace };
}
