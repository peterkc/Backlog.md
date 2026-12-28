import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { appendFile, chmod, mkdir, readdir, readFile, rm, symlink } from "node:fs/promises";
import net from "node:net";
import { join } from "node:path";
import { $ } from "bun";
import { Core } from "../core/backlog.ts";
import { TaskSaveRefused } from "../core/before-task-save.ts";
import { BacklogServer } from "../server/index.ts";
import { getTestCliPath } from "./test-cli.ts";
import { createUniqueTestDir, initializeTestProject, safeCleanup } from "./test-utils.ts";

const CLI_PATH = getTestCliPath();

/** Logs each input. Refuses when the input holds a line of the `refuse` file. */
const CHECK = `#!/bin/sh
input=$(cat)
# One write per record: records of checks that run at once must not mix.
printf '%s\\n' "$input" > "check.$$" && cat "check.$$" >> checks.log && rm "check.$$"
printf '%s' "$CHECK_MARK" > env.log
if [ -s refuse ] && printf '%s' "$input" | grep -qFf refuse; then
	echo "refused by the board rule" >&2
	exit 3
fi
`;

let dir: string;

const backlog = (args: string[]) =>
	$`bun ${CLI_PATH} ${args}`
		.cwd(dir)
		.env({ ...process.env, CHECK_MARK: "from-the-caller" })
		.nothrow()
		.quiet();

async function output(args: string[]) {
	const result = await backlog(args);
	return { code: result.exitCode, text: `${result.stdout}${result.stderr}` };
}

async function ok(...args: string[]) {
	const result = await output(args);
	if (result.code !== 0) throw new Error(`${args.join(" ")}: ${result.text}`);
	return result.text;
}

async function configPath() {
	return new Core(dir).filesystem.resolveBacklogDirectoryInfo().configPath as string;
}

async function setCheck(command: string) {
	const path = await configPath();
	const rest = (await readFile(path, "utf8")).replace(/^beforeTaskSave:.*\n/m, "");
	await Bun.write(path, `${rest.trimEnd()}\nbeforeTaskSave: ${JSON.stringify(command)}\n`);
}

const refuse = (text: string) => Bun.write(join(dir, "refuse"), `${text}\n`);
const allow = () => rm(join(dir, "refuse"), { force: true });

type CheckedRecord = {
	id: string;
	status: string;
	questions: Array<{ author: string | null; answers: Array<{ author: string | null; body: string }> }>;
};

async function checks(): Promise<
	Array<{ schema: number; action: string; project: string; changes: Array<{ old: CheckedRecord; new: CheckedRecord }> }>
> {
	const log = await readFile(join(dir, "checks.log"), "utf8").catch(() => "");
	return log
		.split("\n")
		.filter(Boolean)
		.map((line) => JSON.parse(line));
}

async function clearChecks() {
	await rm(join(dir, "checks.log"), { force: true });
}

/** Every record file with its bytes, the Git index and HEAD. */
async function snapshot() {
	const root = join(dir, "backlog");
	const names = (await readdir(root, { recursive: true })).filter((name) => name.endsWith(".md")).sort();
	const files = await Promise.all(names.map(async (name) => [name, await readFile(join(root, name), "utf8")]));
	return {
		files,
		index: await $`git ls-files --stage`.cwd(dir).text(),
		head: await $`git rev-parse HEAD`.cwd(dir).text(),
	};
}

async function expectRefused(args: string[]) {
	const before = await snapshot();
	const result = await output(args);
	expect(result.text).toContain("beforeTaskSave refused the save: refused by the board rule");
	expect(result.code).not.toBe(0);
	expect(await snapshot()).toEqual(before);
}

async function setup(autoCommit = true) {
	dir = createUniqueTestDir("before-task-save");
	await mkdir(dir, { recursive: true });
	await $`git init -b main`.cwd(dir).quiet();
	await $`git config user.name Test`.cwd(dir).quiet();
	await $`git config user.email test@example.com`.cwd(dir).quiet();
	await initializeTestProject(new Core(dir), "Check Project", autoCommit);
	await Bun.write(join(dir, "check.sh"), CHECK);
	await appendFile(join(dir, ".gitignore"), "checks.log\nenv.log\nrefuse\n");
	await $`git add -A && git commit -qm start`.cwd(dir).quiet();
}

