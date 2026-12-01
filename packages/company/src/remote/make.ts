import "server-only";
import { callTymo } from "@tymo/platform/api/client";
import { staffCall } from "@tymo/platform/auth/remote";
import type { ApiOp } from "@tymo/platform/api/ops";

/**
 * Builders for the remote engine stubs in this folder. Each stub has the
 * exact type of the engine function it stands for (imported as a type
 * only, so no database code loads in company apps).
 */

/* eslint-disable @typescript-eslint/no-explicit-any -- typed by the caller via the engine's own signature */

/** Public op: every argument goes over the wire (args[0] is the facility slug). */
export function publicOp<F extends (...args: any[]) => Promise<any>>(op: ApiOp): F {
  return (async (...args: unknown[]) => callTymo(op, args)) as unknown as F;
}

/**
 * Staff op: the engine's first parameter (the staff context, or a tenant
 * id) is dropped; Tymo services takes it from the signed-in session.
 */
export function staffOp<F extends (first: any, ...rest: any[]) => Promise<any>>(op: ApiOp): F {
  return (async (_ctx: unknown, ...rest: unknown[]) => staffCall(op, rest)) as unknown as F;
}
