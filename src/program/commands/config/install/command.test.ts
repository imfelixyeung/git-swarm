import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { YAML } from "bun";

const cliPath = join(import.meta.dir, "../../../../cli.ts");

// Mirror the environment `git` exports when executing `git swarm` as a subcommand.
const makeGitEnv = (
    home: string,
    gitExecPath?: string,
): Record<string, string> => ({
    PATH: process.env.PATH ?? "",
    HOME: home,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_AUTHOR_NAME: "Test",
    GIT_AUTHOR_EMAIL: "test@example.com",
    GIT_COMMITTER_NAME: "Test",
    GIT_COMMITTER_EMAIL: "test@example.com",
    GIT_EDITOR: "false",
    GIT_PAGER: "cat",
    GIT_PREFIX: "",
    GIT_SEQUENCE_EDITOR: "false",
    GIT_TERMINAL_PROMPT: "0",
    PAGER: "cat",
    ...(gitExecPath ? { GIT_EXEC_PATH: gitExecPath } : {}),
});

let gitEnv: Record<string, string> = makeGitEnv(process.env.HOME ?? "");

const runGit = async (args: string[], cwd?: string) => {
    const subprocess = Bun.spawn({
        cmd: ["git", ...args],
        cwd,
        env: gitEnv,
        stdout: "pipe",
        stderr: "pipe",
    });
    const [stdout, stderr] = await Promise.all([
        new Response(subprocess.stdout).text(),
        new Response(subprocess.stderr).text(),
    ]);
    const exitCode = await subprocess.exited;
    if (exitCode !== 0) {
        throw new Error(
            `git ${args.join(" ")} failed (${exitCode}): ${stderr || stdout}`,
        );
    }
    return stdout.trim();
};

const runCli = async (cwd: string, args: string[]) => {
    const subprocess = Bun.spawn({
        cmd: [process.execPath, cliPath, ...args],
        cwd,
        env: gitEnv,
        stdout: "pipe",
        stderr: "pipe",
    });
    const [stdout, stderr] = await Promise.all([
        new Response(subprocess.stdout).text(),
        new Response(subprocess.stderr).text(),
    ]);
    const exitCode = await subprocess.exited;
    return { stdout, stderr, exitCode };
};

const runCliWithTty = async (cwd: string, args: string[]) => {
    const chunks: Buffer[] = [];
    let onPtyExit: (() => void) | undefined;
    const ptyExited = new Promise<void>((resolve) => {
        onPtyExit = resolve;
    });
    const subprocess = Bun.spawn({
        cmd: [process.execPath, cliPath, ...args],
        cwd,
        env: gitEnv,
        terminal: {
            cols: 80,
            rows: 24,
            data(_terminal, data) {
                chunks.push(Buffer.from(data));
            },
            exit() {
                onPtyExit?.();
            },
        },
    });
    try {
        const exitCode = await subprocess.exited;
        await Promise.race([ptyExited, Bun.sleep(2000)]);
        return {
            exitCode,
            output: Buffer.concat(chunks).toString("utf8"),
        };
    } finally {
        subprocess.terminal?.close();
    }
};

const exists = async (path: string) =>
    stat(path)
        .then(() => true)
        .catch(() => false);

const createRemote = async (
    baseDir: string,
    name: string,
    defaultBranch: string,
    extraBranches: string[] = [],
) => {
    const workDir = join(baseDir, `${name}-work`);
    const bareDir = join(baseDir, `${name}.git`);
    await mkdir(workDir, { recursive: true });
    await runGit(["init", "-q", "-b", defaultBranch], workDir);
    await writeFile(join(workDir, "branch.txt"), defaultBranch);
    await runGit(["add", "."], workDir);
    await runGit(["commit", "-q", "-m", `init ${defaultBranch}`], workDir);
    for (const branch of extraBranches) {
        await runGit(["checkout", "-q", "-b", branch], workDir);
        await writeFile(join(workDir, "branch.txt"), branch);
        await runGit(["commit", "-q", "-am", branch], workDir);
    }
    await runGit(["checkout", "-q", defaultBranch], workDir);
    await runGit(["clone", "-q", "--bare", workDir, bareDir]);
    await runGit(
        ["symbolic-ref", "HEAD", `refs/heads/${defaultBranch}`],
        bareDir,
    );
    await rm(workDir, { recursive: true, force: true });
    return bareDir;
};

