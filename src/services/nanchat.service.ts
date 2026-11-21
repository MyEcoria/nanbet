import crypto from 'node:crypto';
import { box, tools, wallet } from 'multi-nano-web';
import { col, fn, type Transaction } from 'sequelize';
import { CrashBet, SportsBet, sequelize, User } from '../config/database';
import { addBalance, getBalanceField } from '../utils/balance';
import { logger } from '../utils/logger';

// ---------------------------------------------------------------------------
// Configuration (read from env)
// ---------------------------------------------------------------------------

const NANCHAT_API_URL = process.env.NANCHAT_API_URL || 'https://api.nanchat.com';
const NANCHAT_GROUP_ID = process.env.NANCHAT_GROUP_ID || '';
const NANCHAT_PRIVATE_KEY = process.env.NANCHAT_PRIVATE_KEY || '';
const NANCHAT_FETCH_TIMEOUT_MS = 5_000;
const NANCHAT_TOKEN_CACHE_MS = 10 * 60 * 1000; // 10 minutes

// Anti-Sybil: minimum USD-equivalent wagered volume required before spinning the welcome wheel
export const MIN_WHEEL_VOLUME_USD = Number.parseFloat(process.env.WHEEL_MIN_VOLUME_USD || '1');

let cachedNanChatToken: { token: string; expiresAt: number } | null = null;

// Reference conversion rates to USD for volume scoring & eligibility
const USD_RATES: Record<string, number> = {
  NANUSD: 1,
  XNO: 0.44,
  BAN: 0.0004693,
  XRO: 0.0002054,
  ANA: 0.000001482,
  XDG: 0.00294,
  NANBTC: 60000,
};

// ---------------------------------------------------------------------------
// Prize table
// ---------------------------------------------------------------------------

export type WheelPrize =
  | { currency: 'XNO'; amount: 0.1 | 0.5 | 1 | 5 }
  | { currency: 'NANUSD'; amount: 0.1 | 0.5 | 1 | 5 }
  | { currency: 'BAN'; amount: 100 | 500 | 1000 | 10000 }
  | { currency: 'NONE'; amount: 0 };

const PRIZE_TABLE: WheelPrize[] = [
  { currency: 'NONE', amount: 0 }, // 0   score  0–18  → rien
  { currency: 'XNO', amount: 0.1 }, // 1   score 19–29
  { currency: 'XNO', amount: 0.5 }, // 2   score 30–39
  { currency: 'BAN', amount: 100 }, // 3   score 40–49
  { currency: 'NANUSD', amount: 0.1 }, // 4   score 50–59
  { currency: 'BAN', amount: 500 }, // 5   score 60–67
  { currency: 'NANUSD', amount: 0.5 }, // 6   score 68–74
  { currency: 'XNO', amount: 1 }, // 7   score 75–80
  { currency: 'NANUSD', amount: 1 }, // 8   score 81–85
  { currency: 'BAN', amount: 1000 }, // 9   score 86–89
  { currency: 'XNO', amount: 5 }, // 10  score 90–93
  { currency: 'NANUSD', amount: 5 }, // 11  score 94–96
  { currency: 'BAN', amount: 10000 }, // 12  score 97–98
  { currency: 'NANUSD', amount: 5 }, // 13  score 99–100 (jackpot rare)
];

// Maps a score 0–100 to a prize table index
function scoreToPrizeIndex(score: number): number {
  if (score < 19) return 0;
  if (score < 30) return 1;
  if (score < 40) return 2;
  if (score < 50) return 3;
  if (score < 60) return 4;
  if (score < 68) return 5;
  if (score < 75) return 6;
  if (score < 81) return 7;
  if (score < 86) return 8;
  if (score < 90) return 9;
  if (score < 94) return 10;
  if (score < 97) return 11;
  if (score < 99) return 12;
  return 13;
}

// ---------------------------------------------------------------------------
// NanChat authentication (with short-lived token cache & timeouts)
// ---------------------------------------------------------------------------

