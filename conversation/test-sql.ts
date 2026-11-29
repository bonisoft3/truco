const CONTAINER_TIER = /^-- tier: container\r?\n[\s\S]*?^-- tier: any(?:\r?\n|$)/gm;

/** Strip container-only publication statements so PGlite tests apply local-tier SQL cleanly. */
export const browserTier = (sql: string) => sql.replace(CONTAINER_TIER, "");
