// Gives the accounts service the EMAIL_KEY secret it hashes each email under, made here at random
// and never printed, so only the service ever holds it.
import { fileURLToPath } from "node:url";
import { readCommandLine } from "./channels.mjs";
import { createSecretText } from "./secret-text.mjs";
import { createSecretsClient } from "./worker-secrets.mjs";

const SECRET_NAME = "EMAIL_KEY";
const SERVICE = "accounts";

/**
 * @param {object} options
 * @param {string} [options.channel] The channel whose accounts Worker gets the key.
 * @param {typeof fetch} [options.fetchImpl]
 * @param {NodeJS.ProcessEnv} [options.env]
 * @param {typeof console.log} [options.log]
 */
export async function setEmailKey({
  channel = "production",
  fetchImpl = fetch,
  env = process.env,
  log = console.log,
}) {
  const secrets = createSecretsClient({ app: SERVICE, channel, fetchImpl, env, log });
  await secrets.putLastingSecret(
    SECRET_NAME,
    createSecretText(),
    "Every email kept is a hash under it, so a new one would lose every account's email.",
  );
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  Promise.resolve()
    .then(() => setEmailKey({ channel: readCommandLine(process.argv.slice(2)).channel }))
    .catch((error) => {
      console.error(error.message);
      process.exit(1);
    });
}
