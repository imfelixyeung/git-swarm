import simpleGit, { type SimpleGit, type SimpleGitOptions } from "simple-git";

type UnsafeOptions = NonNullable<SimpleGitOptions["unsafe"]>;

export const buildRepoEnv = (
    environment?: Record<string, string>,
): NodeJS.ProcessEnv => ({ ...process.env, ...environment });

// simple-git only runs its environment variable guard against explicitly set
// `.env(...)` values, flagging variables such as GIT_EXEC_PATH, GIT_EDITOR and
// PAGER (all exported by `git` when running `git swarm ...`) unless the matching
// `unsafe` option is enabled. Since this is the same environment git would
// inherit anyway, enable the options for the environment variables present.
const envKeyUnsafeOption: Record<string, keyof UnsafeOptions> = {
    editor: "allowUnsafeEditor",
    git_askpass: "allowUnsafeAskPass",
    git_config: "allowUnsafeConfigPaths",
    git_config_count: "allowUnsafeConfigEnvCount",
    git_config_global: "allowUnsafeConfigPaths",
    git_config_system: "allowUnsafeConfigPaths",
    git_editor: "allowUnsafeEditor",
    git_exec_path: "allowUnsafeConfigPaths",
    git_external_diff: "allowUnsafeDiffExternal",
    git_pager: "allowUnsafePager",
    git_proxy_command: "allowUnsafeGitProxy",
    git_sequence_editor: "allowUnsafeEditor",
    git_ssh: "allowUnsafeSshCommand",
    git_ssh_command: "allowUnsafeSshCommand",
    git_template_dir: "allowUnsafeTemplateDir",
    pager: "allowUnsafePager",
    prefix: "allowUnsafeConfigPaths",
    ssh_askpass: "allowUnsafeAskPass",
};

const getUnsafeOptions = (env: NodeJS.ProcessEnv): UnsafeOptions => {
    const unsafe: UnsafeOptions = {};
    for (const key of Object.keys(env)) {
        const option = envKeyUnsafeOption[key.toLowerCase().trim()];
        if (option) {
            unsafe[option] = true;
        }
    }
    return unsafe;
};

export const createRepoGit = (
    baseDir: string,
    environment?: Record<string, string>,
): SimpleGit => {
    if (!environment || Object.keys(environment).length === 0) {
        return simpleGit(baseDir, { baseDir });
    }

    const env = buildRepoEnv(environment);
    const git = simpleGit(baseDir, {
        baseDir,
        unsafe: getUnsafeOptions(env),
    });
    git.env(env);
    return git;
};
