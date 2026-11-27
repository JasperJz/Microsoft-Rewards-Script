import type { BrowserContext, Cookie } from 'patchright'
import type { AccountLocale } from '../../../util/Locale'

const marketField = /^(mkt|cc)=([^&]*)$/i

function isBingCookie(cookie: Cookie): boolean {
    const domain = cookie.domain.replace(/^\./, '').toLowerCase()
    return domain === 'bing.com' || domain === 'www.bing.com'
}

function validMarketValue(field: string, value: string): boolean {
    return field === 'cc' ? /^[a-z]{2}$/i.test(value) : /^[a-z]{2,3}(?:-[a-z]{4})?-[a-z]{2}$/i.test(value)
}

export async function alignBingMarketCookies(context: BrowserContext, market: AccountLocale): Promise<void> {
    if (!market.country) throw new Error('Bing market country is unavailable')
    const target = { mkt: market.locale, cc: market.country }
    const align = (field: keyof typeof target, value: string) =>
        value.toLowerCase() === target[field].toLowerCase() ? value : target[field]

    const updated: Cookie[] = []
    for (const cookie of (await context.cookies()).filter(isBingCookie)) {
        let value = cookie.value
        if (cookie.name === '_EDGE_S') {
            const missing = new Set<keyof typeof target>(['mkt', 'cc'])
            const parts = value ? value.split('&') : []
            value = parts
                .map(part => {
                    const match = marketField.exec(part)
                    if (!match) return part
                    const field = match[1]!.toLowerCase() as keyof typeof target
                    missing.delete(field)
                    return `${match[1]}=${align(field, match[2]!)}`
                })
                .join('&')
            for (const field of missing) {
                const separator = value && !value.endsWith('&') ? '&' : ''
                value += `${separator}${field}=${target[field]}`
            }
        } else if (cookie.name === 'cc' || cookie.name === 'mkt') {
            value = align(cookie.name, value)
        }
        if (value !== cookie.value) updated.push({ ...cookie, value })
    }
    if (updated.length) {
        // Retain each existing cookie's scope and flags. Only its value changes.
        try {
            await context.addCookies(updated)
        } catch {
            throw new Error('Could not update Bing market cookies')
        }
    }
}

export async function readBingMarketCookieFields(context: BrowserContext): Promise<string> {
    const fields: Record<'mkt' | 'cc', Set<string>> = { mkt: new Set(), cc: new Set() }
    for (const cookie of await context.cookies()) {
        if (cookie.name !== '_EDGE_S' || !isBingCookie(cookie)) continue
        for (const part of cookie.value.split('&')) {
            const match = marketField.exec(part)
            if (!match) continue
            const field = match[1]!.toLowerCase() as keyof typeof fields
            const value = match[2]!
            if (validMarketValue(field, value)) fields[field].add(value)
        }
    }
    return JSON.stringify({ mkt: [...fields.mkt], cc: [...fields.cc] })
}
