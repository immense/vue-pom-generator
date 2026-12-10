import { createRequire } from "node:module";

const require = createRequire(import.meta.url);

/**
 * The installed package version. Consumers upgrade by changing this version, so the
 * generation cache must treat a different version as different inputs.
 */
export const VUE_POM_GENERATOR_VERSION = (require("../package.json") as { version: string }).version;
