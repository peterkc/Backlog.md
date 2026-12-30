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
	"**Why:** the disk is full.",
	"WORK: ev-512",
	"",
	"1. **Move them:** keeps everything.",
	"Cost: one hour.",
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
				answers: answered ? [{ body: "Move them", createdDate: "2026-12-28" }] : [],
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
		it(`keeps plain line breaks in ${answered ? "an answered" : "an open"} question`, () => {
			const body = questionBody(answered);
			expect(body.querySelectorAll("ol > li")).toHaveLength(2);
			// CSS shows the line breaks, so both the breaks and the rule must be there.
			expect(body.textContent).toContain("full.\nWORK:");
			expect(body.textContent).toContain("everything.\nCost:");
			expect(body.className).toContain(":whitespace-pre-line");
		});
	}
});
