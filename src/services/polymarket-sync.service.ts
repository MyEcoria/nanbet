import { Op } from 'sequelize';
import { SportsMatch } from '../models/SportsMatch.model';
import type { SportsOutcome } from '../types/sports.types';
import { logger } from '../utils/logger';
import { probabilityToOdds } from '../utils/odds';
import { sportsService } from './sports.service';
import { polymarketOddsService } from './sports-odds.service';

const GAMMA_API_URL = process.env.POLYMARKET_GAMMA_API_URL || 'https://gamma-api.polymarket.com';

const SPORTS_CONFIG: { sport: string; tagSlugs: string[] }[] = [
  {
    sport: 'football',
    tagSlugs: (process.env.POLYMARKET_FOOTBALL_TAG_SLUGS || 'soccer,fifa-world-cup').split(','),
  },
  {
    sport: 'tennis',
    tagSlugs: (process.env.POLYMARKET_TENNIS_TAG_SLUGS || 'tennis').split(','),
  },
  {
    sport: 'basketball',
    tagSlugs: (process.env.POLYMARKET_BASKETBALL_TAG_SLUGS || 'basketball').split(','),
  },
  {
    sport: 'baseball',
    tagSlugs: (process.env.POLYMARKET_BASEBALL_TAG_SLUGS || 'baseball').split(','),
  },
];

const MATCH_LIST_INTERVAL_MS = 60_000;
const RESOLUTION_CHECK_INTERVAL_MS = 30_000;
const FETCH_TIMEOUT_MS = 15_000;
const MIN_LIQUIDITY_USD = Number.parseFloat(process.env.SPORTS_MIN_LIQUIDITY_USD || '500');
const STALE_UNRESOLVED_DAYS = Number.parseFloat(process.env.SPORTS_STALE_UNRESOLVED_DAYS || '3');
const MAX_RESOLUTIONS_PER_CYCLE = 30;

// Strict thresholds for market resolution: a valid winning outcome must settle
// near 1.00 (>= 0.95) and every losing outcome near 0.00 (<= 0.05). Anything
// else (e.g., 50/50 cancelled market) voids the match and refunds all bets.
export const RESOLUTION_WIN_THRESHOLD = 0.95;
export const RESOLUTION_LOSE_THRESHOLD = 0.05;

export type ResolutionDecision =
  | { kind: 'winner'; winner: SportsOutcome; winningPrice: number }
  | { kind: 'void'; reason: string };

export function determineStrictResolution(
  outcomes: Array<{ key: SportsOutcome; price: number }>
): ResolutionDecision {
  if (outcomes.length < 2) {
    return { kind: 'void', reason: 'insufficient_outcomes' };
  }

  for (const o of outcomes) {
    if (!Number.isFinite(o.price)) {
      return { kind: 'void', reason: 'non_finite_outcome_price' };
    }
  }

  const winners = outcomes.filter((o) => o.price >= RESOLUTION_WIN_THRESHOLD);
  if (winners.length !== 1) {
    return {
      kind: 'void',
      reason: `ambiguous_or_cancelled_resolution (winners=${winners.length}, prices=${outcomes.map((o) => `${o.key}:${o.price}`).join(',')})`,
    };
  }

  const winner = winners[0];
  const losers = outcomes.filter((o) => o.key !== winner.key);
  const allLosersSettled = losers.every((o) => o.price <= RESOLUTION_LOSE_THRESHOLD);

  if (!allLosersSettled) {
    return {
      kind: 'void',
      reason: `non_zero_losing_outcome (prices=${outcomes.map((o) => `${o.key}:${o.price}`).join(',')})`,
    };
  }

  return { kind: 'winner', winner: winner.key, winningPrice: winner.price };
}

interface GammaMarket {
  id: string;
  question: string;
  conditionId: string;
  groupItemTitle?: string;
  outcomes: string | string[];
  outcomePrices: string | string[];
  clobTokenIds: string | string[];
  closed: boolean;
  active: boolean;
}

interface GammaTeam {
  name: string;
  logo: string;
  ordering: 'home' | 'away';
}

interface GammaEvent {
  id: string;
  slug: string;
  title: string;
  startDate: string;
  startTime: string;
  closed: boolean;
  active: boolean;
  liquidity?: number;
  markets: GammaMarket[];
  teams?: GammaTeam[];
}

interface OutcomePrice {
  price: number;
  tokenId: string;
}

