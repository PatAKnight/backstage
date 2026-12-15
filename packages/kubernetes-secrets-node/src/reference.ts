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

import { InputError } from '@backstage/errors';
import type { JsonObject } from '@backstage/types';

/** DNS-1123 label, including the 63-character limit. */
const DNS_1123_LABEL = /^[a-z0-9]([-a-z0-9]{0,61}[a-z0-9])?$/;

/** DNS-1123 subdomain, including the 253-character limit. */
const DNS_1123_SUBDOMAIN =
  /^[a-z0-9]([-a-z0-9]{0,61}[a-z0-9])?(\.[a-z0-9]([-a-z0-9]{0,61}[a-z0-9])?)*$/;

/**
 * Kubernetes Secret key character class. `.` and `..` also match this pattern,
 * so those two names are rejected separately.
 */
const SECRET_KEY = /^[-._a-zA-Z0-9]{1,253}$/;

const REFERENCE_FIELDS = new Set(['namespace', 'name', 'key']);

/**
 * A Kubernetes Secret key coordinate shared by mount mode and API mode.
 *
 * @internal
 */
export interface KubernetesSecretReference {
  namespace: string;
  name: string;
  key: string;
}

/**
 * Validates a provider reference. Field names may appear in the error.
 * The secret value never does, because this function only sees the coordinate.
 */
export function parseKubernetesSecretReference(
  reference: JsonObject,
): KubernetesSecretReference {
  if (!isPlainObject(reference)) {
    throw new InputError('Kubernetes secret reference must be an object');
  }

  const unexpected = Object.keys(reference)
    .filter(key => !REFERENCE_FIELDS.has(key))
    .sort();
  if (unexpected.length > 0) {
    throw new InputError(
      `Unexpected field '${unexpected.join(
        "', '",
      )}' in Kubernetes secret reference`,
    );
  }

  return {
    namespace: readDns1123Label(reference.namespace, 'namespace'),
    name: readDns1123Subdomain(reference.name, 'name'),
    key: readSecretKey(reference.key),
  };
}

/**
 * Checks a configured namespace with the same rules as a reference namespace.
 * Startup uses this so a bad install fails before the first resolve.
 */
export function assertDns1123Label(value: string, description: string): void {
  if (!DNS_1123_LABEL.test(value)) {
    throw new InputError(`${description} must be a DNS-1123 label`);
  }
}

function readDns1123Label(value: unknown, field: string): string {
  const text = readString(value, field);
  if (!DNS_1123_LABEL.test(text)) {
    throw new InputError(
      `Kubernetes secret reference field '${field}' must be a DNS-1123 label`,
    );
  }
  return text;
}

function readDns1123Subdomain(value: unknown, field: string): string {
  const text = readString(value, field);
  if (text.length > 253 || !DNS_1123_SUBDOMAIN.test(text)) {
    throw new InputError(
      `Kubernetes secret reference field '${field}' must be a DNS-1123 subdomain`,
    );
  }
  return text;
}

function readSecretKey(value: unknown): string {
  const text = readString(value, 'key');
  if (text === '.' || text === '..' || !SECRET_KEY.test(text)) {
    throw new InputError(
      "Kubernetes secret reference field 'key' must match [-._a-zA-Z0-9]+ and must not be '.' or '..'",
    );
  }
  return text;
}

function readString(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.length === 0) {
    throw new InputError(
      `Kubernetes secret reference field '${field}' must be a non-empty string`,
    );
  }
  if (value.length > 253) {
    throw new InputError(
      `Kubernetes secret reference field '${field}' must be at most 253 characters`,
    );
  }
  return value;
}

function isPlainObject(value: unknown): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
