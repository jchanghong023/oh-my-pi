import { AsyncLocalStorage } from "node:async_hooks";

interface ApprovalScope {
	binding?: AsyncDisposable;
}

const approvalScope = new AsyncLocalStorage<ApprovalScope>();

/** Isolate bindings from other in-flight calls, even when they share one argument object. */
export async function withToolApprovalScope<T>(run: () => Promise<T>): Promise<T> {
	const scope: ApprovalScope = {};
	try {
		return await approvalScope.run(scope, run);
	} finally {
		await scope.binding?.[Symbol.asyncDispose]();
	}
}

export function getToolApprovalScope(): ApprovalScope | undefined {
	return approvalScope.getStore();
}
