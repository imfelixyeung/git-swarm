import { mkdir } from "node:fs/promises";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { YAML } from "bun";
import { Command } from "commander";
import dedent from "dedent";
import pLimit from "p-limit";
import {
    CONFIG_FILE_NAME,
    configSchema,
    defaultConfig,
    type GitSwarmConfig,
} from "@/config";
import type { GitRepository } from "@/git/discover";
import { createRepoGit } from "@/git/environment";
import { getProgramOptions } from "@/program";
import { toParallel } from "@/program/options/parallel";
import { c } from "@/utils/colour";
import { catchError, formatRepoError } from "@/utils/error";
import { SwarmProgressBar } from "@/utils/swarm-progress-bar";
import { CliTable } from "@/utils/table";

type RepositoryConfig = NonNullable<GitSwarmConfig["repositories"]>[number];

type InstallableRepository = RepositoryConfig & { url: string };

export const installCommand = new Command("install")
    .description(
        dedent`
            Installs a git swarm from a config yaml file into a directory.
            Clones each repository into its configured path and checks out the
            configured branch (or the repository's default branch when omitted).
        `,
    )
    .argument("<config>", "path to the git swarm config yaml file")
    .argument("<directory>", "directory to install the swarm into")
    .action(async (configPathArg: string, directoryArg: string) => {
        const cwd = process.cwd();
        const configPath = resolve(cwd, configPathArg);
        const targetRoot = resolve(cwd, directoryArg);

        const configFile = Bun.file(configPath);
        if (!(await configFile.exists())) {
            console.error(c.red(`Config file not found: ${configPathArg}`));
            process.exit(1);
        }

        let rawConfig: unknown;
        try {
            rawConfig = YAML.parse(await configFile.text());
        } catch (error) {
            console.error(
                c.red(
                    `Failed to parse YAML in "${configPathArg}": ${catchError(error).message}`,
                ),
            );
            process.exit(1);
        }

        const parsed = await configSchema.safeParseAsync(rawConfig);
        if (!parsed.success) {
            console.error(
                c.red(`Invalid git swarm config in "${configPathArg}":`),
            );
            console.error(parsed.error.message);
            process.exit(1);
        }

        const swarmConfig = parsed.data;
        const repositories = swarmConfig.repositories ?? [];

        const missingUrlRepos = repositories.filter(
            (repo) => !repo.url?.trim(),
        );
        if (missingUrlRepos.length > 0) {
            console.error(
                c.red(
                    `Cannot install swarm: ${missingUrlRepos.length} ${missingUrlRepos.length === 1 ? "repository is" : "repositories are"} missing a remote url:`,
                ),
            );
            for (const repo of missingUrlRepos) {
                console.error(`  ${c.red("✗")} ${repo.path}`);
            }
            console.error(
                `${c.gray("Hint:")} Add a ${c.bold("url")} to each repository in the config before installing`,
            );
            process.exit(1);
        }

        const items = repositories
            .filter((repo): repo is InstallableRepository => Boolean(repo.url))
            .map((repo, index) => {
                const destination = resolve(targetRoot, repo.path);
                const relativeToRoot = relative(targetRoot, destination);
                const depth = relativeToRoot.split(sep).filter(Boolean).length;
                const environment = repo.environment ?? undefined;
                const gitRepo: GitRepository = {
                    path: {
                        absolute: destination,
                        relative: relativeToRoot || ".",
                    },
                    git: createRepoGit(cwd, environment),
                    environment,
                };
                return { repo, destination, index, depth, gitRepo };
            });

        for (const { repo, destination } of items) {
            const relativeToRoot = relative(targetRoot, destination);
            if (relativeToRoot.startsWith("..") || isAbsolute(relativeToRoot)) {
                console.error(
                    c.red(
                        `Repository path escapes the install directory: "${repo.path}"`,
                    ),
                );
                process.exit(1);
            }
        }

        await mkdir(targetRoot, { recursive: true });

        const parallel = toParallel(
            swarmConfig.options?.parallel ?? defaultConfig.options.parallel,
        );
        const limit = pLimit(parallel);
        const table = new CliTable({ head: ["path", "result"] });
        let failed = false;

        const programOptions = getProgramOptions();
        const progress =
            programOptions.progress &&
            process.stdout.isTTY === true &&
            items.length > 0
                ? new SwarmProgressBar(items.map((item) => item.gitRepo))
                : null;
        const logError = progress
            ? (message: string) => progress.log(message)
            : console.error;

        // Clone one depth level at a time (in parallel within a level) so that
        // parent repositories such as "." are fully cloned before nested
        // repositories are cloned into subdirectories of them.
        const results: string[][] = new Array(items.length);
        const depths = [...new Set(items.map((item) => item.depth))].sort(
            (a, b) => a - b,
        );
        progress?.start();
        try {
            for (const depth of depths) {
                const levelItems = items.filter((item) => item.depth === depth);
                await Promise.all(
                    levelItems.map(({ repo, destination, index, gitRepo }) =>
                        limit(async () => {
                            const branch = repo.branch?.trim();
                            progress?.update(gitRepo, "started");

                            try {
                                await gitRepo.git.clone(
                                    repo.url,
                                    destination,
                                    branch
                                        ? ["--branch", branch, "--"]
                                        : ["--"],
                                );
                                progress?.update(gitRepo, "done");
                                results[index] = [
                                    repo.path,
                                    c.green(
                                        branch
                                            ? `cloned (${branch})`
                                            : "cloned",
                                    ),
                                ];
                            } catch (error) {
                                failed = true;
                                progress?.update(gitRepo, "error");
                                logError(
                                    formatRepoError(
                                        repo.path,
                                        catchError(error),
                                    ),
                                );
                                results[index] = [repo.path, c.red("failed")];
                            }
                        }),
                    ),
                );
            }
        } finally {
            progress?.stop();
        }

        table.push(...results);
        console.log(table.toString());

        if (failed) {
            process.exitCode = 1;
            return;
        }

        // Write the config after cloning so cloning "." into an empty target
        // directory does not fail due to a non-empty directory.
        await Bun.write(
            join(targetRoot, CONFIG_FILE_NAME),
            YAML.stringify(swarmConfig, null, 4),
        );

        console.log(
            c.green(
                `Swarm installed to ${targetRoot} with ${repositories.length} repositories.`,
            ),
        );
    });
