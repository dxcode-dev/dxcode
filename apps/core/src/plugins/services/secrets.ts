import {
  EnvironmentVariableName,
  EnvironmentVariableRepository,
  pluginSecretSource,
} from "@dx/domain";
import { D1Client } from "@effect/sql-d1";
import { Effect, Layer, Option, Schema } from "effect";
import type { Bindings } from "../../http/types.js";
import { loadConfigEncryptionKeyring } from "../../settings/config-encryption.js";
import { decryptEnvironmentVariable } from "../../settings/environment-variables/encryption.js";
import { EnvironmentVariableRepositoryD1 } from "../../settings/environment-variables/repository-d1.js";
import {
  pluginSecretsAllowed,
  readInstallSecret,
} from "../secrets/install-secrets.js";
import type { ServiceInstall } from "./installs.js";

/**
 * The secrets an install's service receives as environment variables: each
 * name `permissions.secrets` grants, read from the install's own scope in
 * Secrets & Env Vars (a personal install: the person's; a workspace
 * install: the workspace's), as the install review listed them. A service
 * has no Thread, so no Project secret is a fallback. A personal secret is
 * skipped when the person's workspace turns personal secrets off for
 * plugins. A name the manifest marks `from: "install"` or `"admin"` comes
 * from the install's own secrets and no other scope. A name with no usable
 * secret is left out.
 */
export const serviceSecrets = async (
  bindings: Bindings,
  db: D1Database,
  install: ServiceInstall,
): Promise<Record<string, string>> => {
  const all = install.code.permissions.secrets;
  if (all.length === 0) return {};
  // A workspace that turns personal secrets off for plugins gives a
  // personal install's service none, its own included.
  if (!(await pluginSecretsAllowed(db, install))) return {};
  // A name the install holds itself comes from its own secrets only.
  const held: Record<string, string> = {};
  const keyring = await Effect.runPromise(
    loadConfigEncryptionKeyring(bindings),
  );
  for (const name of all) {
    const source = pluginSecretSource(install.code.permissions, name);
    if (source === undefined) continue;
    const value = await readInstallSecret(db, keyring, {
      pluginId: install.pluginId,
      name,
      source,
    });
    if (value !== undefined) held[name] = value;
  }
  const names = all.filter(
    (name) => pluginSecretSource(install.code.permissions, name) === undefined,
  );
  if (names.length === 0) return held;

  const own = { scope: install.scope, id: install.targetId } as const;
  const values = await Effect.runPromise(
    Effect.gen(function* () {
      const variables = yield* EnvironmentVariableRepository;
      const keyring = yield* loadConfigEncryptionKeyring(bindings);
      const out: Record<string, string> = {};
      for (const raw of names) {
        const name = Schema.decodeUnknownOption(EnvironmentVariableName)(raw);
        if (Option.isNone(name)) continue;
        const found = yield* variables.findByName(own as never, name.value);
        if (
          Option.isNone(found) ||
          found.value.kind !== "secret" ||
          !found.value.enabled
        )
          continue;
        out[raw] = yield* decryptEnvironmentVariable(
          keyring,
          {
            id: found.value.id,
            target: found.value.target,
            name: found.value.name,
            kind: found.value.kind,
          },
          found.value.envelope,
        );
      }
      return out;
    }).pipe(
      Effect.provide(
        EnvironmentVariableRepositoryD1(db).pipe(
          Layer.provide(D1Client.layer({ db })),
        ),
      ),
    ),
  );
  return { ...values, ...held };
};