const readConfig = async (dir: string) =>
    YAML.parse(await Bun.file(join(dir, "git-swarm.config.yaml")).text()) as {
        repositories: Array<{
            path: string;
            url?: string | null;
            branch?: string | null;
            environment?: Record<string, string> | null;
        }>;
    };

describe("config init and refresh", () => {
    let root: string;
    let swarmDir: string;
    let remoteA: string;
    let remoteB: string;

    beforeEach(async () => {
        root = await mkdtemp(join(tmpdir(), "git-swarm-config-gen-"));
        gitEnv = makeGitEnv(root, await runGit(["--exec-path"]));
        swarmDir = join(root, "swarm");
        remoteA = await createRemote(root, "remote-a", "main", ["feature/a"]);
        remoteB = await createRemote(root, "remote-b", "trunk", ["dev"]);

        await runGit(["clone", "-q", remoteA, swarmDir]);
        await runGit(["clone", "-q", remoteB, join(swarmDir, "packages/b")]);
        await runGit(["checkout", "-q", "dev"], join(swarmDir, "packages/b"));
        await runGit(["init", "-q", "-b", "main", join(swarmDir, "no-remote")]);
        await runGit(["clone", "-q", remoteA, join(swarmDir, "detached")]);
        await runGit(
            ["checkout", "-q", "--detach"],
            join(swarmDir, "detached"),
        );
    });

    afterEach(async () => {
        await rm(root, { recursive: true, force: true });
    });

    test("config init saves remote url and branch", async () => {
        const { exitCode, stdout } = await runCli(swarmDir, ["config", "init"]);
        expect(exitCode).toBe(0);
        expect(stdout).toContain("created successfully");

        const parsed = await readConfig(swarmDir);
        const byPath = new Map(parsed.repositories.map((r) => [r.path, r]));

        expect(byPath.get(".")).toMatchObject({ url: remoteA, branch: "main" });
        expect(byPath.get("packages/b")).toMatchObject({
            url: remoteB,
            branch: "dev",
        });
        expect(byPath.get("no-remote")?.url).toBeUndefined();
        expect(byPath.get("no-remote")?.branch).toBe("main");
        expect(byPath.get("detached")?.url).toBe(remoteA);
        expect(byPath.get("detached")?.branch).toBeUndefined();
    });

    test("config refresh saves remote url and branch and preserves environment", async () => {
        await writeFile(
            join(swarmDir, "git-swarm.config.yaml"),
            `repositories:
    - path: packages/b
      environment:
          COMPONENT: local_b
    - path: stale-repo
`,
        );
        await rm(join(swarmDir, "no-remote"), { recursive: true, force: true });

        const { exitCode, stdout } = await runCli(swarmDir, [
            "config",
            "refresh",
        ]);
        expect(exitCode).toBe(0);
        expect(stdout).toContain("refreshed successfully");

        const parsed = await readConfig(swarmDir);
        const byPath = new Map(parsed.repositories.map((r) => [r.path, r]));

        expect(byPath.get("packages/b")).toEqual({
            path: "packages/b",
            url: remoteB,
            branch: "dev",
            environment: { COMPONENT: "local_b" },
        });
        expect(byPath.has("stale-repo")).toBe(false);
        expect(byPath.get(".")).toMatchObject({ url: remoteA, branch: "main" });
    });

    test("roundtrip from config init to config install reproduces branches and remotes", async () => {
        // Repos without a remote url cannot be installed, so exclude no-remote.
        await rm(join(swarmDir, "no-remote"), { recursive: true, force: true });

        const { exitCode: initExit } = await runCli(swarmDir, [
            "config",
            "init",
        ]);
        expect(initExit).toBe(0);

        const targetDir = join(root, "roundtrip-target");
        const { exitCode, stdout, stderr } = await runCli(root, [
            "config",
            "install",
            join(swarmDir, "git-swarm.config.yaml"),
            targetDir,
        ]);
        expect(exitCode).toBe(0);
        expect(stderr).toBe("");
        expect(stdout).toContain("Swarm installed");

        expect(await runGit(["branch", "--show-current"], targetDir)).toBe(
            "main",
        );
        expect(
            await runGit(
                ["branch", "--show-current"],
                join(targetDir, "packages/b"),
            ),
        ).toBe("dev");
        expect(
            await runGit(
                ["branch", "--show-current"],
                join(targetDir, "detached"),
            ),
        ).toBe("main");
        expect(
            await runGit(
                ["remote", "get-url", "origin"],
                join(targetDir, "packages/b"),
            ),
        ).toBe(remoteB);
    });
});

