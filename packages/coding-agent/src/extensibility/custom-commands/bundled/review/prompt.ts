import { prompt, spillUrl } from "@oh-my-pi/pi-utils";
import type { ReadonlySessionManager } from "../../../../session/session-manager";
import workspaceReviewTemplate from "../../../../fork/prompts/commands/review-workspace.md" with { type: "text" };
import { readWorkspaceReview, type WorkspaceReviewKind } from "./workspace";
import annotationsTemplate from "./prompts/annotations.md" with { type: "text" };
import reviewRequestTemplate from "../../../../fork/prompts/commands/review-request.md" with { type: "text" };
import type { CodeReviewAnnotation } from "../annotate/annotation-types";
import { getRecommendedReviewAgentCount, getReviewDiffPreview, type ReviewDiffSnapshot } from "./diff";
import type { ResolvedReviewTarget } from "./target";

const LARGE_DIFF_CHARACTER_LIMIT = 50_000;
const LARGE_DIFF_FILE_LIMIT = 20;

export interface FormatCodeReviewAnnotationsOptions {
	forReviewer: boolean;
	supplementalInstructions?: string;
}

type RenderedAnnotation = CodeReviewAnnotation & {
	pathLabel: string;
	lineLabel?: string;
	isLine: boolean;
};

interface ReviewPromptFile {
	path: string;
	oldPath?: string;
	diffIndex?: number;
	untracked?: boolean;
	diffUrl?: string;
	linesAdded: number;
	linesRemoved: number;
	ext: string;
	hunksPreview?: string;
}

function formatPathLabel(annotation: CodeReviewAnnotation): string {
	return annotation.occurrence > 1 ? `${annotation.path} (${annotation.occurrence})` : annotation.path;
}

function formatLineLabel(annotation: Extract<CodeReviewAnnotation, { scope: "line" }>): string {
	if (annotation.oldLine !== undefined && annotation.newLine !== undefined) {
		return `old ${annotation.oldLine}, new ${annotation.newLine}`;
	}
	if (annotation.newLine !== undefined) return `new ${annotation.newLine}`;
	if (annotation.oldLine !== undefined) return `old ${annotation.oldLine}`;
	return "hunk";
}

function renderReviewPromptFile(
	file: ReviewDiffSnapshot["files"][number],
	previewLines: number,
	prDiffUrl?: string,
	prDiffQuery = "",
): ReviewPromptFile {
	return {
		path: file.path,
		oldPath: file.oldPath !== file.path ? file.oldPath : undefined,
		diffIndex: file.diffIndex,
		diffUrl: prDiffUrl ? `${prDiffUrl}/${file.diffIndex}${prDiffQuery}` : undefined,
		linesAdded: file.linesAdded,
		linesRemoved: file.linesRemoved,
		ext: file.path.match(/\.([^.]+)$/)?.[1] ?? "",
		hunksPreview: previewLines > 0 ? getReviewDiffPreview(file.rawDiff, previewLines) : "",
	};
}

/** Formats exact annotations for a reviewer prompt or editor paste. */
export function formatCodeReviewAnnotations(
	annotations: readonly CodeReviewAnnotation[],
	options: FormatCodeReviewAnnotationsOptions,
): string | undefined {
	const supplementalInstructions = options.supplementalInstructions?.trim();
	if (annotations.length === 0 && !supplementalInstructions) return undefined;
	const renderedAnnotations: RenderedAnnotation[] = annotations.map(annotation =>
		annotation.scope === "line"
			? {
					...annotation,
					pathLabel: formatPathLabel(annotation),
					lineLabel: formatLineLabel(annotation),
					isLine: true,
				}
			: {
					...annotation,
					pathLabel: formatPathLabel(annotation),
					isLine: false,
				},
	);
	return prompt.render(annotationsTemplate, {
		forReviewer: options.forReviewer,
		annotations: renderedAnnotations,
		supplementalInstructions,
	});
}

/** Build pasteable notes or a full review request from a frozen diff. */
export function buildCodeReviewFeedback(
	target: ResolvedReviewTarget,
	annotations: readonly CodeReviewAnnotation[],
	review: boolean,
	focus: string | undefined,
): string | undefined {
	const formatted = formatCodeReviewAnnotations(annotations, {
		forReviewer: review,
		supplementalInstructions: focus,
	});
	return review ? buildReviewPrompt(target, formatted, "annotate") : formatted;
}

