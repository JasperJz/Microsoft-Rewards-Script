import type { BotContext } from '../../../core/BotContext'
import type { Counters, BasePromotion } from '../../types/RewardsState'
import type { MissingSearchPoints } from '../../types/Points'
import { pointDelta, pointValue, promotionProgress } from '../PointAccounting'

export interface SearchQuota {
    available: boolean
    earned: number
    max: number
    remaining: number
    counterKey?: string
    counterIds?: string[]
}

export interface SearchQuotas {
    mobile: SearchQuota
    desktop: SearchQuota
    edge: SearchQuota
}

export class SearchProgress {
    constructor(private readonly bot: BotContext) {}

    private async readStatus() {
        const dashboard = await this.bot.rewards.getDashboardData()
        const status = dashboard.dashboard.userStatus
        const balance = status.availablePoints
        if (this.bot.userData && Number.isFinite(balance)) this.bot.userData.currentPoints = balance
        return status
    }

    async getCounters(): Promise<Counters> {
        return (await this.readStatus()).counters
    }

    async getMissing(isMobile: boolean): Promise<MissingSearchPoints> {
        const { counters, availablePoints } = await this.readStatus()
        return { ...this.calculateMissing(counters, isMobile), availablePoints }
    }

    calculateMissing(counters: Counters, isMobile: boolean): MissingSearchPoints {
        const quotas = this.calculateQuotas(counters)
        const mobilePoints = quotas.mobile.remaining
        const desktopPoints = quotas.desktop.remaining
        const edgePoints = this.bot.browser.userAgentManager.isRealEdge() ? quotas.edge.remaining : 0
        const selected = isMobile
            ? [quotas.mobile]
            : this.bot.browser.userAgentManager.isRealEdge()
              ? [quotas.desktop, quotas.edge]
              : [quotas.desktop]

        return {
            available: selected.every(quota => quota.available),
            earnedPoints: selected.reduce((sum, quota) => sum + quota.earned, 0),
            maxPoints: selected.reduce((sum, quota) => sum + quota.max, 0),
            counterIdentity: JSON.stringify(selected.map(quota => quota.counterIds)),
            counterCount: selected.reduce((sum, quota) => sum + (quota.counterIds?.length ?? 0), 0),
            desktopMax: quotas.desktop.available ? quotas.desktop.max : undefined,
            counterKey: JSON.stringify(selected.map(quota => quota.counterKey)),
            mobilePoints,
            desktopPoints,
            edgePoints,
            totalPoints: isMobile ? mobilePoints : desktopPoints + edgePoints
        }
    }

    gained(before: MissingSearchPoints, after: MissingSearchPoints): number | null {
        if (
            before.available === false ||
            after.available === false ||
            !before.counterKey ||
            before.counterKey !== after.counterKey
        )
            return null
        return pointDelta(before.earnedPoints, after.earnedPoints)
    }

    calculateQuotas(counters: Counters): SearchQuotas {
        const pcCounters = counters.pcSearch ?? []
        const explicitEdgeCounters = pcCounters.filter(counter => this.isEdgeCounter(counter))
        const desktopCounters = explicitEdgeCounters.length
            ? pcCounters.filter(counter => !this.isEdgeCounter(counter))
            : pcCounters

        return {
            mobile: this.summarize(counters.mobileSearch),
            desktop: this.summarize(counters.pcSearch === undefined ? undefined : desktopCounters),
            edge: this.summarize(counters.pcSearch === undefined ? undefined : explicitEdgeCounters)
        }
    }

    private summarize(counters: BasePromotion[] | undefined): SearchQuota {
        if (counters === undefined) return { available: false, earned: 0, max: 0, remaining: 0 }
        const quota: SearchQuota = { available: true, earned: 0, max: 0, remaining: 0 }
        const identities: string[] = []
        for (const counter of counters) {
            const max = pointValue(counter.pointProgressMax)
            const earned = promotionProgress(counter)
            if (counter.pointProgressMaxKnown === false || max === null || earned === null || earned > max)
                return { available: false, earned: 0, max: 0, remaining: 0 }
            quota.earned += earned
            quota.max += max
            quota.remaining += max - earned
            identities.push(JSON.stringify([counter.offerId, counter.name, max]))
        }
        quota.counterKey = JSON.stringify(identities.sort())
        quota.counterIds = counters.map(counter => counter.offerId).sort()
        return quota
    }

    private isEdgeCounter(counter: BasePromotion): boolean {
        return [counter.offerId, counter.name, counter.title, counter.promotionSubtype].some(
            value => typeof value === 'string' && /(^|[_\s-])edge([_\s-]|$)/i.test(value)
        )
    }
}
