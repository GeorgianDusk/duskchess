/**
 * Application-agnostic Dusk 1v1 escrow client & recovery core (V1 escrow wire ABI).
 *
 * Consumers supplying their own pinned contract registry and chain/branding config
 * can import from `@duskchess/escrow-client/core` without loading DuskChess deployment pins
 * or branding. `createEscrowClient` and `openEscrow` need a `config` with the app's name here.
 *
 * Note: record decoders and action encoders currently speak the V1 contract ABI
 * (`white`/`black`/`game_hash`, `matches_with_funds_page`). V2 neutral contract ABI
 * (`crates/escrow-1v1`) support will be layered as an explicit V2 adapter.
 */
export {
  argsOf,
  blocksLeft,
  canonicalAction,
  depositOf,
  effectVisible,
  evaluateAction,
  matchIdOf,
  mayBeLostRace,
  panicCode,
  type ActionContext,
  type EscrowAction,
  type EscrowFn,
  type Verdict,
} from "#actions";
export {
  BLOCK_SECONDS,
  createContractRegistry,
  DEADLINE_SAFETY_BUFFER_BLOCKS,
  DEFAULT_GAS_LIMIT,
  DEFAULT_GAS_PRICE,
  defaultTitlesForApp,
  DUSK_TESTNET_CHAIN,
  parseHex64,
  resolveClientConfig,
  validatePolicyOverrides,
  type ContractEntry,
  type ContractEntrySpec,
  type ContractRegistry,
  type EscrowChainConfig,
  type EscrowClientConfig,
  type EscrowDisplayConfig,
  type ResolvedEscrowClientConfig,
  type ValidatedPolicy,
} from "#config";
export {
  ContractReadError,
  createEscrowClient,
  DeploymentError,
  deriveMatchId,
  openEscrow,
  randomSalt,
  type EscrowClient,
  type EscrowClientParts,
  type NodeFacts,
  type OpenEscrowOptions,
  type SubmitResult,
} from "#escrow";
export {
  callMismatch,
  checkFunding,
  findJoinTx,
  pollFinality,
  type ExpectedCall,
  type ExpectedFunding,
  type FinalityResult,
  type FundingVerdict,
  type TxProgress,
} from "#funding";
export {
  decodeFundsPage,
  FIRST_CURSOR,
  MAX_FUNDS_PAGES,
  readAllPages,
  RECORDS_PER_PAGE,
  type FundsList,
  type FundsPage,
} from "#pages";
export {
  creatorOf,
  decodeMatch,
  decodeStatus,
  expiryHeight,
  heldFor,
  isPayable,
  MATCH_STATES,
  opponentOf,
  OUTCOMES,
  RESOLUTIONS,
  SIDES,
  type EscrowStatus,
  type MatchRecord,
  type MatchState,
  type Outcome,
  type Resolution,
  type Side,
} from "#records";
export {
  aboutDuration,
  ADDRESS_PLACEHOLDER,
  loadRecoverable,
  MAX_RECORD_AGE_BLOCKS,
  planRecovery,
  readRecoverableMatches,
  recoveryCommand,
  staleRecords,
  type RecoverableMatch,
  type RecoverableMatches,
  type RecoveryPlan,
  type RecoveryStep,
} from "#recovery";
export { isLocked, lookForEffect, recheckAction, runAction, type TxState } from "#runner";
export {
  bytes32,
  formatDusk,
  hexOfBytes32,
  parseAccount,
  parseBytes32Hex,
  parseSignature,
  toU64,
  validateStakeLux,
  ValueError,
} from "#values";
