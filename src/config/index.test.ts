import { describe, expect, test } from "bun:test";
import { configSchema } from "./index";

describe("configSchema", () => {
    test("accepts non-url branch names and git ssh or local path urls", async () => {
        const result = await configSchema.safeParseAsync({
            repositories: [
                {
                    path: ".",
                    url: "git@github.com:owner/repo.git",
                    branch: "MOODLE_503_STABLE",
                },
                {
                    path: "apps/web",
                    url: "https://github.com/owner/repo.git",
                    branch: "feature/my-branch",
                },
                { path: "local", url: "/tmp/repos/local.git" },
            ],
        });
        expect(result.success).toBe(true);
    });

    test("allows url and branch to be omitted or null", async () => {
        const result = await configSchema.safeParseAsync({
            repositories: [
                { path: "a" },
                { path: "b", url: null, branch: null },
            ],
        });
        expect(result.success).toBe(true);
    });
});
