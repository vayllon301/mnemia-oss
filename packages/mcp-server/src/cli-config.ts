import { homedir } from "node:os";
import { join } from "node:path";

export interface ResolvedCliEnv {
  dataFile: string;
  token: string | undefined;
  allowedOrigins: string[];
}

export function resolveCliEnv(
  env: NodeJS.ProcessEnv = process.env,
  home: string = homedir(),
): ResolvedCliEnv {
  const dataFile = env.SILGORI_DATA_FILE || join(home, ".silgori", "store.json");
  const token = env.SILGORI_TOKEN || undefined;
  const rawOrigins = env.SILGORI_ALLOWED_ORIGINS ?? "";
  const allowedOrigins = rawOrigins
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  return { dataFile, token, allowedOrigins };
}
