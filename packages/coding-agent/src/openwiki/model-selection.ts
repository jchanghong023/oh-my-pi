import { isCompanyOffline } from "@oh-my-pi/pi-utils";
import type * as CompanyModels from "../config/company-models";
import type * as SettingsModule from "../config/settings";

export type OpenWikiModelRole = "default" | "plan";
export type OpenWikiModelScope = { cwd: string; agentDir: string };

interface OpenWikiModelPreview {
	/** Origin of the selector, or conditional/default selection when none is configured. */
	source: "selector" | `${OpenWikiModelRole}-role` | "company-default" | "automatic";
	/** The requested selector or configured role value, not a verified model ID. */
	selector?: string;
	/** Why the runtime model cannot be determined by this read-only preview. */
	reason: string;
}

export function validateOpenWikiModelSelector(selector: string): void {
	if (!selector.trim()) throw new Error("OpenWiki model selector cannot be empty");
}

export function needsPlannerSelection(
	pageSelector: string | undefined,
	plannerSelector: string | undefined,
	planRole: string | undefined,
): boolean {
	return plannerSelector !== pageSelector || (plannerSelector === undefined && Boolean(planRole));
}

/** Preview both roles without opening credentials or validating the runtime lane. */
export async function previewOpenWikiModels(
	scope: OpenWikiModelScope,
	pageSelector?: string,
	plannerSelector = pageSelector,
): Promise<{ page: OpenWikiModelPreview; planner: OpenWikiModelPreview }> {
	const { Settings }: typeof SettingsModule = require("../config/settings");
	const settings = await Settings.loadReadOnly(scope);
	// Capture configured values before defaults fill absent roles. A role
	// cleared with `null` stays undefined, while an absent role gains a default.
	const pageConfigured = settings.getModelRole("default");
	const planConfigured = plannerSelector === undefined ? settings.getModelRole("plan") : undefined;
	let restoreDefaults: (() => void) | undefined;
	if (isCompanyOffline()) {
		const { COMPANY_OFFLINE_ROLE_DEFAULTS }: typeof CompanyModels = require("../config/company-models");
		// Report conditional defaults without reading Claude settings or auth state.
		restoreDefaults = settings.installModelRoleDefaults(COMPANY_OFFLINE_ROLE_DEFAULTS);
	}
	try {
		const page = previewModelSelection(
			pageSelector,
			"default",
			pageConfigured,
			pageConfigured ? undefined : settings.getModelRole("default"),
		);
		const planCompany = plannerSelector === undefined && !planConfigured ? settings.getModelRole("plan") : undefined;
		const planner = needsPlannerSelection(pageSelector, plannerSelector, planConfigured || planCompany)
			? previewModelSelection(plannerSelector, "plan", planConfigured, planCompany)
			: page;
		return { page, planner };
	} finally {
		restoreDefaults?.();
	}
}

function previewModelSelection(
	selector: string | undefined,
	role: OpenWikiModelRole,
	roleValue: string | undefined,
	companyDefault: string | undefined,
): OpenWikiModelPreview {
	if (selector !== undefined) {
		validateOpenWikiModelSelector(selector);
		return {
			source: "selector",
			selector,
			reason: "Unverified selector; the model is resolved at runtime using the model registry and availability.",
		};
	}

	if (roleValue) {
		return {
			source: `${role}-role`,
			selector: roleValue,
			reason: `Unverified ${role} role; the model is resolved at runtime using the model registry and availability.`,
		};
	}

	if (companyDefault) {
		return {
			source: "company-default",
			selector: companyDefault,
			reason: `Conditional OMP_OFFLINE ${role} default; used only if the company lane is valid at runtime. No credentials were checked.`,
		};
	}

	return {
		source: "automatic",
		reason:
			"No default role is configured; the model is selected automatically at runtime based on availability and runtime defaults.",
	};
}
