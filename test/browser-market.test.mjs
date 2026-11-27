import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { test } from 'node:test'
import { defaultConfig } from '../dist/config/Defaults.js'
import { URLs } from '../dist/constants/urls.js'
import { getCurrentContext } from '../dist/core/ExecutionContext.js'
import { BrowserWorkflow } from '../dist/rewards/browser/BrowserWorkflow.js'
import { alignBingMarketCookies, readBingMarketCookieFields } from '../dist/rewards/browser/search/BingMarketCookies.js'
import { BingSearchPage } from '../dist/rewards/browser/search/BingSearchPage.js'
import { BrowserSearch } from '../dist/rewards/browser/search/BrowserSearch.js'
import { BrowserSearchPoints } from '../dist/rewards/browser/search/BrowserSearchPoints.js'
import { resolveAccountLocale } from '../dist/util/Locale.js'

const market = resolveAccountLocale({ geoLocale: 'US', langCode: 'en' })
const homepage = `${URLs.bing.origin}/?cc=US&setmkt=en-US&setlang=en-US`
const quietLogger = { debug() {}, info() {}, warn() {}, event() {}, success() {} }

function cookie(name, value, scope = {}) {
    return {
        name,
        value,
        domain: '.bing.com',
        path: '/',
        expires: -1,
        httpOnly: true,
        secure: true,
        sameSite: 'Lax',
        ...scope
    }
}

function cookieContext(cookies, steps = []) {
    const key = ({ name, domain, path, partitionKey }) => JSON.stringify([name, domain, path, partitionKey])
    const jar = new Map(cookies.map(entry => [key(entry), entry]))
    return {
        async cookies() {
            return [...jar.values()]
        },
        async addCookies(entries) {
            steps.push('write-cookies')
            for (const entry of entries) jar.set(key(entry), entry)
        }
    }
}

test('rewrites only market fields and retains the full existing cookie scope', async () => {
    const edge = cookie('_EDGE_S', 'SID=a%26b%3D1&F=1&mkt=en-NZ&cc=NZ&CC=CA&other=x=y', { sameSite: 'None' })
    const cc = cookie('cc', 'NZ', { domain: 'www.bing.com', path: '/search', httpOnly: false })
    const mkt = cookie('mkt', 'en-NZ', { partitionKey: 'https://bing.com', expires: 2000000000 })
    const muid = cookie('MUIDB', 'sample-id')
    const rewards = cookie('cc', 'NZ', { domain: 'rewards.bing.com' })
    const steps = []
    const context = cookieContext([edge, cc, mkt, muid, rewards], steps)

    await alignBingMarketCookies(context, market)
    assert.deepEqual(await context.cookies(), [
        { ...edge, value: 'SID=a%26b%3D1&F=1&mkt=en-US&cc=US&CC=US&other=x=y' },
        { ...cc, value: 'US' },
        { ...mkt, value: 'en-US' },
        muid,
        rewards
    ])
    assert.deepEqual(JSON.parse(await readBingMarketCookieFields(context)), { mkt: ['en-US'], cc: ['US'] })

    await alignBingMarketCookies(context, market)
    assert.deepEqual(steps, ['write-cookies'])
})

test('fills missing fields within existing _EDGE_S scopes without creating cookie scopes', async () => {
    const domainCookie = cookie('_EDGE_S', 'F=1&SID=domain%26id&')
    const hostCookie = cookie('_EDGE_S', 'SID=host-id&mkt=&F=2', { domain: 'www.bing.com', path: '/search' })
    const context = cookieContext([domainCookie, hostCookie])
    await alignBingMarketCookies(context, market)
    assert.deepEqual(await context.cookies(), [
        { ...domainCookie, value: 'F=1&SID=domain%26id&mkt=en-US&cc=US' },
        { ...hostCookie, value: 'SID=host-id&mkt=en-US&F=2&cc=US' }
    ])

    const emptyContext = cookieContext([])
    await alignBingMarketCookies(emptyContext, market)
    assert.deepEqual(await emptyContext.cookies(), [])
})

