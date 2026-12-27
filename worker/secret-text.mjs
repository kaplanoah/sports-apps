import { randomBytes } from "node:crypto";

/** A new random 256-bit secret, as text a Worker's secret can hold. */
export const createSecretText = () => randomBytes(32).toString("base64url");
