import type { Page } from 'patchright'
import type { BotContext } from '../../../core/BotContext'
import { URLs } from '../../../constants/urls'
import { isTerminalHttpError } from '../../../network/HttpError'
import type { MissingSearchPoints } from '../../types/Points'
import { pointDelta } from '../../shared/PointAccounting'
import { SearchProgress } from '../../shared/search/SearchProgress'
import type { SearchTracker } from '../../shared/search/SearchTypes'
import type { BingSearchPage } from './BingSearchPage'
import { alignBingMarketCookies, readBingMarketCookieFields } from './BingMarketCookies'

const MARKET_RETRY_DELAYS = [0, 15000, 45000]
const QUOTA_RECHECK_DELAYS = [15000, 30000]

export class BrowserSearchPoints implements SearchTracker {
    readonly context = 'SEARCH-BING'
    readonly maxSearches = 100
    readonly stagnantLimit = 10
    readonly guardEnabled: boolean

    pointsGained: number | null = 0
    zeroPointRun = false
    rebased = false
    stopReason?: `search-quota-${string}`

    private readonly searchProgress: SearchProgress
    private missing?: MissingSearchPoints
    private confirmedPoints = 0
    private totalKnown = true
    private unmeasuredSearches = 0
    private estimatedCredits?: number
    private latest?: MissingSearchPoints

    constructor(
        private readonly bot: BotContext,
        private readonly isMobile: boolean
    ) {
        this.searchProgress = new SearchProgress(bot)
        this.guardEnabled = !isMobile && bot.config.searchSettings.expectedSearchMax !== undefined
    }

    async prepare(page?: Page, bing?: BingSearchPage): Promise<boolean> {
        let quota = await this.readQuota()
        const initial = quota
        if (this.guardEnabled) {
            if (!page || !bing) throw new Error('Search quota guard requires a Bing search page')
            await this.logSnapshot(page, 'before-market-warmup', null)
            const { onUnexpectedSearchMax = 'warmup_retry' } = this.bot.config.searchSettings
            if (onUnexpectedSearchMax === 'abort' && !this.meetsExpectedMax(quota))
                return this.stopForQuota(quota, 'before-market-warmup')

            let ready = false
            const delays = onUnexpectedSearchMax === 'warmup_retry' ? MARKET_RETRY_DELAYS : [0]
            for (const [index, delay] of delays.entries()) {
                if (delay) await this.bot.utils.wait(delay)
                const warmed = await this.warmMarket(page, bing)
                const rewardsRefreshed = index === 0 || (await this.refreshRewards())
                quota = await this.readQuota()
                await this.logSnapshot(page, `after-market-warmup-${index + 1}`, null)
                ready = warmed && rewardsRefreshed && this.meetsExpectedMax(quota)
                if (ready) break
            }
            if (!ready) {
                if (onUnexpectedSearchMax !== 'continue' || !quota)
                    return this.stopForQuota(quota, 'after-market-warmup')
                this.bot.logger.warn(
                    false,
                    this.context,
                    `Quota guard override | policy=continue | ${this.maxDetails(quota)}`
                )
            }
        }

        if (!quota) throw new Error('Search quota unavailable')
        this.missing = quota
        if (this.guardEnabled) {
            // Preserve the estimate when warming changes only the maximum before any queries are submitted.
            const seed =
                initial?.counterIdentity === quota.counterIdentity && initial?.earnedPoints === quota.earnedPoints
                    ? initial
                    : quota
            const rate = seed && this.inferredRate(seed)
            const earned = seed?.earnedPoints
            if (rate && earned !== undefined && earned % rate === 0) this.estimatedCredits = earned / rate
        }
        this.bot.logger.info(
            this.isMobile,
            this.context,
            `Search points remaining | edge=${quota.edgePoints} | desktop=${quota.desktopPoints} | mobile=${quota.mobilePoints}`
        )

        this.zeroPointRun = quota.totalPoints <= 0 && this.bot.config.searchSettings.runOnZeroPoints
        if (quota.totalPoints > 0) return true
        if (this.zeroPointRun) {
            this.bot.logger.info(
                this.isMobile,
                this.context,
                'No search points reported, but runOnZeroPoints is enabled, searching anyway'
            )
        } else {
            this.bot.logger.debug(
                this.isMobile,
                this.context,
                'No search points to earn, skipping (runOnZeroPoints is disabled)'
            )
        }
        return this.zeroPointRun
    }

