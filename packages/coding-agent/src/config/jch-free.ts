import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { authPolicyFor } from "@oh-my-pi/pi-catalog/compat/auth";
import { seedModels } from "@oh-my-pi/pi-catalog/compat/providers";

export const JCH_FREE_PROVIDER = "jch";
export const JCH_FREE_MODEL = buildModel(seedModels(JCH_FREE_PROVIDER)[0]!);
export const JCH_FREE_AUTH_ERROR =
	"jch/free requires an OpenCode Go API key. Configure OpenCode Go with /login or omp login opencode-go.";

export function isJchFree(model: { provider: string; id: string }): boolean {
	return model.provider === JCH_FREE_MODEL.provider && model.id === JCH_FREE_MODEL.id;
}

export function getGoProvider(): string {
	return authPolicyFor(JCH_FREE_PROVIDER)!.storeAs!;
}
