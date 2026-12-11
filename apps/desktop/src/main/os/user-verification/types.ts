/**
 * - `verified`: the system confirmed that the person at the machine owns the account.
 * - `rejected`: the person cancelled or failed the check.
 * - `unavailable`: this system has no check the application can ask for.
 */
export type VerificationResult = 'verified' | 'rejected' | 'unavailable';

/** Asks the operating system to confirm who is at the machine before something sensitive is shown. */
export interface UserVerification {
  /** False where no check exists; `verify` then answers `unavailable` without asking anything. */
  readonly available: boolean;
  /** `reason` is the sentence the system shows with its prompt. */
  verify(reason: string): Promise<VerificationResult>;
}