    async measure(searches = 0): Promise<number | null> {
        this.unmeasuredSearches += searches
        this.rebased = false
        const after = await this.readQuota()
        const before = this.missing
        if (!after || !before) {
            if (this.unmeasuredSearches > 0) this.pointsGained = null
            return null
        }

        const sameCounter = before.counterIdentity === after.counterIdentity
        const sameMax = before.counterKey === after.counterKey
        const progressGain = pointDelta(before.earnedPoints, after.earnedPoints)
        const gain = sameCounter
            ? (progressGain ?? (sameMax ? pointDelta(after.totalPoints, before.totalPoints) : null))
            : null

        if (gain === null && sameCounter && sameMax) {
            // Keep the last comparable reading through a stale or regressed response.
            if (this.unmeasuredSearches > 0) this.pointsGained = null
            return null
        }
        this.rebased = !sameCounter || !sameMax
        if (this.rebased) {
            this.bot.logger.info(
                this.isMobile,
                this.context,
                `Rebased search quota | previous=${before.earnedPoints}/${before.maxPoints} | current=${after.earnedPoints}/${after.maxPoints}` +
                    ` | sameCounter=${sameCounter} | pointsGained=${gain ?? 'unknown'}`
            )
        }

        this.missing = after
        this.updateEstimatedCredits(before, after, gain)
        if (gain === null && this.unmeasuredSearches > 0) this.totalKnown = false
        this.unmeasuredSearches = 0
        this.confirmedPoints += gain ?? 0
        this.pointsGained = this.totalKnown ? this.confirmedPoints : null
        return gain
    }

    async checkBatch(page: Page, gained: number | null, searches: number, firstBatch: boolean): Promise<boolean> {
        await this.logSnapshot(page, 'batch', gained, searches)
        if (!this.guardEnabled || this.done() || this.zeroPointRun) return true

        const settings = this.bot.config.searchSettings
        if (this.latest && !this.meetsExpectedMax(this.latest) && settings.onUnexpectedSearchMax !== 'continue')
            return this.stopForQuota(this.latest, 'batch')

        const expectedRate = firstBatch ? settings.expectedPointsPerSearch : undefined
        if (expectedRate && this.checkFirstBatchRate(gained, searches, expectedRate) === false) return false

        const dailyLimit = this.dailyLimit()
        const suspectedLimit = dailyLimit !== undefined && this.estimatedCredits === dailyLimit
        if (!suspectedLimit && ((gained ?? 0) > 0 || this.rebased)) return true

        let delays = settings.searchQuotaRecheckDelays ?? QUOTA_RECHECK_DELAYS
        if (!delays.length && suspectedLimit && gained !== 0) delays = [0]
        let stableZero = gained === 0
        this.bot.logger.info(
            false,
            this.context,
            `Paused new searches for quota recheck | suspectedDailyLimit=${suspectedLimit} | checks=${delays.length}`
        )
        for (const [index, delay] of delays.entries()) {
            await this.bot.utils.wait(delay)
            const recovered = await this.measure()
            await this.logSnapshot(page, `quota-recheck-${index + 1}`, recovered)
            if (this.latest && !this.meetsExpectedMax(this.latest) && settings.onUnexpectedSearchMax !== 'continue')
                return this.stopForQuota(this.latest, 'recheck')
            if (this.done() || this.rebased) return true
            if (recovered !== null && recovered > 0) {
                if (expectedRate && this.checkFirstBatchRate(recovered, searches, expectedRate) === false) return false
                this.bot.logger.info(
                    false,
                    this.context,
                    `Quota credit resumed during recheck | pointsGained=${recovered}`
                )
                return true
            }
            stableZero ||= recovered === 0
        }
        if (suspectedLimit && stableZero)
            return this.stop(
                'suspected-daily-limit',
                `estimatedCreditedSearches=${this.estimatedCredits} | dailyLimit=${dailyLimit}`
            )
        return this.stop(
            stableZero ? 'no-progress-after-rechecks' : 'measurement-unavailable',
            `checks=${delays.length}`
        )
    }

    private checkFirstBatchRate(gained: number | null, searches: number, expected: number): boolean {
        // A partial-credit batch can have the same average as a lower per-query rate.
        if (gained !== null && gained > 0 && gained < expected * searches)
            return this.stop('low-first-batch-rate', `pointsPerSearch=${gained / searches} | expected=${expected}`)
        return true
    }

    private async readQuota(): Promise<MissingSearchPoints | undefined> {
        this.latest = undefined
        try {
            this.latest = await this.searchProgress.getMissing(this.isMobile)
            return this.latest.available === false ? undefined : this.latest
        } catch (error) {
            this.bot.signal.throwIfAborted()
            this.bot.logger.debug(this.isMobile, this.context, `Search measurement unavailable | ${String(error)}`)
            return undefined
        }
    }

