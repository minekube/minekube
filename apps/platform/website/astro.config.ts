import {defineConfig} from 'astro/config'
import starlight from '@astrojs/starlight'
import sidebarTopics from 'starlight-sidebar-topics'
import vue from '@astrojs/vue'
import tailwindcss from '@tailwindcss/vite'
import {Array, Config, Effect, Option, Record, Schema, String} from 'effect'
import {remarkCompat} from './src/plugins/markdown'
import {connectorRelease, remarkConnectorMeta} from './src/plugins/connector-release'
import {codeBlockWrapPoints, rehypeInlineCode} from './src/plugins/inline-code'
import {indexPages} from './src/plugins/index-pages'
import sitemap from '@astrojs/sitemap'
import {sidebars} from './src/sidebars'
import {inOrder as products} from './src/directory'

// Directories that hold an index page are served with a trailing slash (/guide/, /blog/). Astro loads this file
// synchronously from the project root, so Bun's synchronous glob reads the docs tree.
const indexDirs: ReadonlySet<string> = new Set(
  Array.map(
    Array.fromIterable(new Bun.Glob('*/**/index.{md,mdx}').scanSync({cwd: 'src/content/docs'})),
    (file) => '/' + String.replace(/\/index\.mdx?$/, '')(String.replaceAll('\\', '/')(file)),
  ),
)

export const site = 'https://minekube.com'
// PostHog only on the production site: `astro build` for the prod stage (WEBSITE_STAGE, prod unless set; the deploy
// scripts in infra/ set it). Staging builds and `astro dev` send nothing to Minekube's analytics. Astro sets NODE_ENV
// before loading this file.
const analytics = Effect.runSync(Effect.gen(function* () {
  const mode = yield* Config.String('NODE_ENV').pipe(Config.withDefault('development'))
  const stage = yield* Config.schema(Schema.Literals(['prod', 'staging']), 'WEBSITE_STAGE').pipe(Config.withDefault('prod'))
  return mode === 'production' && stage === 'prod'
}))
const discordLink = 'https://minekube.com/discord'

// One sidebar topic per product of the directory (src/directory.ts), with its sidebar from src/sidebars.ts. A page
// belongs to the first sidebar that links it; a page no sidebar links (a product's landing, such as /games/) to the
// product whose URL it is under. Products and sidebars must match one to one.
const topics = Array.map(products, (product) => ({
  id: product.id,
  label: product.name,
  link: product.entry.docs ?? product.entry.url,
  items: Option.getOrThrowWith(
    Option.map(Array.findFirst(Record.toEntries(sidebars), ([id]) => id === product.id), ([, items]) => items),
    () => new Error(`src/sidebars.ts has no sidebar for the product ${product.id}`),
  ),
}))
for (const id of Record.keys(sidebars)) {
  if (!Array.some(products, (product) => product.id === id)) throw new Error(`src/content/directory has no product ${id} for its sidebar in src/sidebars.ts`)
}
const topicPages = Record.fromEntries(Array.map(products, (product): [string, string[]] => [product.id, [product.entry.url, `${product.entry.url}**`]]))

