import {
  ARENA_ASSIGNMENT_NOT_FOUND_CODE,
  ARENA_ASSIGNMENT_NOT_FOUND_MESSAGE,
  ARENA_CONTROL_PLANE_FAILED_CODE,
  ARENA_CONTROL_PLANE_FAILED_MESSAGE,
  CONTROL_PLANE_UNREACHABLE_CODE,
  CONTROL_PLANE_UNREACHABLE_MESSAGE,
  SINGLE_AGENT_ALLOWANCE_CODE,
  SINGLE_AGENT_ALLOWANCE_MESSAGE,
} from "@getpaseo/protocol/accounts/schemas";

/**
 * The control plane refused a request until the user accepts the current terms. Counted, as the
 * session refusal is (`credentials.ts`): terms are a fact about the account, so a refusal seen on
 * any request means the user's action needs the terms too.
 */
let termsRefusals = 0;

export function noteArenaTermsRefusal(): void {
  termsRefusals += 1;
}

export function arenaTermsRefusals(): number {
  return termsRefusals;
}

/**
 * The control plane refused a request because this build is no longer supported. Counted for the
 * same reason as terms: it holds for every request of this build.
 */
let updateRefusals = 0;

export function noteArenaUpdateRequired(): void {
  updateRefusals += 1;
}

export function arenaUpdateRefusals(): number {
  return updateRefusals;
}

// Marks a failed control-plane answer in the error text itself, so it travels with the request
// that failed: the engine words an assignment failure with the answer's `error`, and the daemon
// recognises its own failure by this mark (`arena/account-session.ts`), not by what else failed at
// the same time.
const failedMark = `[${ARENA_CONTROL_PLANE_FAILED_CODE}]`;

/**
 * The answer that replaces a failed assignment answer. Its text can name a contestant model or a
 * provider (the pool check names an unavailable model), so it never reaches the engine; the
 * router logs it.
 */
export const controlPlaneFailedBody = {
  error: `${ARENA_CONTROL_PLANE_FAILED_MESSAGE} ${failedMark}`,
  code: ARENA_CONTROL_PLANE_FAILED_CODE,
} as const;

const unreachableMark = `[${CONTROL_PLANE_UNREACHABLE_CODE}]`;

/**
 * The answer to an assignment request that got no answer from the control plane, such as a
 * connection that timed out. It carries the same kind of mark, so a battle start that failed on it
 * tells the user to check the network instead of only "Try again".
 */
export const controlPlaneUnreachableBody = {
  error: `${CONTROL_PLANE_UNREACHABLE_MESSAGE} ${unreachableMark}`,
  code: CONTROL_PLANE_UNREACHABLE_CODE,
} as const;

const notFoundMark = `[${ARENA_ASSIGNMENT_NOT_FOUND_CODE}]`;

/**
 * The answer that replaces the control plane's 404 to a reveal: the signed-in account has no
 * assignment for the battle, so it says to sign in with the account that started it instead of
 * "Try again".
 */
export const assignmentNotFoundBody = {
  error: `${ARENA_ASSIGNMENT_NOT_FOUND_MESSAGE} ${notFoundMark}`,
  code: ARENA_ASSIGNMENT_NOT_FOUND_CODE,
} as const;

/**
 * The answer that replaces a single-agent allowance refusal. The daemon words it, so the user
 * learns what to do (vote in battles, or wait) and the control plane's own text stays out.
 */
export const singleAgentAllowanceBody = {
  error: SINGLE_AGENT_ALLOWANCE_MESSAGE,
  code: SINGLE_AGENT_ALLOWANCE_CODE,
} as const;

function carriesMark(error: unknown, mark: string): boolean {
  for (let current = error, depth = 0; current instanceof Error && depth < 5; depth += 1) {
    if (current.message.includes(mark)) return true;
    current = current.cause;
  }
  return false;
}

/** Whether an error, or one of its causes, carries a failed control-plane answer. */
export function isControlPlaneFailure(error: unknown): boolean {
  return carriesMark(error, failedMark);
}

/** Whether an error, or one of its causes, carries an assignment request that got no answer. */
export function isControlPlaneUnreachable(error: unknown): boolean {
  return carriesMark(error, unreachableMark);
}

/** Whether an error, or one of its causes, carries a battle the account has no assignment for. */
export function isAssignmentNotFound(error: unknown): boolean {
  return carriesMark(error, notFoundMark);
}
