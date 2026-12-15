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

import { ServiceUnavailableError } from '@backstage/errors';
import type {
  Observable as KubernetesObservable,
  ObservableMiddleware,
  RequestContext,
  ResponseContext,
} from '@kubernetes/client-node';
import { accessSync, constants } from 'node:fs';
import { join } from 'node:path';

/**
 * How long one Secrets API request may run before it is aborted.
 * client-node 1.4 has no timeout option. The request middleware sets
 * `AbortSignal.timeout` on the fetch signal instead.
 */
const KUBERNETES_API_TIMEOUT_MS = 10_000;

const SERVICE_ACCOUNT_TOKEN_PATH =
  '/var/run/secrets/kubernetes.io/serviceaccount/token';

const NO_KUBERNETES_CONFIGURATION = 'no Kubernetes configuration found';

/** @internal */
export interface KubernetesSecretApi {
  readNamespacedSecret(
    request: { name: string; namespace: string },
    options?: { timeoutMs?: number },
  ): Promise<{ data?: { [key: string]: string } }>;
}

/**
 * Sources `KubeConfig.loadFromDefault` consults, in the same order.
 * When none of them exist, that method installs a fake cluster at
 * `http://localhost:8080` and does not throw. Callers check this first.
 *
 * @internal
 */
export interface KubernetesConfigSources {
  kubeconfig: string | undefined;
  homeDir: string | undefined;
  /**
   * Extra home directories that can hold `.kube/config`.
   * On Windows this is `%USERPROFILE%` and `%HOMEDRIVE%%HOMEPATH%`, which
   * `loadFromDefault` checks when `HOME` is unset. A WSL-only kubeconfig is
   * not one of these. Set `KUBECONFIG` for that case.
   */
  otherHomeDirs?: string[];
  tokenPath: string;
}

/**
 * One in-flight client load for the whole backend.
 *
 * A rejected load is dropped so the next resolve tries again. A successful
 * load is kept. Two overlapping callers share the same promise.
 *
 * @internal
 */
export class LazyKubernetesClient {
  private pending: Promise<KubernetesSecretApi> | undefined;

  constructor(
    private readonly load: () => Promise<KubernetesSecretApi> = loadKubernetesSecretApi,
  ) {}

  get(): Promise<KubernetesSecretApi> {
    if (this.pending) {
      return this.pending;
    }
    const attempt = this.load().then(
      client => client,
      error => {
        if (this.pending === attempt) {
          this.pending = undefined;
        }
        throw error;
      },
    );
    this.pending = attempt;
    return attempt;
  }
}

/**
 * Returns the missing-config error when `loadFromDefault` would fall back
 * to `http://localhost:8080`. A real kubeconfig that uses that URL still
 * loads, because this checks the sources rather than the server address.
 *
 * @internal
 */
export function missingKubernetesConfiguration(
  sources: KubernetesConfigSources = currentKubernetesConfigSources(),
): ServiceUnavailableError | undefined {
  if (sources.kubeconfig && sources.kubeconfig.length > 0) {
    return undefined;
  }
  const homes = [sources.homeDir, ...(sources.otherHomeDirs ?? [])];
  if (homes.some(home => kubeconfigExists(home))) {
    return undefined;
  }
  if (fileExists(sources.tokenPath)) {
    return undefined;
  }
  return new ServiceUnavailableError(NO_KUBERNETES_CONFIGURATION);
}

function currentKubernetesConfigSources(): KubernetesConfigSources {
  return {
    kubeconfig: process.env.KUBECONFIG,
    homeDir: process.env.HOME,
    otherHomeDirs: windowsHomeDirs(),
    tokenPath: SERVICE_ACCOUNT_TOKEN_PATH,
  };
}

/**
 * Homes `findHomeDir` searches on Windows besides `HOME`.
 * This does not spawn `wsl.exe`. A kubeconfig that exists only inside WSL
 * still needs `KUBECONFIG`.
 */
function windowsHomeDirs(): string[] {
  if (process.platform !== 'win32') {
    return [];
  }
  const fromDrive =
    process.env.HOMEDRIVE && process.env.HOMEPATH
      ? join(process.env.HOMEDRIVE, process.env.HOMEPATH)
      : undefined;
  return [process.env.USERPROFILE, fromDrive].filter((dir): dir is string =>
    Boolean(dir),
  );
}

function kubeconfigExists(homeDir: string | undefined): boolean {
  if (!homeDir) {
    return false;
  }
  return fileExists(join(homeDir, '.kube', 'config'));
}

/** @internal */
export async function loadKubernetesSecretApi(): Promise<KubernetesSecretApi> {
  const missing = missingKubernetesConfiguration();
  if (missing) {
    throw missing;
  }

  const client = await import('@kubernetes/client-node');
  const kubeConfig = new client.KubeConfig();
  try {
    kubeConfig.loadFromDefault();
  } catch (error) {
    throw kubeconfigLoadError(error);
  }

  let api: InstanceType<typeof client.CoreV1Api>;
  try {
    api = kubeConfig.makeApiClient(client.CoreV1Api);
  } catch (error) {
    throw kubeconfigLoadError(error);
  }

  return {
    readNamespacedSecret(request, options) {
      const timeoutMs = options?.timeoutMs ?? KUBERNETES_API_TIMEOUT_MS;
      return api.readNamespacedSecret(request, {
        middleware: [requestTimeout(client.Observable, timeoutMs)],
      });
    },
  };
}

/**
 * client-node's middleware runner expects its own `Observable`, whose
 * `pipe` calls `toPromise()`. A native `Promise` does not have that method.
 */
function requestTimeout(
  Observable: new <T>(promise: Promise<T>) => KubernetesObservable<T>,
  timeoutMs: number,
): ObservableMiddleware {
  return {
    pre(context: RequestContext) {
      context.setSignal(AbortSignal.timeout(timeoutMs));
      return new Observable(Promise.resolve(context));
    },
    post(context: ResponseContext) {
      return new Observable(Promise.resolve(context));
    },
  };
}

function kubeconfigLoadError(error: unknown): ServiceUnavailableError {
  const code = errnoCode(error);
  const suffix = code ? ` (${code})` : '';
  return new ServiceUnavailableError(
    `Kubernetes configuration could not be loaded${suffix}`,
  );
}

function errnoCode(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null || !('code' in error)) {
    return undefined;
  }
  const code = (error as { code: unknown }).code;
  if (typeof code === 'string' && /^[A-Z][A-Z0-9_]*$/.test(code)) {
    return code;
  }
  return undefined;
}

function fileExists(filePath: string): boolean {
  try {
    accessSync(filePath, constants.F_OK);
    return true;
  } catch {
    return false;
  }
}
