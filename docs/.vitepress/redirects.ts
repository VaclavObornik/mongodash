import { mkdir, writeFile } from 'node:fs/promises'
import path from 'node:path'
import type { SiteConfig } from 'vitepress'


/** Old addresses. Released versions, the changelog and other sites link to them. Keys with `#` win over the page. */
const redirects: Record<string, string> = {
    '/getters': '/reference/api#getcollection',
    '/reactive-tasks/getting-started': '/getting-started',
    '/reactive-tasks/examples': '/recipes',
    '/reactive-tasks/production': '/production',
    '/reactive-tasks/testing': '/testing',
    '/reactive-tasks/configuration': '/reference/reactive-task-options',
    '/reactive-tasks/configuration#advanced-initialization': '/reference/init-options',
    '/reactive-tasks/configuration#watched-fields': '/reactive-tasks/filters#the-watchprojection',
    '/reactive-tasks/guides': '/reactive-tasks/handlers',
    '/reactive-tasks/guides#filters': '/reactive-tasks/filters',
    '/reactive-tasks/guides#a-filter-must-stay-the-same': '/reactive-tasks/filters#a-filter-must-stay-the-same',
    '/reactive-tasks/guides#filters-that-are-refused': '/reference/reactive-task-options#filters-that-are-refused',
    '/reactive-tasks/guides#expressions-that-fail-on-a-document': '/reactive-tasks/filters#expressions-that-fail',
    '/reactive-tasks/guides#filter-and-watchprojection': '/reactive-tasks/filters#when-the-task-runs-again',
    '/reactive-tasks/guides#delivery-guarantees': '/guarantees',
    '/reactive-tasks/guides#execution-model-guarantees': '/guarantees',
    '/reactive-tasks/guides#idempotency-requirement': '/reactive-tasks/handlers#make-a-second-run-harmless',
    '/reactive-tasks/guides#a-handler-that-changes-its-own-document': '/reactive-tasks/handlers#do-not-start-your-own-task-again',
    '/reactive-tasks/guides#unusual-documents': '/troubleshooting',
    '/reactive-tasks/guides#set-your-own-timeouts': '/reactive-tasks/handlers#set-time-limits',
    '/reactive-tasks/guides#flow-control-defer-throttle': '/reactive-tasks/flow-control',
    '/reactive-tasks/guides#_1-deferral-defercurrent': '/reactive-tasks/flow-control#run-the-current-task-later',
    '/reactive-tasks/guides#_2-throttling-throttleall': '/reactive-tasks/flow-control#pause-all-runs-of-a-task',
    '/reactive-tasks/guides#starting-and-stopping': '/production#start-the-tasks',
    '/reactive-tasks/guides#graceful-shutdown': '/production#stop-before-the-process-ends',
}

/** GitHub Pages cannot redirect, so each old page becomes a small HTML file that does. */
export async function writeRedirects({ outDir, site, pages: existingPages }: SiteConfig) {
    const pages = new Set(Object.keys(redirects).map((from) => from.split('#')[0]))
    const toUrl = (target: string) => site.base + target.slice(1)

    for (const page of pages) {
        if (existingPages.includes(`${page.slice(1)}.md`)) throw new Error(`${page} is a page, so it cannot be a redirect.`)
        const hashes = Object.fromEntries(
            Object.entries(redirects)
                .filter(([from]) => from.startsWith(`${page}#`))
                .map(([from, to]) => [from.slice(page.length), toUrl(to)]),
        )
        const target = toUrl(redirects[page])
        const html = `<!DOCTYPE html>
<html lang="en">
<meta charset="utf-8">
<meta name="robots" content="noindex">
<title>This page has moved</title>
<script>location.replace(${JSON.stringify(hashes)}[location.hash] || ${JSON.stringify(target)})</script>
<p>This page has moved to <a href="${target}">${target}</a>.</p>
</html>
`
        const file = path.join(outDir, `${page}.html`)
        await mkdir(path.dirname(file), { recursive: true })
        await writeFile(file, html)
    }
}
