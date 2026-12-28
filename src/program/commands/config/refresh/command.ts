import { resolve } from "node:path";
import { Command } from "commander";
import dedent from "dedent";
import { CONFIG_FILE_NAME, config, type GitSwarmConfig } from "@/config";
import { compileQuery } from "@/git/filter";
import { forEachRepo } from "@/git/worker";
import { getProgramOptions } from "@/program";
import { c } from "@/utils/colour";

export const refreshCommand = new Command("refresh")
    .description(
        dedent`
            Refreshes the git swarm config with new repositores.
            Other options are kept as is.'
        `,
    )
    .option(
        "--force",
        "Force creation of a fresh config file even if one already exists",
    )
    .passThroughOptions()
    .action(async () => {
        if (!(await config.exists())) {
            console.log(
                c.red(
                    `${CONFIG_FILE_NAME} missing. Run ${c.bold("`git swarm init`")} first`,
                ),
            );
            process.exit();
        }
        const oldConfig = await config.get();
        const programOptions = getProgramOptions();
        const root = process.cwd();
        const environmentsByPath = new Map(
            (oldConfig.repositories ?? []).map((repo) => [
                resolve(root, repo.path),
                repo.environment,
            ]),
        );
        const repos = await forEachRepo(root, async (repo) => repo, {
            ...programOptions,
            where: compileQuery(""),
            skipConfig: true,
        });

        repos.sort((a, b) => a.path.relative.localeCompare(b.path.relative));

        const configData: GitSwarmConfig = {
            ...oldConfig,
            repositories: repos.map((repo) => {
                const environment = environmentsByPath.get(
                    resolve(root, repo.path.relative),
                );
                return environment === undefined
                    ? { path: repo.path.relative }
                    : { path: repo.path.relative, environment };
            }),
        };

        await config.write(configData);
        console.log(
            c.green(
                `${CONFIG_FILE_NAME} refreshed successfully, with ${repos.length} repositores.`,
            ),
        );
    });
