import {
  EnvironmentVariableId,
  EnvironmentVariableRepository,
  type ModelConnectionTarget,
} from "@dx/domain";
import { Effect, Schema } from "effect";
import type { Bindings } from "../../http/types.js";
import { decodeD1Binding } from "../../persistence/d1-binding.js";
import {
  decryptEnvironmentVariable,
  loadConfigEncryptionKeyring,
} from "../environment-variables/encryption.js";
import { EnvironmentVariableRepositoryD1 } from "../environment-variables/repository-d1.js";

/**
 * The value of a dx secret of the connection's own scope, to use as a model
 * connection's key: how an agent adds a key through manage_dx without ever
 * seeing it (the owner types the secret on a card first). Undefined when
 * the reference names no turned-on secret there. The value is copied into
 * the connection's own credential, so a later change to the secret does not
 * change the connection.
 */
export const secretApiKey = (
  env: Pick<Bindings, "DB" | "DX_CONFIG_ENCRYPTION_KEYS">,
  target: ModelConnectionTarget,
  secretId: string,
): Promise<string | undefined> =>
  Effect.runPromise(
    Effect.gen(function* () {
      const db = yield* decodeD1Binding(env.DB);
      const variable = yield* Effect.gen(function* () {
        const repository = yield* EnvironmentVariableRepository;
        return yield* repository.find(
          target,
          yield* Schema.decodeUnknownEffect(EnvironmentVariableId)(secretId),
        );
      }).pipe(Effect.provide(EnvironmentVariableRepositoryD1(db)));
      if (variable.kind !== "secret" || !variable.enabled) return undefined;
      const keyring = yield* loadConfigEncryptionKeyring(env);
      const value = yield* decryptEnvironmentVariable(
        keyring,
        {
          id: variable.id,
          target: variable.target,
          name: variable.name,
          kind: variable.kind,
        },
        variable.envelope,
      );
      return String(value);
    }).pipe(Effect.orElseSucceed(() => undefined)),
  );
