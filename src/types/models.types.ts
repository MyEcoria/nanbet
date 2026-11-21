import type { Optional } from 'sequelize';

export type DecimalValue = number | string;

export interface UserAttributes {
  id: string;
  address: string;
  depositAddress: string;
  balanceXNO: DecimalValue;
  balanceBAN: DecimalValue;
  balanceXRO: DecimalValue;
  balanceANA: DecimalValue;
  balanceXDG: DecimalValue;
  balanceNANUSD: DecimalValue;
  balanceNANBTC: DecimalValue;
  nanchatGroupMember: boolean;
  wheelSpunAt: Date | null;
  createdAt: Date;
}

export interface UserCreationAttributes
  extends Optional<
    UserAttributes,
    | 'id'
    | 'createdAt'
    | 'depositAddress'
    | 'balanceXNO'
    | 'balanceBAN'
    | 'balanceXRO'
    | 'balanceANA'
    | 'balanceXDG'
    | 'balanceNANUSD'
    | 'balanceNANBTC'
    | 'nanchatGroupMember'
    | 'wheelSpunAt'
  > {}

export interface DepositAttributes {
  id: string;
  userId: string;
  ticker: string;
  txHash: string;
  amountRaw: string;
  amountMega: DecimalValue;
  status: 'credited' | 'swept';
  sweepTxHash: string | null;
  createdAt: Date;
  sweptAt: Date | null;
}

export interface DepositCreationAttributes
  extends Optional<DepositAttributes, 'id' | 'status' | 'sweepTxHash' | 'createdAt' | 'sweptAt'> {}

export interface LoginHistoryAttributes {
  id: string;
  userId: string | null;
  ipAddress: string;
  createdAt: Date;
  validityHours: number;
  sessionId: string;
  message: string;
  isAuthenticated: boolean;
  authToken: string | null;
  authTokenHash: string | null;
  expiresAt: Date;
}

export interface LoginHistoryCreationAttributes
  extends Optional<
    LoginHistoryAttributes,
    | 'id'
    | 'createdAt'
    | 'validityHours'
    | 'userId'
    | 'isAuthenticated'
    | 'authToken'
    | 'authTokenHash'
  > {}

export interface CrashGameAttributes {
  id: string;
  gameNumber: number;
  serverSeed: string;
  serverSeedHash: string;
  crashPoint: number;
  startedAt: Date;
  crashedAt: Date | null;
  status: 'pending' | 'betting' | 'running' | 'crashed';
  createdAt: Date;
}

export interface CrashGameCreationAttributes
  extends Optional<
    CrashGameAttributes,
    'id' | 'createdAt' | 'gameNumber' | 'startedAt' | 'crashedAt' | 'status'
  > {}

export interface CrashBetAttributes {
  id: string;
  userId: string;
  gameId: string;
  currency: string;
  betAmount: DecimalValue;
  cashOutAt: number | null;
  profit: DecimalValue;
  status: 'pending' | 'playing' | 'cashed_out' | 'lost';
  createdAt: Date;
  cashOutTime: Date | null;
}

export interface CrashBetCreationAttributes
  extends Optional<
    CrashBetAttributes,
    'id' | 'createdAt' | 'cashOutAt' | 'profit' | 'status' | 'cashOutTime'
  > {}

export type WithdrawalStatus =
  | 'pending'
  | 'processing'
  | 'completed'
  | 'failed'
  | 'cancelled'
  | 'manual_review';

export interface WithdrawalAttributes {
  id: string;
  userId: string;
  currency: string;
  amount: DecimalValue;
  destinationAddress: string;
  status: WithdrawalStatus;
  transactionHash: string | null;
  failureReason: string | null;
  createdAt: Date;
  updatedAt: Date;
  processedAt: Date | null;
}

export interface WithdrawalCreationAttributes
  extends Optional<
    WithdrawalAttributes,
    | 'id'
    | 'createdAt'
    | 'updatedAt'
    | 'status'
    | 'transactionHash'
    | 'failureReason'
    | 'processedAt'
  > {}