async function authenticateNanChat(forceRefresh = false): Promise<string> {
  if (!NANCHAT_PRIVATE_KEY) {
    throw new Error('NANCHAT_PRIVATE_KEY is not set');
  }
  if (!NANCHAT_GROUP_ID) {
    throw new Error('NANCHAT_GROUP_ID is not set');
  }

  if (!forceRefresh && cachedNanChatToken && Date.now() < cachedNanChatToken.expiresAt) {
    return cachedNanChatToken.token;
  }

  const accountData = wallet.fromLegacySeed(NANCHAT_PRIVATE_KEY).accounts[0];
  const account = accountData.address;
  const derivedPrivateKey = accountData.privateKey;

  const date = new Date().toISOString();
  const loginMessage = `Login to nanwallet.com chat. Date:${date}`;
  const signature = tools.sign(derivedPrivateKey, `Signed Message: ${loginMessage}`);

  const response = await fetch(`${NANCHAT_API_URL}/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ account, message: loginMessage, signature }),
    signal: AbortSignal.timeout(NANCHAT_FETCH_TIMEOUT_MS),
  });

  if (!response.ok) {
    const body = await response.text().catch(() => '');
    throw new Error(`NanChat auth failed (${response.status}): ${body}`);
  }

  const data = (await response.json()) as { token: string };
  cachedNanChatToken = {
    token: data.token,
    expiresAt: Date.now() + NANCHAT_TOKEN_CACHE_MS,
  };
  return data.token;
}

// ---------------------------------------------------------------------------
// Async shared-key distribution (offloads O(N) re-encryption from HTTP path)
// ---------------------------------------------------------------------------

async function distributeSharedKeysAsync(
  participants: string[],
  derivedPrivateKey: string,
  token: string
): Promise<void> {
  const sharedWallet = wallet.generate();
  const sharedAccount = sharedWallet.accounts[0];
  const sharedPk = sharedAccount.privateKey;
  const sharedAddress = sharedAccount.address;

  logger.info('NanChat: distributing shared key asynchronously', {
    groupId: NANCHAT_GROUP_ID,
    participantCount: participants.length,
  });

  const sharedKeys = participants.map((participant) => ({
    sharedAccount: sharedAddress,
    encryptedKey: box.encrypt(sharedPk, participant, derivedPrivateKey),
    toAccount: participant,
  }));

  const keysResponse = await fetch(`${NANCHAT_API_URL}/sharedKeys`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      token,
    },
    body: JSON.stringify({
      chatId: NANCHAT_GROUP_ID,
      sharedKeys,
    }),
    signal: AbortSignal.timeout(NANCHAT_FETCH_TIMEOUT_MS),
  });

  if (!keysResponse.ok) {
    const body = await keysResponse.text().catch(() => '');
    throw new Error(`NanChat sharedKeys failed (${keysResponse.status}): ${body}`);
  }

  logger.info('NanChat: shared keys distributed successfully', {
    groupId: NANCHAT_GROUP_ID,
    participantCount: participants.length,
  });
}

// ---------------------------------------------------------------------------
// Add member to group
// ---------------------------------------------------------------------------

/**
 * Authenticates with NanChat, adds a member to the configured group (verified
 * synchronously), then distributes the refreshed shared key asynchronously so
 * O(N) encryption does not block the HTTP request path.
 */
export async function addMemberToGroup(memberAddress: string): Promise<void> {
  const accountData = wallet.fromLegacySeed(NANCHAT_PRIVATE_KEY).accounts[0];
  const derivedPrivateKey = accountData.privateKey;

  let token = await authenticateNanChat();

  const requestAdd = (authToken: string) =>
    fetch(`${NANCHAT_API_URL}/add-participants`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        token: authToken,
      },
      body: JSON.stringify({
        chatId: NANCHAT_GROUP_ID,
        participants: [memberAddress],
      }),
      signal: AbortSignal.timeout(NANCHAT_FETCH_TIMEOUT_MS),
    });

  let addResponse = await requestAdd(token);

  // Retry once with a fresh token if cached token expired early
  if (addResponse.status === 401) {
    cachedNanChatToken = null;
    token = await authenticateNanChat(true);
    addResponse = await requestAdd(token);
  }

  if (!addResponse.ok) {
    const body = await addResponse.text().catch(() => '');
    throw new Error(`NanChat add-participants failed (${addResponse.status}): ${body}`);
  }

  const updatedChat = (await addResponse.json()) as {
    participants: (string | { account?: string; _id?: string })[];
  };

  logger.info('NanChat: member added to group', { memberAddress, groupId: NANCHAT_GROUP_ID });

  const participants = (updatedChat.participants || [])
    .map((p) => (typeof p === 'string' ? p : (p.account ?? p._id ?? '')))
    .filter(Boolean);

  // Fire-and-forget O(N) shared-key re-encryption so HTTP latency stays O(1)
  if (participants.length > 0) {
    void distributeSharedKeysAsync(participants, derivedPrivateKey, token).catch((error) => {
      logger.error('NanChat: async sharedKeys distribution failed', {
        groupId: NANCHAT_GROUP_ID,
        error: error instanceof Error ? error.message : String(error),
      });
    });
  }
}

// ---------------------------------------------------------------------------
// User wager volume helper (Crash + Sports)
// ---------------------------------------------------------------------------

export async function getUserWagerVolumeUSD(
  userId: string,
  transaction?: Transaction
): Promise<number> {
  const [crashRows, sportsRows] = await Promise.all([
    CrashBet.findAll({
      where: { userId },
      attributes: ['currency', [fn('SUM', col('betAmount')), 'totalAmount']],
      group: ['currency'],
      raw: true,
      transaction,
    }) as unknown as Promise<{ currency: string; totalAmount: string }[]>,
    SportsBet.findAll({
      where: { userId },
      attributes: ['currency', [fn('SUM', col('amount')), 'totalAmount']],
      group: ['currency'],
      raw: true,
      transaction,
    }) as unknown as Promise<{ currency: string; totalAmount: string }[]>,
  ]);

  let totalVolumeUSD = 0;
  for (const row of [...crashRows, ...sportsRows]) {
    const rate = Object.hasOwn(USD_RATES, row.currency) ? USD_RATES[row.currency] : 0;
    const amount = Number.parseFloat(row.totalAmount);
    if (Number.isFinite(amount) && amount > 0) {
      totalVolumeUSD += amount * rate;
    }
  }

  return totalVolumeUSD;
}

// ---------------------------------------------------------------------------
// Wheel computation
// ---------------------------------------------------------------------------

/**
 * Computes a server-side randomized wheel result for an eligible user.
 *
 * Score breakdown (0–100):
 *  - ageScore    (0–40): days since account creation, capped at 365 days
 *  - volumeScore (0–40): total bet volume converted to USD, capped at $100
 *  - luckScore   (0–20): cryptographically secure server-side random integer
 */
export async function computeWheelResult(
  user: User,
  precomputedVolumeUSD?: number
): Promise<WheelPrize> {
  const ageMs = Math.max(0, Date.now() - new Date(user.createdAt).getTime());
  const ageDays = ageMs / (1000 * 60 * 60 * 24);
  const ageScore = Math.min(40, Math.round((ageDays / 365) * 40));

  const totalVolumeUSD =
    precomputedVolumeUSD !== undefined
      ? precomputedVolumeUSD
      : await getUserWagerVolumeUSD(user.id);

  // Cap at $100 → score 0–40
  const volumeScore = Math.min(40, Math.round((Math.min(totalVolumeUSD, 100) / 100) * 40));

  // Server-side CSPRNG luck score (0–20) — prevents offline address grinding
  const luckScore = crypto.randomInt(0, 21);

  const totalScore = ageScore + volumeScore + luckScore;
  const prizeIndex = scoreToPrizeIndex(totalScore);
  const prize = PRIZE_TABLE[prizeIndex];

  logger.info('NanChat wheel computed', {
    userId: user.id,
    ageScore,
    volumeScore,
    luckScore,
    totalScore,
    prize,
  });

  return prize;
}

// ---------------------------------------------------------------------------
// Credit prize to user balance (transactional + row lock + Big.js)
// ---------------------------------------------------------------------------

export async function creditWheelPrize(userId: string, prize: WheelPrize): Promise<void> {
  if (prize.currency === 'NONE') {
    return;
  }

  const balanceField = getBalanceField(prize.currency);

  await sequelize.transaction(async (t) => {
    const lockedUser = await User.findByPk(userId, {
      transaction: t,
      lock: t.LOCK.UPDATE,
    });

    if (!lockedUser) {
      throw new Error('User not found when crediting wheel prize');
    }

    const currentBalance = String(lockedUser[balanceField] ?? '0');
    const newBalance = addBalance(currentBalance, prize.amount);

    await lockedUser.update({ [balanceField]: newBalance }, { transaction: t });

    logger.info('NanChat wheel prize credited', {
      userId,
      currency: prize.currency,
      amount: prize.amount,
      previousBalance: currentBalance,
      newBalance,
    });
  });
}
