import type {APIRoute, GetStaticPaths} from 'astro'
import type {CollectionEntry} from 'astro:content'
import {Array, Effect} from 'effect'
import {llmsPages, runRoute, toMarkdown} from '../plugins/llms'

export const getStaticPaths: GetStaticPaths = () =>
  runRoute(Effect.map(llmsPages, (pages) => Array.map(pages, (entry) => ({params: {slug: entry.id}, props: {entry}}))))

export const GET: APIRoute<{entry: CollectionEntry<'docs'>}> = ({props}) =>
  runRoute(Effect.map(toMarkdown(props.entry), (markdown) => new Response(markdown, {headers: {'content-type': 'text/markdown; charset=utf-8'}})))