function quotaFixture(maxima, earn = async () => '<main></main>') {
    const steps = []
    const context = cookieContext([])
    let currentUrl = `${URLs.bing.origin}/search?q=existing`
    const page = {
        context: () => context,
        url: () => currentUrl,
        async goto(url) {
            steps.push(['open', url])
            currentUrl = url
            return { ok: () => false, status: () => 304 }
        }
    }
    const bot = {
        config: { searchSettings: { expectedSearchMax: 100 } },
        accountLocale: market,
        signal: new AbortController().signal,
        userData: {},
        logger: quietLogger,
        utils: {
            async wait(delay) {
                steps.push(['wait', delay])
            }
        },
        browser: { userAgentManager: { isRealEdge: () => false }, utils: { async dismissMessages() {} } },
        sessionState: {
            async synchronize() {
                return true
            }
        },
        rewards: {
            async getRewardsPageHtml(url, route) {
                steps.push(['earn', url, route])
                return earn()
            },
            async getDashboardData() {
                const max = maxima.shift()
                assert.notEqual(max, undefined, 'unexpected quota read')
                steps.push(['quota', max])
                const pcSearch = [{ offerId: 'shared', pointProgress: 3, pointProgressMax: max }]
                return { dashboard: { userStatus: { availablePoints: 1003, counters: { pcSearch } } } }
            }
        }
    }
    return { tracker: new BrowserSearchPoints(bot, false), bing: new BingSearchPage(bot, market), page, steps }
}

test('market retries wait 15s and 45s and refresh /earn before rechecking quota', async () => {
    const { tracker, bing, page, steps } = quotaFixture([60, 60, 60, 100])

    assert.equal(await tracker.prepare(page, bing), true)
    assert.equal(tracker.progress(), 'remaining=97')
    assert.deepEqual(steps, [
        ['quota', 60],
        ['open', homepage],
        ['quota', 60],
        ['wait', 15000],
        ['open', homepage],
        ['earn', URLs.rewards.earn, '/earn'],
        ['quota', 60],
        ['wait', 45000],
        ['open', homepage],
        ['earn', URLs.rewards.earn, '/earn'],
        ['quota', 100]
    ])
})

test('a failed /earn refresh does not satisfy a market retry', async () => {
    const { tracker, bing, page, steps } = quotaFixture([60, 60, 100, 100], async () => null)

    assert.equal(await tracker.prepare(page, bing), false)
    assert.equal(tracker.stopReason, 'search-quota-warmup-failed')
    assert.deepEqual(
        steps.filter(([action]) => action === 'wait'),
        [
            ['wait', 15000],
            ['wait', 45000]
        ]
    )
})

test('market homepage accepts 304 on Bing and rejects errors or foreign redirects', async () => {
    const { bing, page } = quotaFixture([])
    await bing.open(page)
    await assert.rejects(bing.open({ ...page, url: () => 'https://example.test/' }), /homepage unavailable/)
    await assert.rejects(
        bing.open({ ...page, goto: async () => ({ ok: () => false, status: () => 403 }) }),
        /homepage unavailable/
    )
})

async function runWorkflow({
    expectedSearchMax,
    mobile = false,
    mobileSearch = false,
    recordDesktopSearch = true,
    quota = 100
}) {
    const steps = []
    const desktopContext = cookieContext([cookie('_EDGE_S', 'SID=sample&F=1&cc=NZ&mkt=en-NZ')], steps)
    const mobileContext = cookieContext([cookie('_EDGE_S', 'SID=mobile&F=2&cc=NZ&mkt=en-NZ')], steps)
    const desktopPage = { context: () => desktopContext, async bringToFront() {}, isClosed: () => false }
    desktopContext.newPage = async () =>
        Object.assign(new EventEmitter(), {
            ...desktopPage,
            url: () => homepage,
            async goto(url) {
                assert.equal(url, homepage)
                return { ok: () => true }
            },
            async close() {
                this.emit('close')
            }
        })
    const mobileCookie = async () => (await mobileContext.cookies())[0].value
    const config = structuredClone(defaultConfig)
    config.searchSettings.expectedSearchMax = expectedSearchMax
    config.searchSettings.onUnexpectedSearchMax = 'abort'
    config.experimental.browserSearchApiReport = mobile
    Object.assign(config.workers, {
        doDailyCheckIn: false,
        doAppPromotions: mobile,
        doReadToEarn: false,
        doClaimBonusPoints: false,
        doBonusSearches: mobile
    })
    const pcSearch = [{ offerId: 'desktop', pointProgress: quota, pointProgressMax: quota }]
    const bonusOffer = {
        offerId: 'bonus',
        promotionType: 'urlReward',
        pointProgress: 0,
        pointProgressMax: 5,
        destinationUrl: URLs.bing.origin
    }
    const initialData = {
        dashboard: {
            userStatus: { availablePoints: 1000, counters: { pcSearch } },
            morePromotions: mobile ? [bonusOffer] : []
        }
    }
    const recorded = []
    const bot = {
        config,
        accountLocale: market,
        signal: new AbortController().signal,
        activityResults: [],
        userData: {},
        logger: quietLogger,
        accessTokens: { mobile: mobile ? 'test-token' : '' },
        get isMobile() {
            return getCurrentContext()?.isMobile ?? false
        },
        recordActivity(activity, result) {
            const entry = { ...result, activity, platform: bot.isMobile ? 'mobile' : 'desktop' }
            recorded.push(entry)
            if (activity !== 'search' || bot.isMobile || recordDesktopSearch) bot.activityResults.push(entry)
        },
        requirePage(isMobile) {
            assert.equal(isMobile, bot.isMobile)
            return isMobile ? { context: () => mobileContext } : desktopPage
        },
        utils: { formatDate: () => 'today' },
        browser: { userAgentManager: { isRealEdge: () => false }, utils: { async dismissMessages() {} } },
        mode: {
            actions: {
                async runWebTasks() {
                    if (bot.isMobile) steps.push(['mobile-web', await mobileCookie()])
                    else steps.push((await desktopContext.cookies())[0].value)
                    return initialData
                }
            }
        },
        appPlatform: {
            async getDashboard() {
                return { response: { promotions: [] } }
            },
            async getEarnablePoints() {
                return { totalEarnablePoints: 0 }
            }
        },
        activities: {
            async runAppPromotions() {
                steps.push(['mobile-app', await mobileCookie()])
            }
        },
        sessionState: {
            async synchronize(tag) {
                if (tag.endsWith('-MARKET-ALIGNMENT')) steps.push(tag)
                return true
            }
        },
        searchManager: {
            async planSearches() {
                return { doDesktop: expectedSearchMax === undefined, doMobile: mobileSearch }
            },
            async searchDesktop() {
                steps.push('desktop-search')
                return new BrowserSearch(bot).search(desktopPage, false)
            },
            async searchMobile() {
                steps.push(['mobile-search', await mobileCookie()])
                return 0
            },
            async bonusMobile() {
                steps.push(['mobile-bonus', await mobileCookie()])
                return 0
            },
            logSummary() {}
        },
        rewards: {
            async getWebPoints() {
                return {}
            },
            async getDashboardData() {
                return initialData
            },
            async getTaskData() {
                return initialData
            },
            async refreshEarnSnapshot() {
                steps.push('api-report')
                return { streaks: [{ partner: 'bing', isCurrentDayCompleted: true }] }
            },
            async logStreaks() {},
            async getCurrentPoints() {
                return 1000
            }
        },
        sessions: {
            async signIn() {
                steps.push('mobile-sign-in')
            },
            async closePlatform() {}
        }
    }

    await new BrowserWorkflow(bot).run({ email: 'test@example.test' }, initialData)
    return { steps, recorded, activityResults: bot.activityResults }
}

