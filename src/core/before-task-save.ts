/**
 * `beforeTaskSave`: a board's own command that accepts or refuses a task or draft before it is written.
 * The command reads one JSON object on stdin. Only exit code 0 saves.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { spawn } from "node:child_process";
import { readFile } from "node:fs/promises";
import type { FileSystem } from "../file-system/operations.ts";
import { parseTask } from "../markdown/parser.ts";
import { RecordRefusedError } from "../utils/entity-id.ts";
import { RecordChangedError } from "../utils/revision.ts";

const TIMEOUT_MS = 5_000;
const MESSAGE_LIMIT = 2_000;

export class TaskSaveRefused extends RecordRefusedError {}

/** Stops a dry run at the point where the record would be written. */
class PlannedSave extends Error {}

type Change = { old: ReturnType<typeof toRecord> | null; new: ReturnType<typeof toRecord> };
type SaveScope = { skip?: boolean; planned?: Change[]; approvedIds?: ReadonlySet<string> };

const saveScope = new AsyncLocalStorage<SaveScope>();

/** The fields a command usually judges, and the whole file for a rule about any text in it. */
function toRecord(content: string) {
	const task = parseTask(content);
	return {
		id: task.id,
		title: task.title,
		status: task.status,
		assignee: task.assignee,
		labels: task.labels,
		parent: task.parentTaskId ?? null,
		dependencies: task.dependencies,
		references: task.references ?? [],
		documentation: task.documentation ?? [],
		description: task.description ?? "",
		plan: task.implementationPlan ?? "",
		notes: task.implementationNotes ?? "",
		finalSummary: task.finalSummary ?? "",
		comments: (task.comments ?? []).map(({ author, body }) => ({ author: author ?? null, body })),
		acceptanceCriteria: (task.acceptanceCriteriaItems ?? []).map(({ index, text, checked }) => ({
			index,
			text,
			checked,
		})),
		questions: (task.questions ?? []).map(({ index, author, body, answers }) => ({
			index,
			author: author ?? null,
			body,
			answers: answers.map((answer) => ({ author: answer.author ?? null, body: answer.body })),
		})),
		markdown: content,
	};
}

async function readSetting(fs: FileSystem) {
	// Read the file each time, so a running server applies a setting that was just added.
	// Without the file, nobody knows if the project has a check, so the save is refused.
	const config = await fs.loadConfig({ useCache: false, required: true }).catch((error: Error) => {
		throw new TaskSaveRefused(error.message);
	});
	const command = config?.beforeTaskSave?.trim();
	return command ? { command, project: config?.projectName || fs.rootDir } : null;
}

/** Runs the command in its own process group, so a timeout also stops the processes it started. */
function runCommand(command: string, cwd: string, input: string): Promise<string | null> {
	return new Promise((resolve) => {
		const child = spawn("sh", ["-c", command], { cwd, env: process.env, detached: process.platform !== "win32" });
		const output = { stdout: "", stderr: "" };
		for (const name of ["stdout", "stderr"] as const) {
			child[name].setEncoding("utf8").on("data", (chunk: string) => {
				if (output[name].length < MESSAGE_LIMIT) output[name] = (output[name] + chunk).slice(0, MESSAGE_LIMIT);
			});
		}
		const finish = (refusal: string | null) => {
			clearTimeout(timer);
			child.stdout.destroy();
			child.stderr.destroy();
			resolve(refusal);
		};
		const timer = setTimeout(() => {
			try {
				if (child.pid) process.kill(-child.pid, "SIGKILL");
			} catch {
				// No process group to signal: Windows, or the group has just ended.
				child.kill("SIGKILL");
			}
			finish(`The command did not finish within ${TIMEOUT_MS / 1000} seconds.`);
		}, TIMEOUT_MS);
		child.on("error", (error) => finish(error.message));
		// Success does not wait for a background process that still holds the output open.
		child.on("exit", (code) => code === 0 && finish(null));
		child.on("close", (code, signal) => {
			const said = output.stderr.trim() || output.stdout.trim();
			finish(code === 0 ? null : said || `The command ended with ${signal ?? `exit code ${code}`}.`);
		});
		// A command may exit without reading its input.
		child.stdin.on("error", () => {});
		child.stdin.end(input);
	});
}

async function runCheck(fs: FileSystem, setting: { command: string; project: string }, changes: Change[]) {
	const action = changes.every((change) => change.old === null) ? "create" : "update";
	const input = JSON.stringify({ schema: 1, action, project: setting.project, changes });
	const refusal = await runCommand(setting.command, fs.rootDir, input);
	if (refusal !== null) throw new TaskSaveRefused(`beforeTaskSave refused the save: ${refusal}`);
}

/**
 * Called before a task or draft file is written, with the Markdown on disk and the Markdown to write.
 * With `path`, a file that changed while the command ran is not overwritten.
 */
export async function checkTaskSave(fs: FileSystem, before: string | undefined, after: string, path?: string) {
	const scope = saveScope.getStore();
	if (scope?.skip) return;
	const change = () => ({ old: before === undefined ? null : toRecord(before), new: toRecord(after) });
	if (scope?.planned) {
		scope.planned.push(change());
		throw new PlannedSave();
	}
	// An approved save must not read the setting again: a config error here would stop a board move halfway.
	if (!scope?.approvedIds?.has(parseTask(after).id)) {
		const setting = await readSetting(fs);
		if (!setting) return;
		await runCheck(fs, setting, [change()]);
	}
	if (path && before !== undefined && (await readFile(path, "utf8")) !== before) {
		throw new RecordChangedError(`Task ${parseTask(after).id}`);
	}
}

/**
 * One check for several saves, before the first write. The caller holds the locks of all these tasks.
 * Each of `saves` is first run as a dry run that stops where it would write. `write` then makes the
 * same saves for real. Only the time of the update in `markdown` can differ.
 */
export async function checkTaskSavesTogether<T>(
	fs: FileSystem,
	saves: ReadonlyArray<() => Promise<unknown>>,
	write: () => Promise<T>,
): Promise<T> {
	const setting = await readSetting(fs);
	if (!setting) return write();
	const planned: Change[] = [];
	for (const save of saves) {
		await saveScope.run({ planned }, save).catch((error) => {
			if (!(error instanceof PlannedSave)) throw error;
		});
	}
	if (planned.length > 0) await runCheck(fs, setting, planned);
	return saveScope.run({ approvedIds: new Set(planned.map((change) => change.new.id)) }, write);
}

/** For writes that cannot change an owner, a status, a question or written text. */
export function skipTaskSaveCheck<T>(write: () => Promise<T>): Promise<T> {
	return saveScope.run({ skip: true }, write);
}