type Api = (path: string, method: string, body?: unknown) => Promise<Response>;

async function withServer(use: (api: Api) => Promise<void>) {
	const port = await new Promise<number>((resolve) => {
		const probe = net.createServer().listen(0, "127.0.0.1", () => {
			const { port } = probe.address() as net.AddressInfo;
			probe.close(() => resolve(port));
		});
	});
	const server = new BacklogServer(dir);
	await server.start(port, false);
	try {
		await use((path, method, body) =>
			fetch(`http://127.0.0.1:${port}${path}`, {
				method,
				headers: { "Content-Type": "application/json" },
				body: body === undefined ? undefined : JSON.stringify(body),
			}),
		);
	} finally {
		await server.stop();
	}
}

async function createTasks(count: number) {
	for (let number = 1; number <= count; number++) await ok("task", "create", `Task number ${number}`);
}

describe("beforeTaskSave", () => {
	beforeEach(async () => {
		await setup();
		await setCheck("sh ./check.sh");
	});

	afterEach(async () => {
		await safeCleanup(dir);
	});

	it("checks a create with a null old record and the caller's environment", async () => {
		await refuse("Forbidden title");
		await expectRefused(["task", "create", "Forbidden title"]);
		await expectRefused(["draft", "create", "Forbidden title"]);

		await allow();
		await clearChecks();
		await ok("task", "create", "Allowed", "-a", "@sam", "--ac", "Works");
		const [check] = await checks();
		expect(check).toMatchObject({ schema: 1, action: "create", project: "Check Project" });
		expect(check?.changes).toHaveLength(1);
		expect(check?.changes[0]?.old).toBeNull();
		expect(check?.changes[0]?.new).toMatchObject({
			id: "TASK-1",
			title: "Allowed",
			assignee: ["@sam"],
			acceptanceCriteria: [{ index: 1, text: "Works", checked: false }],
		});
		expect(await readFile(join(dir, "env.log"), "utf8")).toBe("from-the-caller");
	});

	it("refuses edit, status, assignment, ask and answer without a trace", async () => {
		await createTasks(1);
		await ok("task", "ask", "1", "Which one?", "--author", "@sam");
		const marker = join(dir, "status-ran");
		await appendFile(await configPath(), `onStatusChange: ${JSON.stringify(`touch '${marker}'`)}\n`);
		await refuse("TASK-1");

		await expectRefused(["task", "edit", "1", "--title", "Renamed"]);
		await expectRefused(["task", "edit", "1", "-d", "New text"]);
		await expectRefused(["task", "edit", "1", "-s", "In Progress"]);
		await expectRefused(["task", "edit", "1", "-a", "@kim"]);
		await expectRefused(["task", "ask", "1", "Another?"]);
		await expectRefused(["task", "answer", "1", "1", "The first"]);
		expect(await Bun.file(marker).exists()).toBe(false);

		await allow();
		await clearChecks();
		await ok("task", "answer", "1", "1", "The first", "--author", "@kim");
		const [check] = await checks();
		expect(check?.action).toBe("update");
		expect(check?.changes[0]?.old.questions[0]?.answers).toEqual([]);
		expect(check?.changes[0]?.new.questions[0]).toMatchObject({
			author: "@sam",
			answers: [{ author: "@kim", body: "The first" }],
		});
		await clearChecks();
		await ok("task", "answer", "1", "1", "Rather the second", "--author", "@lee");
		expect((await checks())[0]?.changes[0]?.old.questions[0]?.answers).toHaveLength(1);
		expect((await checks())[0]?.changes[0]?.new.questions[0]?.answers).toEqual([
			{ author: "@kim", body: "The first" },
			{ author: "@lee", body: "Rather the second" },
		]);
		await ok("task", "edit", "1", "-s", "In Progress", "-a", "@kim");
		expect(await Bun.file(marker).exists()).toBe(true);
	});

	it("checks a board move of three once and changes none when one is refused", async () => {
		await createTasks(3);
		await clearChecks();
		await refuse('"id":"TASK-2"');
		const before = await snapshot();
		const core = new Core(dir);
		const move = () => core.moveTasksToStatus({ taskIds: ["1", "2", "3"], targetStatus: "In Progress" });
		await expect(move()).rejects.toThrow("refused by the board rule");
		await expect(
			core.reorderTask({ taskId: "TASK-2", targetStatus: "To Do", orderedTaskIds: ["TASK-2", "TASK-1"] }),
		).rejects.toThrow("refused by the board rule");
		expect(await snapshot()).toEqual(before);

		await clearChecks();
		await expect(move()).rejects.toThrow("refused by the board rule");
		expect(await snapshot()).toEqual(before);
		expect(await checks()).toHaveLength(1);
		expect((await checks())[0]?.changes.map((change) => change.new.status)).toEqual([
			"In Progress",
			"In Progress",
			"In Progress",
		]);

		await allow();
		await clearChecks();
		await move();
		expect(await checks()).toHaveLength(1);
		for (const id of ["1", "2", "3"]) expect((await core.filesystem.loadTask(id))?.status).toBe("In Progress");
	});

	it("finishes an approved board move when the setting breaks halfway", async () => {
		await createTasks(2);
		const path = await configPath();
		const text = await readFile(path, "utf8");
		await Bun.write(join(dir, "broken.yml"), "project_name: Broken\nbeforeTaskSave: []\n");
		await Bun.write(path, `${text.trimEnd()}\nonStatusChange: ${JSON.stringify(`cp broken.yml '${path}'`)}\n`);
		const move = { taskIds: ["1", "2"], targetStatus: "In Progress" };
		await new Core(dir).moveTasksToStatus(move).catch(() => {});
		expect(await readFile(path, "utf8")).toContain("beforeTaskSave: []");
		await Bun.write(path, text);
		const { filesystem } = new Core(dir);
		for (const id of ["1", "2"]) expect((await filesystem.loadTask(id))?.status).toBe("In Progress");
	});

	it("refuses an edit of several tasks at once, and edits one", async () => {
		await createTasks(3);
		const before = await snapshot();
		const result = await output(["task", "edit", "1", "2", "3", "-s", "In Progress"]);
		expect(result).toMatchObject({ code: 1, text: expect.stringContaining("Edit one task at a time") });
		expect(await snapshot()).toEqual(before);
		await ok("task", "edit", "1", "-s", "In Progress");
	});

	it("shows the command all the text in the file", async () => {
		await createTasks(1);
		await refuse("hidden-word");
		await expectRefused(["task", "edit", "1", "--dod", "hidden-word"]);
	});

	it("reports a setting that is not a command instead of ignoring it", async () => {
		await createTasks(1);
		const path = await configPath();
		const text = await readFile(path, "utf8");
		for (const value of ["[$1]", "", '"  "']) {
			await Bun.write(path, text.replace(/^beforeTaskSave: (.*)$/m, `beforeTaskSave: ${value}`));
			const result = await output(["task", "create", "Unchecked"]);
			expect(result).toMatchObject({ code: 1, text: expect.stringContaining("expected a command") });
		}
	});

	it("checks draft edit, promote and demote", async () => {
		await ok("draft", "create", "Sketch");
		await refuse("Sketch");
		await expectRefused(["draft", "edit", "1", "-d", "More"]);
		await expectRefused(["draft", "promote", "DRAFT-1"]);

		await allow();
		await clearChecks();
		await ok("draft", "promote", "DRAFT-1");
		expect((await checks())[0]).toMatchObject({
			action: "update",
			changes: [{ old: { id: "DRAFT-1", status: "Draft" }, new: { id: "TASK-1", status: "To Do" } }],
		});

		// The dependency link follows the demoted record without a check of its own.
		await ok("task", "create", "Depends", "--dep", "1");
		await refuse("Sketch");
		await expectRefused(["task", "demote", "1"]);
		await allow();
		await clearChecks();
		await ok("task", "demote", "1");
		expect(await checks()).toHaveLength(1);
	});

	it("keeps the raw editor's text when the check refuses it", async () => {
		await createTasks(1);
		await refuse("Typed by hand");
		const before = await snapshot();
		const core = new Core(dir);
		core.openEditor = async (path) => {
			await appendFile(path, "\nTyped by hand\n");
			const text = await readFile(path, "utf8");
			await Bun.write(path, text.replace("title: Task number 1", "title: Typed by hand"));
			return true;
		};
		const result = await core.editTaskInTui("1", undefined);
		expect(result).toMatchObject({ changed: false, reason: "unsaved" });
		expect(result.error).toContain("refused by the board rule");
		expect(await readFile(result.recoveryPath as string, "utf8")).toContain("Typed by hand");
		expect(await snapshot()).toEqual(before);
		await rm(result.recoveryPath as string);
	});

	it("does not check milestone renames, which change no checked field", async () => {
		await ok("milestone", "add", "First");
		await ok("task", "create", "In it", "-m", "First");
		await clearChecks();
		await refuse("TASK-1");
		await ok("milestone", "rename", "First", "Second");
		await ok("milestone", "remove", "Second");
		expect(await checks()).toHaveLength(0);
	});

	it("saves from the web server only when allowed, and the page cannot change the setting", async () => {
		await createTasks(1);
		await ok("task", "ask", "1", "Which one?");
		await ok("draft", "create", "Sketch");
		await withServer(async (api) => {
			const config = (await (await api("/api/config", "GET")).json()) as Record<string, unknown>;
			const saved = await api("/api/config", "PUT", { ...config, beforeTaskSave: "true" });
			expect(saved.status).toBe(200);
			expect((await new Core(dir).filesystem.loadConfig())?.beforeTaskSave).toBe("sh ./check.sh");

			await refuse("TASK-1");
			const before = await snapshot();
			const answer = { answerQuestion: { index: 1, body: "From the page" } };
			const refused = await api("/api/tasks/TASK-1", "PUT", answer);
			expect(refused.status).toBe(400);
			expect(((await refused.json()) as { error: string }).error).toContain("refused by the board rule");
			const moved = await api("/api/tasks/move", "POST", { taskIds: ["TASK-1"], targetStatus: "Done" });
			expect(moved.status).toBe(400);
			expect(((await moved.json()) as { error: string }).error).toContain("refused by the board rule");
			expect(await snapshot()).toEqual(before);

			await refuse("Sketch");
			const promoted = await api("/api/drafts/DRAFT-1/promote", "POST");
			expect(((await promoted.json()) as { error: string }).error).toContain("refused by the board rule");

			await allow();
			expect((await api("/api/tasks/TASK-1", "PUT", answer)).status).toBe(200);
		});
	});

	it("keeps the setting when the config is saved", async () => {
		await ok("config", "set", "maxColumnWidth", "90");
		expect((await new Core(dir).filesystem.loadConfig())?.beforeTaskSave).toBe("sh ./check.sh");
	});

	it("keeps a setting that was added or changed after a program loaded the config", async () => {
		const path = await configPath();
		const text = await readFile(path, "utf8");
		for (const older of [text.replace(/^beforeTaskSave:.*\n/m, ""), text.replace("check.sh", "older.sh")]) {
			await Bun.write(path, older);
			const { filesystem } = new Core(dir);
			const config = await filesystem.loadConfig();
			if (!config) throw new Error("no config");
			await setCheck("sh ./check.sh");
			await filesystem.saveConfig({ ...config, maxColumnWidth: 90 });
			expect(await new Core(dir).filesystem.loadConfig()).toMatchObject({
				beforeTaskSave: "sh ./check.sh",
				maxColumnWidth: 90,
			});
			// The program now knows the newer check, also when it has to write the file again.
			const cached = await filesystem.loadConfig();
			expect(cached?.beforeTaskSave).toBe("sh ./check.sh");
			await rm(path);
			await filesystem.saveConfig({ ...config, ...cached });
			expect((await new Core(dir).filesystem.loadConfig())?.beforeTaskSave).toBe("sh ./check.sh");
		}
	});

	it("keeps the setting when a missing config file is written again", async () => {
		const { filesystem } = new Core(dir);
		const config = await filesystem.loadConfig();
		if (!config) throw new Error("no config");
		await rm(await configPath());
		await filesystem.saveConfig(config);
		expect((await new Core(dir).filesystem.loadConfig())?.beforeTaskSave).toBe("sh ./check.sh");
	});

	/** The refusal must be the kind that every screen shows, and nothing may be written. */
	async function expectConfigRefusal(core: Core, reason: string) {
		const tasks = join(dir, "backlog", "tasks");
		const files = async () =>
			Promise.all((await readdir(tasks)).sort().map(async (name) => [name, await readFile(join(tasks, name), "utf8")]));
		const before = await files();
		const error = await core.updateTaskFromInput("TASK-1", { title: "Unchecked" }, false).catch((caught) => caught);
		expect(error).toBeInstanceOf(TaskSaveRefused);
		expect(error.message).toContain(reason);
		expect(await files()).toEqual(before);
	}

	it("refuses in a new and in a running program when the config file cannot be read or is empty", async () => {
		await createTasks(1);
		const path = await configPath();
		const text = await readFile(path, "utf8");
		const running = new Core(dir);
		await running.filesystem.loadConfig();
		const expectBothRefuse = async (reason: string) => {
			await expectConfigRefusal(running, reason);
			await expectConfigRefusal(new Core(dir), reason);
		};

		await chmod(path, 0o000);
		await expectBothRefuse(`cannot read ${path}`);
		await rm(path, { force: true });
		for (const blank of ["", "\n", "# only a note\n", "---\n"]) {
			await Bun.write(path, blank);
			await expectBothRefuse("the file is empty");
		}
		await rm(path);

		const locked = join(dir, "locked");
		await mkdir(locked);
		await Bun.write(join(locked, "config.yml"), text);
		await symlink(join(locked, "config.yml"), path);
		await chmod(locked, 0o000);
		try {
			await expectBothRefuse(`cannot read ${path}`);
		} finally {
			await chmod(locked, 0o700);
		}
		await rm(path);
		await mkdir(path);
		await expectBothRefuse(`cannot read ${path}`);
	});

	it("refuses when a config file is gone that this program read, wrote or received", async () => {
		await createTasks(1);
		const path = await configPath();
		const text = await readFile(path, "utf8");
		const config = await new Core(dir).filesystem.loadConfig();
		if (!config) throw new Error("no config");
		const uses: Array<(core: Core) => unknown> = [
			(core) => core.filesystem.loadConfig(),
			(core) => core.filesystem.saveConfig(config),
			(core) => core.filesystem.publishConfig(config, path, text),
		];
		for (const use of uses) {
			await Bun.write(path, text);
			const core = new Core(dir);
			await use(core);
			await rm(path);
			await expectConfigRefusal(core, "the file is missing");
			core.filesystem.invalidateConfigCache();
			await expectConfigRefusal(core, "the file is missing");
		}
	});

	it("does not fill in an empty config file, which would turn the check off", async () => {
		await createTasks(1);
		const path = await configPath();
		const settings = await new Core(dir).filesystem.loadConfig();
		// A 1.x field, which the upgrade at the start of a command would convert.
		const task = join(dir, "backlog", "tasks", "task-1 - Task-number-1.md");
		await Bun.write(task, (await readFile(task, "utf8")).replace("---\n", "---\nproject: web\n"));
		await withServer(async (api) => {
			for (const blank of ["", "# only a note\n"]) {
				await Bun.write(path, blank);
				const before = await snapshot();
				const edited = await output(["task", "edit", "1", "-t", "Unchecked"]);
				expect(edited).toMatchObject({ code: 1, text: expect.stringContaining("the file is empty") });
				expect((await api("/api/config", "PUT", { ...settings, maxColumnWidth: 90 })).ok).toBe(false);
				expect(await readFile(path, "utf8")).toBe(blank);
				expect(await snapshot()).toEqual(before);
			}
		});
	});

	it("saves without a check in a project that never had a config file, or has an empty mapping", async () => {
		await createTasks(1);
		const path = await configPath();
		await rm(path);
		await new Core(dir).updateTaskFromInput("TASK-1", { title: "No file" }, false);
		await Bun.write(path, "{}\n");
		await new Core(dir).updateTaskFromInput("TASK-1", { title: "No settings" }, false);
		expect((await new Core(dir).filesystem.loadTask("TASK-1"))?.title).toBe("No settings");
	});

	it("refuses when the setting becomes invalid in a running program", async () => {
		await createTasks(1);
		const core = new Core(dir);
		await core.filesystem.loadConfig();
		const path = await configPath();
		await Bun.write(path, (await readFile(path, "utf8")).replace(/^beforeTaskSave:.*$/m, "beforeTaskSave: [1]"));
		await expectConfigRefusal(core, "expected a command");
	});

	it("shows the page why a draft was not promoted when the config is empty", async () => {
		await ok("draft", "create", "Sketch");
		await withServer(async (api) => {
			await Bun.write(await configPath(), "");
			const before = await snapshot();
			const promoted = await api("/api/drafts/DRAFT-1/promote", "POST");
			expect(promoted.status).toBe(409);
			expect(((await promoted.json()) as { error: string }).error).toContain("the file is empty");
			expect(await snapshot()).toEqual(before);
		});
	});

	it("refuses when the command is missing, crashes or says nothing", async () => {
		await createTasks(1);
		const before = await snapshot();
		for (const [command, message] of [
			["no-such-command-here", "not found"],
			["kill -9 $$", "SIGKILL"],
			["exit 7", "exit code 7"],
			["echo from-stdout; exit 1", "from-stdout"],
		]) {
			await setCheck(command as string);
			const result = await output(["task", "edit", "1", "-d", "Text"]);
			expect(result.code).not.toBe(0);
			expect(result.text).toContain(message as string);
		}
		await setCheck("head -c 5000 /dev/zero | tr '\\0' x >&2; exit 1");
		const long = await output(["task", "edit", "1", "-d", "Text"]);
		expect(long.text).toContain("x".repeat(2000));
		expect(long.text).not.toContain("x".repeat(2001));
		expect(await snapshot()).toEqual(before);
	});

	it("allows a command that does not read a large input", async () => {
		await createTasks(1);
		await setCheck("exit 0");
		await ok("task", "edit", "1", "-d", "long text ".repeat(20_000));
	});

	it("refuses after 5 seconds and stops the processes the command started", async () => {
		await createTasks(1);
		await setCheck("sleep 30 & echo $! > child.pid; wait");
		const before = await snapshot();
		const started = Date.now();
		const result = await output(["task", "edit", "1", "-d", "Text"]);
		expect(Date.now() - started).toBeLessThan(15_000);
		expect(result.text).toContain("did not finish within 5 seconds");
		expect(await snapshot()).toEqual(before);
		const pid = Number(await readFile(join(dir, "child.pid"), "utf8"));
		expect(() => process.kill(pid, 0)).toThrow();
	}, 20_000);

	it("saves five tasks written at once", async () => {
		await createTasks(5);
		await clearChecks();
		const results = await Promise.all([1, 2, 3, 4, 5].map((id) => output(["task", "edit", `${id}`, "-d", "Mine"])));
		expect(results.map((result) => result.code)).toEqual([0, 0, 0, 0, 0]);
		expect(await checks()).toHaveLength(5);
	});

	it("starts no command without the setting", async () => {
		const path = await configPath();
		await Bun.write(path, (await readFile(path, "utf8")).replace(/^beforeTaskSave:.*\n/m, ""));
		await createTasks(2);
		await ok("task", "edit", "1", "2", "-s", "In Progress");
		await new Core(dir).moveTasksToStatus({ taskIds: ["1", "2"], targetStatus: "Done" });
		expect(await checks()).toHaveLength(0);
	});
});
