import { fileURLToPath } from "node:url";
import { ESLint } from "eslint";
import { REPO_ROOT } from "./repo-files.js";

const eslint = new ESLint({ cwd: fileURLToPath(REPO_ROOT) });

/**
 * The messages lint gives `code` written in the file at `filePath`, a path from the repo's root.
 * @param {string} code
 * @param {string} filePath
 */
export async function listLintMessages(code, filePath) {
  const [result] = await eslint.lintText(code, {
    filePath: fileURLToPath(new URL(filePath, REPO_ROOT)),
  });
  return result.messages.map(({ message }) => message);
}