describe("config install", () => {
    let root: string;
    let remoteA: string;
    let remoteB: string;
    let remoteC: string;

    beforeEach(async () => {
        root = await mkdtemp(join(tmpdir(), "git-swarm-config-install-"));
        gitEnv = makeGitEnv(root, await runGit(["--exec-path"]));
        remoteA = await createRemote(root, "moodle", "main", [
            "MOODLE_503_STABLE",
        ]);
        remoteB = await createRemote(root, "shortlinks", "trunk", ["dev"]);
        remoteC = await createRemote(root, "wayfinder", "main");
    });

    afterEach(async () => {
        await rm(root, { recursive: true, force: true });
    });

    test("clones repositories to their paths, checks out configured or default branch, and writes config", async () => {
        const configDir = join(root, "configs");
        await mkdir(configDir, { recursive: true });
        await writeFile(
            join(configDir, "my-swarm.yaml"),
            `$schema: https://example.com/schema.json
repositories:
    - path: "."
      url: ${remoteA}
      branch: MOODLE_503_STABLE
    - path: public/local/shortlinks
      url: ${remoteB}
      environment:
          COMPONENT: local_shortlinks
          GIT_SSH_COMMAND: ssh -i /nonexistent-test-key
    - path: public/local/wayfinder
      url: ${remoteC}
      environment:
          COMPONENT: local_wayfinder
options:
    parallel: 4
    where: ""
`,
        );

        const targetArg = "nested/new-swarm";
        const targetDir = join(root, targetArg);
        const { exitCode, stdout, stderr } = await runCli(root, [
            "config",
            "install",
            join("configs", "my-swarm.yaml"),
            targetArg,
        ]);

        expect(exitCode).toBe(0);
        expect(stderr).toBe("");
        expect(stdout).toContain("Swarm installed");

        expect(await runGit(["branch", "--show-current"], targetDir)).toBe(
            "MOODLE_503_STABLE",
        );
        expect(
            await runGit(
                ["branch", "--show-current"],
                join(targetDir, "public/local/shortlinks"),
            ),
        ).toBe("trunk");
        expect(
            await runGit(
                ["branch", "--show-current"],
                join(targetDir, "public/local/wayfinder"),
            ),
        ).toBe("main");
        expect(await runGit(["remote", "get-url", "origin"], targetDir)).toBe(
            remoteA,
        );

        const written = await readConfig(targetDir);
        expect(written.repositories).toHaveLength(3);
        expect(written.repositories[1]?.environment).toEqual({
            COMPONENT: "local_shortlinks",
            GIT_SSH_COMMAND: "ssh -i /nonexistent-test-key",
        });

        // The installed swarm should be immediately usable with git-swarm.
        const status = await runCli(targetDir, ["status"]);
        expect(status.exitCode).toBe(0);
    });

    test("renders SwarmProgressBar on a TTY and clears it before the summary table", async () => {
        const configPath = join(root, "tty.yaml");
        await writeFile(
            configPath,
            `repositories:
    - path: repo-a
      url: ${remoteA}
      branch: MOODLE_503_STABLE
    - path: repo-b
      url: ${remoteB}
    - path: nested/repo-c
      url: ${remoteC}
options:
    parallel: 4
`,
        );
        const targetDir = join(root, "tty-target");

        const { exitCode, output } = await runCliWithTty(root, [
            "config",
            "install",
            configPath,
            targetDir,
        ]);

        const plainOutput = output.replaceAll("\x1b[32m✓\x1b[39m", "✓");
        expect(exitCode).toBe(0);
        expect(output).toContain("\x1b[?25l");
        expect(plainOutput).toContain("[✓✓✓]  3/3");
        expect(output).toContain("\x1b[?25h");
        expect(output).toContain("Swarm installed");
        // Progress bar is stopped (cursor shown) before the summary table.
        expect(output.lastIndexOf("\x1b[?25h")).toBeLessThan(
            output.lastIndexOf("Swarm installed"),
        );
        expect(await exists(join(targetDir, "git-swarm.config.yaml"))).toBe(
            true,
        );
    });

    test("does not render SwarmProgressBar when --no-progress is passed on a TTY", async () => {
        const configPath = join(root, "no-progress.yaml");
        await writeFile(
            configPath,
            `repositories:
    - path: repo-a
      url: ${remoteA}
`,
        );
        const targetDir = join(root, "no-progress-target");

        const { exitCode, output } = await runCliWithTty(root, [
            "--no-progress",
            "config",
            "install",
            configPath,
            targetDir,
        ]);

        expect(exitCode).toBe(0);
        expect(output).not.toContain("\x1b[?25l");
        expect(output).toContain("Swarm installed");
    });

    test("shows failed repo in progress bar and restores cursor on clone error", async () => {
        const configPath = join(root, "tty-error.yaml");
        await writeFile(
            configPath,
            `repositories:
    - path: good
      url: ${remoteA}
    - path: bad
      url: ${remoteB}
      branch: does-not-exist
options:
    parallel: 2
`,
        );
        const targetDir = join(root, "tty-error-target");

        const { exitCode, output } = await runCliWithTty(root, [
            "config",
            "install",
            configPath,
            targetDir,
        ]);

        expect(exitCode).toBe(1);
        expect(output).toContain("\x1b[?25l");
        expect(output).toContain("⚠");
        expect(output).toContain("does-not-exist");
        expect(output).toContain("failed");
        expect(output).toContain("\x1b[?25h");
        expect(await exists(join(targetDir, "git-swarm.config.yaml"))).toBe(
            false,
        );
    });

    test("exits with error and does not clone anything when any repo is missing url", async () => {
        const configPath = join(root, "missing-url.yaml");
        await writeFile(
            configPath,
            `repositories:
    - path: valid-first
      url: ${remoteA}
      branch: MOODLE_503_STABLE
    - path: missing-url
    - path: empty-url
      url: ""
    - path: null-url
      url: null
`,
        );
        const targetDir = join(root, "should-not-exist");

        const { exitCode, stdout, stderr } = await runCli(root, [
            "config",
            "install",
            configPath,
            targetDir,
        ]);

        expect(exitCode).not.toBe(0);
        const output = stdout + stderr;
        expect(output).toContain("missing a remote url");
        expect(output).toContain("missing-url");
        expect(output).toContain("empty-url");
        expect(output).toContain("null-url");
        expect(await exists(targetDir)).toBe(false);
    });

    test("exits with error when a configured branch does not exist", async () => {
        const configPath = join(root, "bad-branch.yaml");
        await writeFile(
            configPath,
            `repositories:
    - path: good
      url: ${remoteA}
    - path: bad
      url: ${remoteB}
      branch: does-not-exist
`,
        );
        const targetDir = join(root, "partial-target");

        const { exitCode } = await runCli(root, [
            "config",
            "install",
            configPath,
            targetDir,
        ]);

        expect(exitCode).toBe(1);
        expect(await exists(join(targetDir, "good/.git"))).toBe(true);
        expect(await exists(join(targetDir, "git-swarm.config.yaml"))).toBe(
            false,
        );
    });

    test("exits with error when config file does not exist", async () => {
        const targetDir = join(root, "no-config-target");
        const { exitCode, stderr } = await runCli(root, [
            "config",
            "install",
            "does-not-exist.yaml",
            targetDir,
        ]);
        expect(exitCode).toBe(1);
        expect(stderr).toContain("Config file not found");
        expect(await exists(targetDir)).toBe(false);
    });

    test("rejects repository paths that escape the target directory", async () => {
        const configPath = join(root, "escape.yaml");
        await writeFile(
            configPath,
            `repositories:
    - path: ../escaped-repo
      url: ${remoteA}
`,
        );
        const targetDir = join(root, "escape-target");
        const { exitCode, stderr } = await runCli(root, [
            "config",
            "install",
            configPath,
            targetDir,
        ]);
        expect(exitCode).toBe(1);
        expect(stderr).toContain("escapes the install directory");
        expect(await exists(join(root, "escaped-repo"))).toBe(false);
    });
});