function exceedsInlineDiffLimit(target: ResolvedReviewTarget): boolean {
	return target.rawDiff.length > LARGE_DIFF_CHARACTER_LIMIT || target.snapshot.files.length > LARGE_DIFF_FILE_LIMIT;
}

// Keep large inventories outside the conversation. Line numbers are stable batch IDs
// shared by the main agent and reviewers, including after context compaction.
const REVIEW_BATCH_FILES = 32;

export async function buildWorkspaceReviewPrompt(
	session: ReadonlySessionManager,
	cwd: string,
	kind: WorkspaceReviewKind,
	additionalInstructions?: string,
): Promise<string> {
	const { root, baseline, files } = await readWorkspaceReview(cwd, kind);
	files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
	const manifest = files
		.map(({ status, path, oldPath }) => JSON.stringify(oldPath ? [status, path, oldPath] : [status, path]))
		.join("\n");
	let manifestUrl: string | undefined;
	if (files.length > REVIEW_BATCH_FILES || manifest.length > LARGE_DIFF_CHARACTER_LIMIT) {
		const id = await session.saveArtifact(manifest);
		if (!id) throw new Error("Could not save the review file list");
		manifestUrl = spillUrl(id);
	}
	return prompt.render(workspaceReviewTemplate, {
		repository: root,
		baseline,
		fileCount: files.length,
		batchSize: REVIEW_BATCH_FILES,
		manifestUrl,
		manifest: manifestUrl ? undefined : manifest,
		additionalInstructions,
	});
}

/** Throws when a supplied patch is too large to embed in a review request; other targets pass. */
export function assertReviewablePatchSize(target: ResolvedReviewTarget): void {
	if (target.kind === "patch" && exceedsInlineDiffLimit(target)) {
		throw new Error(
			`Supplied diff exceeds the review limit (${LARGE_DIFF_CHARACTER_LIMIT} characters or ${LARGE_DIFF_FILE_LIMIT} files); split it into smaller patches.`,
		);
	}
}

export function buildReviewPrompt(
	target: ResolvedReviewTarget,
	additionalInstructions?: string,
	source: "review" | "annotate" = "review",
): string {
	assertReviewablePatchSize(target);
	const delegateDiff = source === "review" && target.kind !== "patch";
	const skipDiff = delegateDiff || exceedsInlineDiffLimit(target);
	const linesPerFile = !delegateDiff && skipDiff ? Math.max(5, Math.floor(100 / target.snapshot.files.length)) : 0;
	const prDiffQuery = target.prDiffQuery ?? "";
	const files = target.snapshot.files.map(file =>
		renderReviewPromptFile(file, linesPerFile, target.prDiffUrl, prDiffQuery),
	);
	let { totalAdded } = target.snapshot;
	for (const { path, linesAdded } of target.untracked ?? []) {
		files.push({ path, linesAdded, linesRemoved: 0, ext: path.match(/\.([^.]+)$/)?.[1] ?? "", untracked: true });
		totalAdded += linesAdded;
	}
	const agentCount = getRecommendedReviewAgentCount(files.length, totalAdded + target.snapshot.totalRemoved);
	return prompt.render(reviewRequestTemplate, {
		mode: target.mode,
		repository: target.repository,
		files,
		excluded: target.snapshot.excluded,
		totalAdded,
		hasUntracked: !!target.untracked?.length,
		totalRemoved: target.snapshot.totalRemoved,
		agentCount,
		multiAgent: agentCount > 1,
		skipDiff,
		linesPerFile,
		rawDiff: skipDiff ? undefined : target.rawDiff.trim(),
		localReview: delegateDiff && target.kind !== "pr" ? target.kind : undefined,
		diffInstruction: target.diffInstruction,
		contextInstruction: target.contextInstruction,
		suppliedPatch: target.kind === "patch",
		prDiffUrl: target.prDiffUrl,
		prDiffQuery,
		additionalInstructions: additionalInstructions?.trim(),
	});
}
