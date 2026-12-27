import { mkdir, readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import type { DefaultTheme, HeadConfig, SiteConfig, TransformContext } from 'vitepress'

const ORIGIN = 'https://vaclavobornik.github.io'

function parsePage(source: string) {
    const [frontMatter = ''] = /^---\n[\s\S]*?\n---\n/.exec(source) ?? []
    const description = /^description: (.+)$/m.exec(frontMatter)?.[1] ?? ''
    const body = source.slice(frontMatter.length).trim()
    return { description, body: body.startsWith('# ') ? body : `# Mongodash\n\n${description}\n\n${body}` }
}

/** Links must also work for a file that was copied from the site, and an agent gets the text of a picture. */
function toStandalone(body: string, pageUrl: string) {
    return body
        .split(/(```[\s\S]*?```)/)
        .map((part, index) =>
            index % 2
                ? part
                : part
                      .replace(/^<\/?Diagram.*>\n*/gm, '')
                      .replace(/!\[([^\]]*)\]\([^)]*\)/g, 'Picture: $1')
                      .replace(/\]\((\.{1,2}\/[^)\s]+)\)/g, (_, link) => `](${new URL(link, pageUrl).href})`),
        )
        .join('')
}

export const agentHead = ({ siteData, page }: TransformContext): HeadConfig[] =>
    page === '404.md'
        ? []
        : [
              ['link', { rel: 'alternate', type: 'text/markdown', href: siteData.base + page }],
              ['link', { rel: 'describedby', href: `${siteData.base}llms.txt` }],
          ]

/** Writes every page as Markdown next to its HTML, and `llms.txt` with the pages of the sidebar. */
export async function writeAgentDocs({ srcDir, outDir, pages, site }: SiteConfig<DefaultTheme.Config>) {
    const root = ORIGIN + site.base
    const descriptions = new Map<string, string>()

    for (const page of pages) {
        const { description, body } = parsePage(await readFile(path.join(srcDir, page), 'utf8'))
        if (!description) throw new Error(`${page} has no description.`)
        descriptions.set(page, description)
        const target = path.join(outDir, page)
        await mkdir(path.dirname(target), { recursive: true })
        await writeFile(target, `${toStandalone(body, root + page)}\n\n---\n\nAll pages: ${root}llms.txt\n`)
    }

    const sections = (site.themeConfig.sidebar as DefaultTheme.SidebarItem[]).map(({ text, items = [] }) => {
        const lines = items.map((item) => {
            const page = `${item.link!.slice(1)}${item.link!.endsWith('/') ? 'index' : ''}.md`
            return `- [${item.text}](${root}${page}): ${descriptions.get(page)}`
        })
        return `## ${text}\n\n${lines.join('\n')}`
    })
    const index = sections.join('\n\n')
    for (const page of pages) {
        if (page !== 'index.md' && !index.includes(`(${root}${page})`)) throw new Error(`${page} is missing in the sidebar.`)
    }
    await writeFile(path.join(outDir, 'llms.txt'), `# ${site.title}\n\n> ${site.description}\n\n${index}\n`)
}
