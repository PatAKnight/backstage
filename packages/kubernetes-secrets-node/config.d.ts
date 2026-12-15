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

export interface Config {
  /**
   * Secret providers read by backend plugins through the secrets service.
   *
   * @visibility backend
   */
  secrets?: {
    /**
     * Configured secret providers, selected by provider id.
     *
     * @visibility backend
     */
    providers?: {
      /**
       * Reads a key from a Kubernetes Secret.
       *
       * @visibility backend
       */
      kubernetes?: {
        /**
         * Directory mount of Kubernetes Secrets in the pod namespace.
         *
         * Each Secret is a subdirectory of `root`, and each key is a file in
         * that subdirectory. The mount has to be a directory. A subPath mount
         * is not updated when the Secret changes.
         *
         * Omit this block to read Secrets through the Kubernetes API instead.
         * A present block that is missing `root` or `namespace` fails startup.
         *
         * @visibility backend
         */
        mount?: {
          /**
           * Absolute path of the directory that contains one subdirectory per Secret.
           *
           * @visibility backend
           */
          root: string;

          /**
           * Namespace of the mounted Secrets. This is the pod namespace.
           * References to any other namespace are rejected.
           *
           * @visibility backend
           */
          namespace: string;
        };
      };
    };
  };
}