test('guard aligns desktop cookies before web tasks and skips alignment when disabled', async () => {
    assert.deepEqual((await runWorkflow({ expectedSearchMax: 100 })).steps, [
        'write-cookies',
        'DESKTOP-MARKET-ALIGNMENT',
        'SID=sample&F=1&cc=US&mkt=en-US',
        'desktop-search'
    ])
    assert.deepEqual((await runWorkflow({})).steps, ['SID=sample&F=1&cc=NZ&mkt=en-NZ', 'desktop-search'])
})

test('a 100/100 desktop rerun still allows the API report and bonus search without an activity record', async () => {
    const { steps, recorded, activityResults } = await runWorkflow({
        expectedSearchMax: 100,
        mobile: true,
        recordDesktopSearch: false
    })
    const desktop = recorded.find(result => result.activity === 'search' && result.platform === 'desktop')
    assert.equal(desktop?.reason, 'quota-complete')
    assert.equal(desktop?.status, 'confirmed')
    assert.equal(desktop?.pointsGained, 0)
    assert.equal(
        activityResults.some(result => result.activity === 'search'),
        false
    )
    assert.deepEqual(steps.slice(-3), [
        'desktop-search',
        'api-report',
        ['mobile-bonus', 'SID=mobile&F=2&cc=US&mkt=en-US']
    ])

    const blocked = await runWorkflow({ expectedSearchMax: 100, mobile: true, quota: 60 })
    assert.equal(
        blocked.recorded.find(result => result.activity === 'search')?.reason,
        'search-quota-below-expected-max'
    )
    assert.equal(blocked.steps.at(-1), 'desktop-search')
})

test('guard aligns and synchronizes mobile cookies after app tasks and before web tasks or searches', async () => {
    const { steps } = await runWorkflow({ expectedSearchMax: 100, mobile: true, mobileSearch: true })
    assert.deepEqual(steps.slice(3), [
        'mobile-sign-in',
        ['mobile-app', 'SID=mobile&F=2&cc=NZ&mkt=en-NZ'],
        'write-cookies',
        'MOBILE-MARKET-ALIGNMENT',
        ['mobile-web', 'SID=mobile&F=2&cc=US&mkt=en-US'],
        'desktop-search',
        'api-report',
        ['mobile-search', 'SID=mobile&F=2&cc=US&mkt=en-US'],
        ['mobile-bonus', 'SID=mobile&F=2&cc=US&mkt=en-US']
    ])
})
