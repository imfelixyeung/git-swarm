import type { SimpleGit } from "simple-git";

export const getRepositoryRemoteAndBranch = async (
    git: SimpleGit,
): Promise<{ url?: string; branch?: string }> => {
    const [remotes, status] = await Promise.all([
        git.getRemotes(true).catch(() => []),
        git.status().catch(() => null),
    ]);
    const remote = remotes.find((r) => r.name === "origin") ?? remotes[0];
    const url = (remote?.refs.fetch || remote?.refs.push)?.trim();
    const branch = status?.detached ? undefined : status?.current?.trim();

    return {
        ...(url ? { url } : {}),
        ...(branch ? { branch } : {}),
    };
};
