/**
 * Re-encrypt keychain secrets (`reactory_user_keychain_secrets`) under the active key.
 *
 * Run through `bin/rotate-user-secrets.sh`; see "Re-encrypting stored
 * secrets" in docs/ENVIRONMENT_CONFIGURATION.md. Dry run by default: nothing
 * is written without `--apply`.
 *
 *   bin/rotate-user-secrets.sh                 # report what would change
 *   bin/rotate-user-secrets.sh --apply         # re-encrypt
 *   bin/rotate-user-secrets.sh --apply --json  # machine-readable summary
 *
 * The keyring is read once from REACTORY_SECRET_KEYS (or the
 * REACTORY_CREDENTIAL_KEY fallback), exactly as the server reads it. The
 * database is the one in MONGOOSE, the URI the server itself uses, with the
 * same REACTORY_MONGO_* TLS options.
 *
 * Output never contains a secret value, a ciphertext or a key. Exit codes:
 * 0 done (or nothing to do), 1 some records could not be decrypted, 2 the
 * keyring or the database could not be opened, or a bad argument.
 *
 * Safe to re-run: records already under the active key are left alone, and a
 * record the user replaces while the script runs is not overwritten.
 */
import mongoose from 'mongoose';
// Relative imports only: this runs under plain ts-node (bin/rotate-user-secrets.sh),
// where the @reactory/server-core alias is not registered.
import { mongoClientOptions } from '../../src/database/connectionOptions';
import { loadSecretKeyring, SecretCryptoError } from '../../src/security/secretCrypto';
import UserSecret, { IUserSecretDocument } from '../../src/modules/reactory-core/models/UserSecret';
import { rotateUserSecrets } from '../../src/modules/reactory-core/services/Keychain/rotation';

interface Options {
  apply: boolean;
  json: boolean;
  batchSize: number;
  quiet: boolean;
}

const printUsage = () => {
  process.stdout.write(
    [
      'Usage: bin/rotate-user-secrets.sh [--apply] [--json] [--quiet] [--batch-size=N] [--env-file=<file>]',
      '',
      '  --apply         Write the re-encrypted records. Without it nothing is written.',
      '  --json          Print the summary as JSON.',
      '  --quiet         Do not print a line per record.',
      '  --batch-size=N  Records read per query (default 100).',
      '  --env-file=<f>  Environment file (default: ./.env when present).',
      '',
    ].join('\n'),
  );
};

const parseArgs = (argv: string[]): Options => {
  const options: Options = { apply: false, json: false, batchSize: 100, quiet: false };
  argv.forEach((arg) => {
    if (arg === '--apply') options.apply = true;
    else if (arg === '--json') options.json = true;
    else if (arg === '--quiet') options.quiet = true;
    else if (arg.startsWith('--batch-size=')) {
      const size = Number(arg.slice('--batch-size='.length));
      if (!Number.isInteger(size) || size < 1) throw new Error(`Invalid batch size: ${arg}`);
      options.batchSize = size;
    } else if (arg === '--help' || arg === '-h') {
      printUsage();
      process.exit(0);
    } else {
      throw new Error(`Unrecognised argument: ${arg}`);
    }
  });
  return options;
};

const main = async (): Promise<number> => {
  let options: Options;
  try {
    options = parseArgs(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(`${(error as Error).message}\n`);
    printUsage();
    return 2;
  }

  let keyring;
  try {
    keyring = loadSecretKeyring(process.env);
  } catch (error) {
    // secretCrypto messages name variables and key ids, never keys.
    process.stderr.write(`Keyring: ${(error as Error).message}\n`);
    return 2;
  }

  const uri = process.env.MONGOOSE;
  if (!uri) {
    process.stderr.write('MONGOOSE is not set: it must hold the server\'s MongoDB connection string.\n');
    return 2;
  }

  let connection: mongoose.Connection | null = null;
  try {
    connection = await mongoose
      .createConnection(uri, { serverSelectionTimeoutMS: 15_000, ...mongoClientOptions(process.env) })
      .asPromise();
  } catch (error) {
    process.stderr.write(`Could not connect to MongoDB: ${(error as Error).message}\n`);
    return 2;
  }

  try {
    const model = connection.model<IUserSecretDocument>(
      'UserSecret',
      UserSecret.schema,
      UserSecret.collection.collectionName,
    );
    if (!options.json) {
      process.stdout.write(
        `${options.apply ? 'Re-encrypting' : 'Dry run: checking'} keychain secrets under active key "${keyring.activeKid}" ` +
          `(keyring from ${keyring.source}: ${keyring.kids.join(', ')}).\n`,
      );
    }
    const result = await rotateUserSecrets({
      model: model as any,
      keyring,
      apply: options.apply,
      batchSize: options.batchSize,
      log: options.quiet || options.json ? undefined : (line) => process.stdout.write(`  ${line}\n`),
    });

    if (options.json) {
      process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    } else {
      const kids = Object.entries(result.byKid).map(([kid, count]) => `${kid}: ${count}`).join(', ') || 'none';
      process.stdout.write(
        [
          `Scanned ${result.scanned} (${kids}).`,
          `Already current: ${result.current}.`,
          `${options.apply ? 'Re-encrypted' : 'Would re-encrypt'}: ${result.rotated}.`,
          `Changed while running, left alone: ${result.skipped}.`,
          `Could not be decrypted: ${result.failed.length}.`,
          '',
        ].join('\n'),
      );
      result.failed.forEach((failure) => {
        process.stdout.write(
          `  ${failure.id} user ${failure.userId} client ${failure.clientId} "${failure.name}" kid ${failure.kid}: ${failure.code}\n`,
        );
      });
      if (!options.apply && result.rotated > 0) {
        process.stdout.write('Nothing was written. Run again with --apply to re-encrypt.\n');
      }
    }
    return result.failed.length > 0 ? 1 : 0;
  } catch (error) {
    const code = error instanceof SecretCryptoError ? ` (${error.code})` : '';
    process.stderr.write(`Rotation stopped${code}: ${(error as Error).message}\n`);
    return 2;
  } finally {
    await connection.close().catch(() => undefined);
  }
};

main().then(
  (code) => process.exit(code),
  (error) => {
    process.stderr.write(`Rotation failed: ${(error as Error)?.message ?? String(error)}\n`);
    process.exit(2);
  },
);