    private async warmMarket(page: Page, bing: BingSearchPage): Promise<boolean> {
        this.bot.signal.throwIfAborted()
        try {
            await alignBingMarketCookies(page.context(), this.bot.accountLocale)
            await bing.open(page)
            await this.bot.browser.utils.dismissMessages(page)
            return await this.bot.sessionState.synchronize('SEARCH-MARKET-WARMUP')
        } catch {
            this.bot.signal.throwIfAborted()
            this.bot.logger.warn(false, this.context, 'Bing market warmup could not complete')
            return false
        }
    }

    private async refreshRewards(): Promise<boolean> {
        this.bot.signal.throwIfAborted()
        try {
            if (await this.bot.rewards.getRewardsPageHtml(URLs.rewards.earn, '/earn')) return true
        } catch (error) {
            this.bot.signal.throwIfAborted()
            if (isTerminalHttpError(error)) throw error
        }
        this.bot.logger.warn(false, this.context, 'Rewards /earn refresh failed during market retry')
        return false
    }

    private meetsExpectedMax(quota?: MissingSearchPoints): boolean {
        return quota?.desktopMax !== undefined && quota.desktopMax >= this.bot.config.searchSettings.expectedSearchMax!
    }

    private maxDetails(quota?: MissingSearchPoints): string {
        return `pointProgressMax=${quota?.desktopMax ?? 'unknown'} | expectedSearchMax=${this.bot.config.searchSettings.expectedSearchMax}`
    }

    private stopForQuota(quota: MissingSearchPoints | undefined, phase: string): false {
        const reason = !quota?.available
            ? 'unavailable'
            : this.meetsExpectedMax(quota)
              ? 'warmup-failed'
              : 'below-expected-max'
        return this.stop(reason, `phase=${phase} | ${this.maxDetails(quota)}`)
    }

    private stop(reason: string, details: string): false {
        this.stopReason = `search-quota-${reason}`
        this.bot.logger.warn(
            this.isMobile,
            this.context,
            `Stopped quota searches | reason=${this.stopReason} | ${details} | ${this.progress()}`
        )
        return false
    }

    private dailyLimit(): number | undefined {
        const { expectedSearchMax, expectedPointsPerSearch } = this.bot.config.searchSettings
        if (expectedSearchMax && expectedPointsPerSearch && expectedSearchMax % expectedPointsPerSearch === 0)
            return expectedSearchMax / expectedPointsPerSearch
        return undefined
    }

    private inferredRate(quota: MissingSearchPoints): number | undefined {
        const limit = this.dailyLimit()
        const max = quota.desktopMax
        if (limit && quota.counterCount === 1 && max && max === quota.maxPoints && max % limit === 0) return max / limit
        return undefined
    }

    private updateEstimatedCredits(
        before: MissingSearchPoints,
        after: MissingSearchPoints,
        gained: number | null
    ): void {
        if (this.estimatedCredits === undefined || gained === 0) return
        const previousRate = this.inferredRate(before)
        const currentRate = this.inferredRate(after)
        const counts = new Set<number>()
        if (previousRate && currentRate && gained !== null) {
            // A batch crossing a cap change can contain credits at either rate.
            for (let old = 0; old <= this.unmeasuredSearches && old * previousRate <= gained; old++) {
                const atNewRate = (gained - old * previousRate) / currentRate
                if (Number.isInteger(atNewRate) && old + atNewRate <= this.unmeasuredSearches)
                    counts.add(old + atNewRate)
            }
        }
        const count = counts.size === 1 ? counts.values().next().value : undefined
        const limit = this.dailyLimit()
        this.estimatedCredits =
            count !== undefined && limit && this.estimatedCredits + count <= limit
                ? this.estimatedCredits + count
                : undefined
    }

    private async logSnapshot(page: Page, phase: string, gained: number | null, searches = 0): Promise<void> {
        const quota = this.latest
        const cookieFields = await readBingMarketCookieFields(page.context()).catch(() => 'unknown')
        const rate = gained !== null && searches > 0 ? gained / searches : 'unknown'
        this.bot.logger.info(
            this.isMobile,
            'SEARCH-QUOTA',
            `phase=${phase} | pointProgress=${quota?.available ? quota.earnedPoints : 'unknown'}` +
                ` | pointProgressMax=${quota?.available ? quota.maxPoints : 'unknown'}` +
                ` | availablePoints=${quota?.availablePoints ?? 'unknown'} | pointsPerSearch=${rate}` +
                ` | batchSearches=${searches} | confirmedPoints=${this.confirmedPoints} | _EDGE_S.market=${cookieFields}`
        )
    }

    done(): boolean {
        return !this.zeroPointRun && this.quotaComplete()
    }

    quotaComplete(): boolean {
        return this.missing !== undefined && this.missing.totalPoints <= 0
    }

    progress(): string {
        return `remaining=${this.missing?.totalPoints ?? this.latest?.totalPoints ?? 'unknown'}`
    }
}
