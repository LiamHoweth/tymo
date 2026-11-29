import type { JoinErrors } from "./copy";

/** Result shapes returned by the membership server actions. */

export interface JoinState {
  fieldErrors: JoinErrors;
  error: string | null;
  /** Set when the plan can't be joined at all: the form offers "See plans". */
  planUnavailable: boolean;
  /** Increments per failed attempt so the UI can tell a new error from an old one. */
  attempt: number;
}

export interface PortalState {
  error: string | null;
  attempt: number;
}

export interface FakePayState {
  /** Decline or service problem, shown above the card field. */
  error: string | null;
  /** Problem with the typed card number itself. */
  fieldError: string | null;
  /** The test card needs the "Authenticate this payment" step. */
  needsAction: boolean;
  attempt: number;
}
