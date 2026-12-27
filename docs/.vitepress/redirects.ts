import { mkdir, writeFile } from 'node:fs/promises'
import path from 'node:path'
import type { SiteConfig } from 'vitepress'
import moved from './moved.json'

/**
 * GitHub Pages cannot redirect, so each page that has moved becomes a small HTML file that does.
 * The theme handles headings that have moved away from an existing page.
 */
export async function writeRedirects({ outDir, site, pages }: SiteConfig) {
    const toUrl = (target: string) => site.base + target.slice(1)

    for (const [page, newPage] of Object.entries(moved).filter(([from]) => !from.includes('#'))) {
        if (pages.includes(`${page.slice(1)}.md`)) throw new Error(`${page} is a page, so it cannot be a redirect.`)
        const headings = Object.fromEntries(
            Object.entries(moved)
                .filter(([from]) => from.startsWith(`${page}#`))
                .map(([from, to]) => [from.slice(page.length), toUrl(to)]),
        )
        const target = toUrl(newPage)
        const html = `<!DOCTYPE html>
<html lang="en">
<meta charset="utf-8">
<meta name="robots" content="noindex">
<title>This page has moved</title>
<script>location.replace(${JSON.stringify(headings)}[location.hash] || ${JSON.stringify(target)}${target.includes('#') ? '' : ' + location.hash'})</script>
<p>This page has moved to <a href="${target}">${target}</a>.</p>
</html>
`
        const file = path.join(outDir, `${page}.html`)
        await mkdir(path.dirname(file), { recursive: true })
        await writeFile(file, html)
    }
}
