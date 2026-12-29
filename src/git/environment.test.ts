import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const cliPath = join(import.meta.dir, "../cli.ts");

const runCli = async (
    cwd: string,
    args: string[],
    extraEnv: Record<string, string> = {},
) => {
    const subprocess = Bun.spawn({
        cmd: ["bun", cliPath, ...args],
        cwd,
        stdout: "pipe",
        stderr: "pipe",
        env: {
            PATH: process.env.PATH ?? "",
            HOME: process.env.HOME ?? "",
            ...extraEnv,
        },
    });
    const [stdout, stderr] = await Promise.all([
        new Response(subprocess.stdout).text(),
        new Response(subprocess.stderr).text(),
    ]);
    const exitCode = await subprocess.exited;
    return { stdout, stderr, exitCode };
};

const configWithEnvironments = `options:
    parallel: 1
    where: ""
repositories:
    - path: "repo-a"
      environment:
          CUSTOM_ENV: "test"
          GIT_TRACE: "1"
    - path: "repo-b"
      environment:
          CUSTOM_ENV: "prod"
`;

describe("repository environment", () => {
    let root: string;

    beforeEach(async () => {
        root = await mkdtemp(join(tmpdir(), "git-swarm-env-"));
        for (const name of ["repo-a", "repo-b"]) {
            const dir = join(root, name);
            await mkdir(dir);
            const init = Bun.spawn(["git", "init", "-q"], {
                cwd: dir,
                stdout: "pipe",
                stderr: "pipe",
            });
            await init.exited;
        }
        await writeFile(
            join(root, "git-swarm.config.yaml"),
            configWithEnvironments,
        );
    });

    afterEach(async () => {
        await rm(root, { recursive: true, force: true });
    });

    test("injects custom env into exec and filters with --where", async () => {
        const { stdout, exitCode } = await runCli(root, [
            "--where",
            "environment.CUSTOM_ENV == 'test'",
            "exec",
            "sh",
            "-c",
            "echo ENV=$CUSTOM_ENV",
        ]);
        expect(exitCode).toBe(0);
        expect(stdout).toContain("✓ repo-a");
        expect(stdout).toContain("ENV=test");
        expect(stdout).not.toContain("repo-b");
        expect(stdout).not.toContain("ENV=prod");
    });

    test("passes custom env to git commands", async () => {
        const { stdout } = await runCli(root, [
            "--where",
            "environment.CUSTOM_ENV == 'test'",
            "checkout",
            "does-not-exist",
        ]);
        expect(stdout).toContain("✗ repo-a");
        expect(stdout).toContain(
            "trace: built-in: git checkout does-not-exist",
        );
        expect(stdout).not.toContain("repo-b");
    });

    test("config refresh preserves environments for remaining repos", async () => {
        await rm(join(root, "repo-b"), { recursive: true, force: true });
        const { exitCode, stdout } = await runCli(root, ["config", "refresh"]);
        expect(exitCode).toBe(0);
        expect(stdout).toContain("refreshed successfully");

        const yaml = await Bun.file(join(root, "git-swarm.config.yaml")).text();
        expect(yaml).toContain("CUSTOM_ENV: test");
        expect(yaml).toContain('GIT_TRACE: "1"');
        expect(yaml).not.toContain("repo-b");
    });

    test("config refresh does not drop repos excluded by the configured where filter", async () => {
        await writeFile(
            join(root, "git-swarm.config.yaml"),
            `options:
    parallel: 1
    where: "environment.CUSTOM_ENV == 'test'"
repositories:
    - path: repo-a
      environment:
          CUSTOM_ENV: test
    - path: repo-b
`,
        );
        const { exitCode } = await runCli(root, ["config", "refresh"]);
        expect(exitCode).toBe(0);

        const yaml = await Bun.file(join(root, "git-swarm.config.yaml")).text();
        expect(yaml).toContain("repo-a");
        expect(yaml).toContain("repo-b");
        expect(yaml).toContain("CUSTOM_ENV: test");
    });

    test("works when invoked via git subcommand environment and with GIT_SSH_COMMAND", async () => {
        await writeFile(
            join(root, "git-swarm.config.yaml"),
            `repositories:
    - path: repo-a
      environment:
          GIT_SSH_COMMAND: ssh -i /nonexistent-key
          CUSTOM_ENV: from-config
`,
        );
        const gitExecPath = (
            await new Response(
                Bun.spawn(["git", "--exec-path"], {
                    stdout: "pipe",
                }).stdout,
            ).text()
        ).trim();
        const gitSubcommandEnv = {
            GIT_EXEC_PATH: gitExecPath,
            GIT_EDITOR: "false",
            GIT_PAGER: "cat",
            GIT_SEQUENCE_EDITOR: "false",
            GIT_PREFIX: "",
            GIT_TERMINAL_PROMPT: "0",
            PAGER: "cat",
        };

        const status = await runCli(root, ["status"], gitSubcommandEnv);
        expect(status.exitCode).toBe(0);
        expect(status.stdout).toContain("repo-a");

        const exec = await runCli(
            root,
            ["exec", "sh", "-c", "echo CUSTOM=$CUSTOM_ENV"],
            gitSubcommandEnv,
        );
        expect(exec.exitCode).toBe(0);
        expect(exec.stdout).toContain("CUSTOM=from-config");
    });
});
