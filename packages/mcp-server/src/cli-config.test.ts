import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { resolveCliEnv } from "./cli-config.js";

describe("CLI environment", () => {
  it("reads SILGORI_* variables", () => {
    const resolved = resolveCliEnv(
      {
        SILGORI_DATA_FILE: "/tmp/silgori.json",
        SILGORI_TOKEN: "new-token",
        SILGORI_ALLOWED_ORIGINS: "https://a.example, https://b.example",
      },
      "/home/test",
    );
    expect(resolved).toEqual({
      dataFile: "/tmp/silgori.json",
      token: "new-token",
      allowedOrigins: ["https://a.example", "https://b.example"],
    });
  });

  it("defaults to a separate store in the Silgori home directory", () => {
    expect(resolveCliEnv({}, "/home/test")).toEqual({
      dataFile: join("/home/test", ".silgori", "store.json"),
      token: undefined,
      allowedOrigins: [],
    });
  });
});