export default defineConfig({
  site,
  trailingSlash: 'ignore',
  // Load pages on hover/focus so moving through the docs feels instant.
  prefetch: {prefetchAll: true, defaultStrategy: 'hover'},
  // guide/quick-start.md -> guide/quick-start.html, guide/index.md -> guide/index.html,
  // the same file layout VitePress produced, so every existing URL keeps resolving.
  build: {format: 'preserve'},
  markdown: {
    remarkPlugins: [remarkCompat, remarkConnectorMeta],
    rehypePlugins: [rehypeInlineCode],
  },
  // satteri is a dependency of the site itself (package.json) so Vite leaves it out of the prerender bundle: Starlight's
  // Tabs run it while pages render, and bundled, it can't find its native binary under Bun's isolated node_modules.
  vite: {plugins: [tailwindcss()]},
  integrations: [
    // the latest Connect release for the download buttons, read once per build
    connectorRelease(),
    // moves guide/connectors.html back to guide/connectors/index.html (the VitePress layout)
    indexPages(),
    // Own sitemap (Starlight skips its built-in one when this is present): no include
    // fragments or dated changelog partials, and index pages keep their trailing slash.
    sitemap({
      filter: (page) => !/\/changelog\/20\d\d-/.test(page) && !String.endsWith('/404')(page),
      serialize: (item) => {
        const path = String.replace(/\/$/, '')(new URL(item.url).pathname)
        if (indexDirs.has(path)) item.url = site + path + '/'
        return item
      },
    }),
    starlight({
      title: 'Minekube',
      // Search is Algolia DocSearch (src/components/Search.astro), so no Pagefind index is built.
      pagefind: false,
      description: 'Minekube Connect puts any Minecraft server online with a public address and DDoS protection. Minekube Games lets you write Minecraft games and networks in TypeScript and change them while you play.',
      logo: {src: './src/assets/minekube-logo.png', replacesTitle: false},
      favicon: '/favicon.png',
      editLink: {baseUrl: 'https://github.com/minekube/minekube/edit/main/apps/platform/website/'},
      lastUpdated: false,
      social: [
        {icon: 'discord', label: 'Discord', href: discordLink},
        {icon: 'github', label: 'GitHub', href: 'https://github.com/minekube/minekube'},
        {icon: 'x.com', label: 'X', href: 'https://x.com/minekube'},
      ],
      customCss: ['./src/styles/global.css'],
      routeMiddleware: './src/routeData.ts',
      components: {
        Head: './src/components/Head.astro',
        Header: './src/components/Header.astro',
        PageTitle: './src/components/PageTitle.astro',
        MarkdownContent: './src/components/MarkdownContent.astro',
        Footer: './src/components/Footer.astro',
        ThemeSelect: './src/components/ThemeSwitch.astro',
        Search: './src/components/Search.astro',
        Sidebar: './src/components/Sidebar.astro',
        PageSidebar: './src/components/PageSidebar.astro',
      },
      expressiveCode: {
        themes: ['github-dark-default', 'github-light-default'],
        styleOverrides: {borderRadius: '0.5rem', textMarkers: {inlineMarkerBorderWidth: '0px'}, frames: {shadowColor: 'transparent'}},
        // Code never scrolls sideways: long lines wrap at the column edge. A wrapped shell command keeps a
        // hanging indent so its continuation reads as the same command; copy still copies the original line.
        plugins: [codeBlockWrapPoints],
        defaultProps: {wrap: true, overridesByLang: {'bash,sh,shell,shellscript,zsh,console,powershell,ps,ps1,cmd,bat': {hangingIndent: 4}}},
      },
      head: [
        {tag: 'link', attrs: {rel: 'alternate', type: 'application/rss+xml', title: 'The Minekube Blog RSS Feed', href: `${site}/feed.rss`}},
        {tag: 'link', attrs: {rel: 'alternate', type: 'application/rss+xml', title: 'Minekube Changelog RSS Feed', href: `${site}/changelog.rss`}},
        {tag: 'meta', attrs: {name: 'theme-color', content: '#ff9800'}},
        ...(analytics ? [{
          tag: 'script' as const,
          content: `!function(t,e){var o,n,p,r;e.__SV||(window.posthog=e,e._i=[],e.init=function(i,s,a){function g(t,e){var o=e.split(".");2==o.length&&(t=t[o[0]],e=o[1]),t[e]=function(){t.push([e].concat(Array.prototype.slice.call(arguments,0)))}}(p=t.createElement("script")).type="text/javascript",p.async=!0,p.src=s.api_host+"/static/array.js",(r=t.getElementsByTagName("script")[0]).parentNode.insertBefore(p,r);var u=e;for(void 0!==a?u=e[a]=[]:a="posthog",u.people=u.people||[],u.toString=function(t){var e="posthog";return"posthog"!==a&&(e+="."+a),t||(e+=" (stub)"),e},u.people.toString=function(){return u.toString(1)+".people (stub)"},o="capture identify alias people.set people.set_once set_config register register_once unregister opt_out_capturing has_opted_out_capturing opt_in_capturing reset isFeatureEnabled onFeatureFlags getFeatureFlag getFeatureFlagPayload reloadFeatureFlags group updateEarlyAccessFeatureEnrollment getEarlyAccessFeatures getActiveMatchingSurveys getSurveys onSessionId".split(" "),n=0;n<o.length;n++)g(u,o[n]);e._i.push([i,s,a])},e.__SV=1)}(document,window.posthog||[]);
// a page Chrome prerenders on hover only counts once it is actually shown
const mkPh=()=>posthog.init('phc_h17apkvCV2aUlSQA4BB7WP7AmZHaU14AKnAe9f3ij5S',{api_host:'https://ph.minekube.com'});const mkIdle=()=>setTimeout(()=>('requestIdleCallback' in window?requestIdleCallback(mkPh,{timeout:6000}):mkPh()),3500);const mkStart=()=>document.readyState==='complete'?mkIdle():addEventListener('load',mkIdle,{once:true});document.prerendering?document.addEventListener('prerenderingchange',mkStart,{once:true}):mkStart()`,
        }] : []),
        {
          // agent prompts (rendered by remarkCompat): Show all/Less opens the prompt; Copy puts it on the clipboard, or selects it where the clipboard is blocked
          tag: 'script',
          content: `(()=>{if(window.mkAgentPrompt)return;window.mkAgentPrompt=1;document.addEventListener('click',async e=>{const t=e.target;if(!t||!t.closest)return;const m=t.closest('[data-agent-prompt-more]');if(m){const f=m.closest('.agent-prompt'),o=!f.hasAttribute('data-open');f.toggleAttribute('data-open',o);m.setAttribute('aria-expanded',String(o));return}const b=t.closest('[data-agent-prompt-copy]');if(!b)return;const f=b.closest('.agent-prompt'),pre=f.querySelector('.ap-text'),s=f.querySelector('.ap-status');let ok=true;try{await navigator.clipboard.writeText(pre.textContent)}catch{ok=false;const r=document.createRange();r.selectNodeContents(pre);const sel=getSelection();sel.removeAllRanges();sel.addRange(r)}if(ok)b.dataset.copied='';s.textContent=ok?'Prompt copied':'Prompt selected, press Ctrl+C or Command+C to copy';clearTimeout(b.mkT);b.mkT=setTimeout(()=>{delete b.dataset.copied;s.textContent=''},1800)})})()`,
        },
        {
          // code-group tabs (rendered by remarkCompat)
          tag: 'script',
          content: `(()=>{const pick=b=>{const g=b.closest('.code-group');g.querySelectorAll('.code-group-tabs button').forEach(x=>{const on=x===b;x.setAttribute('aria-selected',on);x.tabIndex=on?0:-1});g.querySelectorAll(':scope>.code-group-panel').forEach(p=>p.hidden=p.dataset.panel!==b.dataset.tab)};document.addEventListener('click',e=>{const b=e.target.closest('.code-group-tabs button');if(b)pick(b)});document.addEventListener('keydown',e=>{const b=e.target.closest&&e.target.closest('.code-group-tabs button');if(!b||!['ArrowLeft','ArrowRight','Home','End'].includes(e.key))return;const all=[...b.parentElement.querySelectorAll('button')],i=all.indexOf(b);const n=e.key==='Home'?all[0]:e.key==='End'?all[all.length-1]:all[(i+(e.key==='ArrowRight'?1:-1)+all.length)%all.length];e.preventDefault();n.focus();pick(n)})})()`,
        },
      ],
      plugins: [sidebarTopics(topics, {topics: topicPages, exclude: ['/', '/philosophy', '/connect/', '/products', '/blog/**', '/changelog/**', '/404', '/team', '/plans']})],
    }),
    vue(),
  ],
})
