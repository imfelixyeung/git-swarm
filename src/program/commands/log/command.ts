import { Command } from "commander";
import { formatDistanceToNow } from "date-fns";
import { forEachRepo } from "@/git/worker";
import { getProgramOptions } from "@/program";
import { c } from "@/utils/colour";
import { catchError, formatRepoError } from "@/utils/error";
import { filterNotNull } from "@/utils/filter-not-null";
import { CliTable } from "@/utils/table";

type LogOptions = {
    all: boolean;
    after: string | null;
    before: string | null;
    exactDate: boolean;
    author: boolean;
    reverse: boolean;
    merges: boolean | undefined;
};

type LogRow = {
    path: string;
    hash: string;
    message: string;
    date: string;
    time: number;
    author: string;
    files: number;
    insertions: number;
    deletions: number;
};

export const logCommand = new Command("log")
    .description("Show commit logs across all repositories")
    .argument("[rev]", "the revision or revision range to log")
    .option("--all", "show commits on all branches")
    .option("--after <date>", "show commits more recent than a specific date")
    .option("--before <date>", "show commits older than a specific date")
    .option(
        "--exact-date",
        "show the exact commit date instead of a relative time",
    )
    .option("--author", "show the author of each commit")
    .option(
        "-r, --reverse",
        "show commits in reverse chronological order (newest at bottom)",
    )
    .option("--merges", "Only print merge commits")
    .option("--no-merges", "Excludes merge commits")
    .action(async (rev: string | null, options: LogOptions) => {
        const programOptions = getProgramOptions();
        const root = process.cwd();
        const logArgs = [
            ...(options.all ? ["--all"] : []),
            ...(rev ? [rev] : []),
            ...(options.after ? [`--after=${options.after}`] : []),
            ...(options.before ? [`--before=${options.before}`] : []),
            ...(options.reverse ? ["--reverse"] : []),
            ...(options.merges === true ? ["--merges"] : []),
            ...(options.merges === false ? ["--no-merges"] : []),
        ];
        const log = await forEachRepo(
            root,
            async ({ path, git }, log) => {
                const result = await git
                    .log(["--stat=4096", ...logArgs])
                    .catch(catchError);
                if (result instanceof Error) {
                    log(formatRepoError(path.relative, result));
                    return null;
                }
                if (result.all.length === 0) {
                    return null;
                }
                return { path: path.relative, log: result };
            },
            programOptions,
        );
        const logs = filterNotNull(log);
        if (logs.length === 0) {
            return;
        }

        const rows: LogRow[] = [];
        for (const { path, log } of logs) {
            for (const entry of log.all) {
                rows.push({
                    path,
                    hash: entry.hash.slice(0, 7),
                    message: entry.message,
                    date: options.exactDate
                        ? entry.date
                        : formatDistanceToNow(new Date(entry.date), {
                              addSuffix: true,
                          }),
                    time: new Date(entry.date).getTime(),
                    author: entry.author_name,
                    files: entry.diff?.changed ?? 0,
                    insertions: entry.diff?.insertions ?? 0,
                    deletions: entry.diff?.deletions ?? 0,
                });
            }
        }

        rows.sort((a, b) =>
            options.reverse ? a.time - b.time : b.time - a.time,
        );

        const head = [
            "path",
            "hash",
            "date",
            ...(options.author ? ["author"] : []),
            "message",
            "files",
            "insertions",
            "deletions",
        ];
        const table = new CliTable({
            head,
        });
        for (const row of rows) {
            table.push([
                row.path,
                c.gray(row.hash),
                c.gray(row.date),
                ...(options.author ? [row.author] : []),
                row.message,
                String(row.files),
                c.green(`+${row.insertions}`),
                c.red(`-${row.deletions}`),
            ]);
        }
        console.log(table.toString());
    });
