import { describe, expect, it } from "bun:test";
import { JSDOM } from "jsdom";
import { renderToString } from "react-dom/server";
import { MemoryRouter } from "react-router-dom";
import type { Task } from "../types/index.ts";
import TaskQuestions from "../web/components/TaskQuestions.tsx";
import { I18nProvider } from "../web/contexts/I18nContext.tsx";

const BODY = [
	"Move the old backups, or delete them?",
	"",
	"**Why:** the disk is [full](https://example.com/disk).",
	"WORK: ev-512 <staging>",
	"",
	"1. **Move them:** keeps everything.",
	"2. Delete them.",
].join("\n");

function questionBody(answered: boolean): Element {
	const task: Task = {
		id: "TASK-1",
		title: "Backups",
		status: "To Do",
		assignee: [],
		createdDate: "2026-12-27",
		labels: [],
		dependencies: [],
		questions: [
			{
				index: 1,
				body: BODY,
				createdDate: "2026-12-27",
				...(answered && { answer: { body: "Move them", createdDate: "2026-12-28" } }),
			},
		],
	};
	const html = renderToString(
		<MemoryRouter>
			<I18nProvider>
				<TaskQuestions task={task} canWrite={false} onSave={async () => {}} theme="light" />
			</I18nProvider>
		</MemoryRouter>,
	);
	const body = new JSDOM(html).window.document.querySelector("#q1 .task-markdown");
	if (!body) throw new Error("The question is missing.");
	return body;
}

describe("TaskQuestions", () => {
	for (const answered of [false, true]) {
		it(`shows Markdown in ${answered ? "an answered" : "an open"} question and keeps HTML as text`, () => {
			const body = questionBody(answered);
			expect(Array.from(body.querySelectorAll("strong"), (e) => e.textContent)).toEqual(["Why:", "Move them:"]);
			expect(body.querySelector("a[href='https://example.com/disk']")?.textContent).toBe("full");
			expect(body.querySelectorAll("ol > li")).toHaveLength(2);
			expect(body.textContent).toContain("ev-512 <staging>");
			// The browser shows a single line break only while it is in the text and this rule applies.
			expect(body.textContent).toContain("full.\nWORK:");
			expect(body.classList.contains("[&_p]:whitespace-pre-line")).toBe(true);
		});
	}
});