interface ExtractedMatch {
  homeTeam: string;
  awayTeam: string;
  home: OutcomePrice;
  draw: OutcomePrice | null;
  away: OutcomePrice;
}

function parseJsonArrayField(value: string | string[]): string[] {
  if (Array.isArray(value)) return value;
  try {
    const parsed = JSON.parse(value);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function getYesPriceAndToken(market: GammaMarket): OutcomePrice | null {
  const outcomes = parseJsonArrayField(market.outcomes);
  const prices = parseJsonArrayField(market.outcomePrices);
  const tokenIds = parseJsonArrayField(market.clobTokenIds);

  const yesIndex = outcomes.findIndex((o) => o.toLowerCase() === 'yes');
  if (yesIndex === -1 || !prices[yesIndex] || !tokenIds[yesIndex]) return null;

  return { price: Number.parseFloat(prices[yesIndex]), tokenId: tokenIds[yesIndex] };
}

function extractThreeOutcomeMatch(event: GammaEvent): ExtractedMatch | null {
  if (event.markets.length !== 3) return null;

  const vsMatch = event.title.match(/^(.+?)\s+(?:vs\.?|v\.?)\s+(.+)$/i);
  if (!vsMatch || event.title.includes(' - ')) return null;

  const homeTeam = vsMatch[1].trim();
  const awayTeam = vsMatch[2].trim();

  let home: GammaMarket | undefined;
  let draw: GammaMarket | undefined;
  let away: GammaMarket | undefined;

  for (const market of event.markets) {
    const label = (market.groupItemTitle || '').trim().toLowerCase();
    if (!label) continue;

    if (label.startsWith('draw') || label.startsWith('tie')) {
      draw = market;
    } else if (homeTeam.toLowerCase().includes(label) || label.includes(homeTeam.toLowerCase())) {
      home = market;
    } else if (awayTeam.toLowerCase().includes(label) || label.includes(awayTeam.toLowerCase())) {
      away = market;
    }
  }

  if (!home || !draw || !away) return null;

  const homePrice = getYesPriceAndToken(home);
  const drawPrice = getYesPriceAndToken(draw);
  const awayPrice = getYesPriceAndToken(away);
  if (!homePrice || !drawPrice || !awayPrice) return null;

  return { homeTeam, awayTeam, home: homePrice, draw: drawPrice, away: awayPrice };
}

function extractTwoOutcomeMatch(event: GammaEvent): ExtractedMatch | null {
  if (!/^(.+?)\s+(?:vs\.?|v\.?)\s+(.+)$/i.test(event.title) || event.title.includes(' - ')) {
    return null;
  }

  const moneyline = event.markets.find((m) => !(m.groupItemTitle || '').trim());
  if (!moneyline) return null;

  const outcomes = parseJsonArrayField(moneyline.outcomes);
  const prices = parseJsonArrayField(moneyline.outcomePrices);
  const tokenIds = parseJsonArrayField(moneyline.clobTokenIds);

  if (outcomes.length !== 2 || prices.length !== 2 || tokenIds.length !== 2) return null;
  if (!outcomes[0] || !outcomes[1] || !prices[0] || !prices[1] || !tokenIds[0] || !tokenIds[1]) {
    return null;
  }
  if (outcomes[0].toLowerCase() === 'yes' && outcomes[1].toLowerCase() === 'no') return null;

  return {
    homeTeam: outcomes[0],
    awayTeam: outcomes[1],
    home: { price: Number.parseFloat(prices[0]), tokenId: tokenIds[0] },
    draw: null,
    away: { price: Number.parseFloat(prices[1]), tokenId: tokenIds[1] },
  };
}

function extractMatch(event: GammaEvent): ExtractedMatch | null {
  return extractTwoOutcomeMatch(event) ?? extractThreeOutcomeMatch(event);
}

function getTeamFlags(event: GammaEvent): { homeFlag: string; awayFlag: string } {
  const home = event.teams?.find((t) => t.ordering === 'home');
  const away = event.teams?.find((t) => t.ordering === 'away');
  return { homeFlag: home?.logo ?? '', awayFlag: away?.logo ?? '' };
}

class PolymarketSyncService {
  private matchListTimer: NodeJS.Timeout | null = null;
  private resolutionTimer: NodeJS.Timeout | null = null;
  private isSyncingMatches = false;
  private isCheckingResolutions = false;

  public start(): void {
    logger.info('[PolymarketSync] Starting sync service');

    this.fetchAndUpsertMatches().catch((error) => {
      logger.error('[PolymarketSync] Initial match sync failed', { error });
    });

    this.matchListTimer = setInterval(() => {
      if (this.isSyncingMatches) {
        logger.warn('[PolymarketSync] Skipping match sync tick, previous run still in progress');
        return;
      }
      this.isSyncingMatches = true;
      this.fetchAndUpsertMatches()
        .catch((error) => {
          logger.error('[PolymarketSync] Match sync failed', { error });
        })
        .finally(() => {
          this.isSyncingMatches = false;
        });
    }, MATCH_LIST_INTERVAL_MS);

    this.resolutionTimer = setInterval(() => {
      if (this.isCheckingResolutions) {
        logger.warn(
          '[PolymarketSync] Skipping resolution check tick, previous run still in progress'
        );
        return;
      }
      this.isCheckingResolutions = true;
      this.checkResolutions()
        .catch((error) => {
          logger.error('[PolymarketSync] Resolution check failed', { error });
        })
        .finally(() => {
          this.isCheckingResolutions = false;
        });
    }, RESOLUTION_CHECK_INTERVAL_MS);
  }

  public stop(): void {
    if (this.matchListTimer) clearInterval(this.matchListTimer);
    if (this.resolutionTimer) clearInterval(this.resolutionTimer);
  }

  public async fetchAndUpsertMatches(): Promise<void> {
    for (const { sport, tagSlugs } of SPORTS_CONFIG) {
      const seenEventIds = new Set<string>();

      for (const tagSlug of tagSlugs) {
        try {
          const events = await this.fetchEvents({ closed: false }, tagSlug.trim());
          logger.info('[PolymarketSync] Fetched events for tag', {
            sport,
            tagSlug: tagSlug.trim(),
            eventCount: events.length,
          });

          for (const event of events) {
            if (seenEventIds.has(event.id)) continue;
            seenEventIds.add(event.id);

            const match = extractMatch(event);
            if (!match) continue;

            const existing = await SportsMatch.findOne({ where: { polymarketEventId: event.id } });
            const liquidity =
              event.liquidity !== undefined && Number.isFinite(event.liquidity)
                ? event.liquidity
                : null;

            if (!existing && (liquidity === null || liquidity < MIN_LIQUIDITY_USD)) continue;

            const { homeFlag, awayFlag } = getTeamFlags(event);
            const kickoff = new Date(event.startTime);

            const attrs = {
              slug: event.slug,
              sport,
              homeTeam: match.homeTeam,
              awayTeam: match.awayTeam,
              homeFlag,
              awayFlag,
              startTime: kickoff,
              homeTokenId: match.home.tokenId,
              drawTokenId: match.draw?.tokenId ?? null,
              awayTokenId: match.away.tokenId,
              homeOdds: probabilityToOdds(match.home.price),
              drawOdds: match.draw ? probabilityToOdds(match.draw.price) : null,
              awayOdds: probabilityToOdds(match.away.price),
              liquidity,
              lastSyncedAt: new Date(),
            };

            if (existing) {
              const statusFix =
                existing.status === 'live' && kickoff > new Date()
                  ? { status: 'scheduled' as const }
                  : {};
              await existing.update({ ...attrs, ...statusFix });
            } else {
              await SportsMatch.create({
                polymarketEventId: event.id,
                status: kickoff <= new Date() ? 'live' : 'scheduled',
                ...attrs,
              });
              logger.info('[PolymarketSync] New match tracked', {
                eventId: event.id,
                sport,
                homeTeam: match.homeTeam,
                awayTeam: match.awayTeam,
              });
            }
          }
        } catch (error) {
          logger.error('[PolymarketSync] Failed to sync tag, continuing with remaining tags', {
            error: error instanceof Error ? error.message : String(error),
            sport,
            tagSlug: tagSlug.trim(),
          });
        }
      }
    }

    await polymarketOddsService.syncSubscriptions();
  }

  public async checkResolutions(): Promise<void> {
    const now = new Date();

    // Promptly transition any scheduled matches whose kickoff has passed to `live`
    await SportsMatch.update(
      { status: 'live' },
      {
        where: {
          status: 'scheduled',
          startTime: { [Op.lte]: now },
        },
      }
    );

    const pendingMatches = await SportsMatch.findAll({
      where: {
        status: { [Op.in]: ['scheduled', 'live'] },
        startTime: { [Op.lt]: now },
      },
      order: [['startTime', 'ASC']],
      limit: MAX_RESOLUTIONS_PER_CYCLE,
    });

    for (const match of pendingMatches) {
      try {
        const daysSinceStart = (Date.now() - match.startTime.getTime()) / 86_400_000;

        const events = await this.fetchEventsById(match.polymarketEventId);
        const event = events[0];

        if (!event) {
          if (daysSinceStart > STALE_UNRESOLVED_DAYS) {
            await this.cancelStaleMatch(match, 'event_not_found');
          }
          continue;
        }

        if (
          event.liquidity !== undefined &&
          Number.isFinite(event.liquidity) &&
          event.liquidity !==
            (match.liquidity === null ? null : Number.parseFloat(String(match.liquidity)))
        ) {
          await match.update({ liquidity: event.liquidity });
        }

        if (!event.closed) {
          if (match.status === 'scheduled') {
            await match.update({ status: 'live' });
          }
          if (daysSinceStart > STALE_UNRESOLVED_DAYS) {
            await this.cancelStaleMatch(match, 'unresolved_past_deadline');
          }
          continue;
        }

        const extracted =
          match.drawTokenId === null
            ? extractTwoOutcomeMatch(event)
            : extractThreeOutcomeMatch(event);
        if (!extracted) continue;

        const outcomes: Array<{ key: SportsOutcome; price: number }> = [
          { key: 'home', price: extracted.home.price },
          { key: 'away', price: extracted.away.price },
        ];
        if (extracted.draw) {
          outcomes.push({ key: 'draw', price: extracted.draw.price });
        }

        const decision = determineStrictResolution(outcomes);

        if (decision.kind === 'void') {
          logger.warn(
            '[PolymarketSync] Voiding match due to non-decisive/cancelled market resolution',
            {
              matchId: match.id,
              reason: decision.reason,
            }
          );
          await sportsService.voidMatch(match.id);
          await polymarketOddsService.syncSubscriptions();
          continue;
        }

        // Atomic match update + bet settlement inside a single SQL transaction
        await sportsService.settleMatch(match.id, decision.winner);

        logger.info('[PolymarketSync] Match resolved', {
          matchId: match.id,
          winningOutcome: decision.winner,
          winningPrice: decision.winningPrice,
        });

        await polymarketOddsService.syncSubscriptions();
      } catch (error) {
        logger.error('[PolymarketSync] Error resolving match', { error, matchId: match.id });
      }
    }
  }

  private async cancelStaleMatch(match: SportsMatch, reason: string): Promise<void> {
    await sportsService.voidMatch(match.id);
    await polymarketOddsService.syncSubscriptions();

    logger.warn('[PolymarketSync] Cancelled stale unresolved match, bets refunded', {
      matchId: match.id,
      reason,
      homeTeam: match.homeTeam,
      awayTeam: match.awayTeam,
      startTime: match.startTime,
    });
  }

  private async fetchEventsById(eventId: string): Promise<GammaEvent[]> {
    const response = await fetch(`${GAMMA_API_URL}/events?id=${encodeURIComponent(eventId)}`, {
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
    if (!response.ok) {
      throw new Error(`Gamma API request failed (${response.status})`);
    }
    const data = (await response.json()) as GammaEvent[] | { events?: GammaEvent[] };
    return Array.isArray(data) ? data : (data.events ?? []);
  }

  private async fetchEvents(
    params: Record<string, string | boolean>,
    tagSlug: string
  ): Promise<GammaEvent[]> {
    const pageSize = 100;
    const maxPages = 20;
    const allEvents: GammaEvent[] = [];

    for (let page = 0; page < maxPages; page++) {
      const query = new URLSearchParams({
        tag_slug: tagSlug,
        limit: String(pageSize),
        offset: String(page * pageSize),
      });
      for (const [key, value] of Object.entries(params)) {
        query.set(key, String(value));
      }

      const response = await fetch(`${GAMMA_API_URL}/events?${query.toString()}`, {
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      });
      if (!response.ok) {
        throw new Error(`Gamma API request failed (${response.status})`);
      }

      const data = (await response.json()) as GammaEvent[] | { events?: GammaEvent[] };
      const events = Array.isArray(data) ? data : (data.events ?? []);
      allEvents.push(...events);

      if (events.length < pageSize) break;
    }

    return allEvents;
  }
}

export const polymarketSyncService = new PolymarketSyncService();
