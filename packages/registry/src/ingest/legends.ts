import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { TIME_PLACEHOLDER } from '../schema.js'

/**
 * Regenerates assets/legends.json: the legend image of every raster entry whose
 * server publishes one. Run `npm run build` first (the script reads dist/catalog.json,
 * where defaults and templates are already applied), then `npm run refresh:legends`.
 *
 * Where a legend comes from:
 *   - wms: the LegendURL of the requested style in GetCapabilities; otherwise a
 *     GetLegendGraphic request, kept only when the server answers with an image;
 *   - wmts: the LegendURL of the requested style in the capabilities document;
 *   - xyz built on a RESTful WMTS (`.../wmts/<set>/<variant>/<Layer>/<Style>/...`,
 *     the NASA GIBS shape): the same lookup in `<set>/<variant>/1.0.0/WMTSCapabilities.xml`.
 * Every URL is fetched once and kept only if it answers 200 with an image.
 * A `legend_url` written in a source YAML always wins over this file.
 */

const USER_AGENT = 'Geostrata-Ingest/1.0'
const FETCH_TIMEOUT_MS = 30_000
const CONCURRENCY = 6

interface CompiledEntry {
	id: string
	type: string
	category: string
	url: string
	legend_url?: string | null
}

interface LegendCandidate {
	id: string
	/** Capabilities document to read, or null when only a GetLegendGraphic URL is tried. */
	capabilitiesUrl: string | null
	service: 'wms' | 'wmts'
	layer: string
	style: string
	/** WMS only: GetLegendGraphic fallback. */
	getLegendGraphicUrl: string | null
}

/** Photos and satellite images have nothing to explain: their servers only list the RGB bands. */
const CATEGORIES_WITHOUT_LEGEND = new Set(['imagery'])

/** Images some servers publish in place of a legend ("no legend available"). */
const PLACEHOLDER_LEGENDS = [/data\.geopf\.fr\/annexes\/ressources\/legendes\/LEGEND\.jpg$/]

const packageDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')

function withoutTimePlaceholder(url: string): string {
	return url.split(TIME_PLACEHOLDER).join('default')
}

function upperCaseParams(url: URL): Map<string, string> {
	const params = new Map<string, string>()
	for (const [key, value] of url.searchParams) {
		params.set(key.toUpperCase(), value)
	}
	return params
}

/** Service URL without the request parameters that describe one layer or one request. */
function serviceBaseUrl(url: URL): URL {
	const base = new URL(url.toString())
	const dropped = new Set([
		'SERVICE', 'VERSION', 'REQUEST', 'LAYER', 'LAYERS', 'STYLE', 'STYLES', 'FORMAT',
		'TILEMATRIXSET', 'TILEMATRIX', 'TILEROW', 'TILECOL', 'CRS', 'SRS', 'BBOX', 'WIDTH',
		'HEIGHT', 'TRANSPARENT', 'TIME',
	])
	for (const key of Array.from(base.searchParams.keys())) {
		if (dropped.has(key.toUpperCase())) {
			base.searchParams.delete(key)
		}
	}
	return base
}

export function legendCandidate(entry: CompiledEntry): LegendCandidate | null {
	if (CATEGORIES_WITHOUT_LEGEND.has(entry.category)) {
		return null
	}
	let url: URL
	try {
		url = new URL(withoutTimePlaceholder(entry.url).replace(/\{[a-z]+\}/gi, '0'))
	} catch {
		return null
	}

	if (entry.type === 'wms') {
		const params = upperCaseParams(url)
		const layer = params.get('LAYERS') ?? params.get('LAYER')
		if (!layer || layer.includes(',')) {
			return null
		}
		const style = params.get('STYLES') ?? params.get('STYLE') ?? ''
		const version = params.get('VERSION') ?? '1.3.0'
		const base = serviceBaseUrl(url)
		const capabilities = new URL(base.toString())
		capabilities.searchParams.set('SERVICE', 'WMS')
		capabilities.searchParams.set('REQUEST', 'GetCapabilities')
		capabilities.searchParams.set('VERSION', version)
		const legend = new URL(base.toString())
		legend.searchParams.set('SERVICE', 'WMS')
		legend.searchParams.set('REQUEST', 'GetLegendGraphic')
		legend.searchParams.set('VERSION', version)
		legend.searchParams.set('FORMAT', 'image/png')
		legend.searchParams.set('LAYER', layer)
		if (style) {
			legend.searchParams.set('STYLE', style)
		}
		if (version === '1.3.0') {
			legend.searchParams.set('SLD_VERSION', '1.1.0')
		}
		return {
			id: entry.id,
			capabilitiesUrl: capabilities.toString(),
			service: 'wms',
			layer,
			style,
			getLegendGraphicUrl: legend.toString(),
		}
	}

	if (entry.type === 'wmts') {
		const params = upperCaseParams(url)
		const layer = params.get('LAYER')
		if (!layer) {
			return null
		}
		const base = serviceBaseUrl(url)
		const capabilities = base.pathname.toLowerCase().endsWith('.xml')
			? base
			: (function kvpCapabilities() {
					const kvp = new URL(base.toString())
					kvp.searchParams.set('SERVICE', 'WMTS')
					kvp.searchParams.set('REQUEST', 'GetCapabilities')
					return kvp
				})()
		return {
			id: entry.id,
			capabilitiesUrl: capabilities.toString(),
			service: 'wmts',
			layer,
			style: params.get('STYLE') ?? '',
			getLegendGraphicUrl: null,
		}
	}

	if (entry.type === 'xyz' || entry.type === 'tms') {
		const match = /^(.*\/wmts\/[^/]+\/[^/]+)\/([^/{]+)\/([^/{]+)\//.exec(
			`${url.origin}${decodeURIComponent(url.pathname)}`,
		)
		if (!match) {
			return null
		}
		return {
			id: entry.id,
			capabilitiesUrl: `${match[1]}/1.0.0/WMTSCapabilities.xml`,
			service: 'wmts',
			layer: match[2],
			style: match[3],
			getLegendGraphicUrl: null,
		}
	}

	return null
}

function decodeXmlText(text: string): string {
	return text
		.replace(/&amp;/g, '&')
		.replace(/&lt;/g, '<')
		.replace(/&gt;/g, '>')
		.replace(/&quot;/g, '"')
		.replace(/&apos;/g, "'")
		.trim()
}

interface LegendLink {
	href: string
	format: string
	vertical: boolean
}

function legendLinks(styleBlock: string): Array<LegendLink> {
	const links: Array<LegendLink> = []
	const pattern = /<(?:\w+:)?LegendURL\b([^>]*?)(\/>|>([\s\S]*?)<\/(?:\w+:)?LegendURL>)/g
	for (const match of styleBlock.matchAll(pattern)) {
		const attributes = match[1] ?? ''
		const inner = match[3] ?? ''
		const href =
			/xlink:href\s*=\s*["']([^"']+)["']/.exec(attributes)?.[1] ??
			/xlink:href\s*=\s*["']([^"']+)["']/.exec(inner)?.[1]
		if (!href) {
			continue
		}
		const format =
			/format\s*=\s*["']([^"']+)["']/.exec(attributes)?.[1] ??
			/<(?:\w+:)?Format>([^<]+)</.exec(inner)?.[1] ??
			''
		links.push({
			href: decodeXmlText(href),
			format: format.trim().toLowerCase(),
			vertical: /vertical/i.test(attributes),
		})
	}
	return links
}

/** PNG first (every client shows it), vertical first (fits a side panel). */
function preferredLegend(links: Array<LegendLink>): string | null {
	if (links.length === 0) {
		return null
	}
	const ranked = [...links].sort(function rankLegend(a, b) {
		const score = (link: LegendLink) =>
			(link.format === 'image/png' ? 0 : 2) + (link.vertical ? 0 : 1)
		return score(a) - score(b)
	})
	return ranked[0].href
}

function escapeRegExp(text: string): string {
	return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/** Style blocks of the layer named `layer`, before its first child layer. */
export function layerStyleBlocks(
	capabilities: string,
	service: 'wms' | 'wmts',
	layer: string,
): Array<{ name: string; block: string }> {
	const nameTag =
		service === 'wms'
			? new RegExp(`<(?:\\w+:)?Name>\\s*${escapeRegExp(layer)}\\s*</(?:\\w+:)?Name>`)
			: new RegExp(`<ows:Identifier>\\s*${escapeRegExp(layer)}\\s*</ows:Identifier>`)
	const layerOpen = /<(?:\w+:)?Layer\b[^>]*>/g
	let searchFrom = 0
	for (;;) {
		const nameMatch = nameTag.exec(capabilities.slice(searchFrom))
		if (!nameMatch) {
			return []
		}
		const nameIndex = searchFrom + nameMatch.index
		// The name must belong to a <Layer>: the closest opening tag before it is a Layer.
		const before = capabilities.slice(0, nameIndex)
		const lastLayer = before.lastIndexOf('<Layer') >= 0 ? before.lastIndexOf('<Layer') : -1
		const lastClose = before.lastIndexOf('</Layer>')
		const lastStyle = before.lastIndexOf('<Style')
		const lastStyleClose = before.lastIndexOf('</Style>')
		const insideStyle = lastStyle > lastStyleClose
		if (lastLayer > lastClose && !insideStyle) {
			const rest = capabilities.slice(nameIndex + nameMatch[0].length)
			layerOpen.lastIndex = 0
			const childLayer = layerOpen.exec(rest)
			const end = Math.min(
				childLayer ? childLayer.index : rest.length,
				rest.indexOf('</Layer>') >= 0 ? rest.indexOf('</Layer>') : rest.length,
			)
			const ownContent = rest.slice(0, end)
			const blocks: Array<{ name: string; block: string }> = []
			for (const style of ownContent.matchAll(/<(?:\w+:)?Style\b[^>]*>([\s\S]*?)<\/(?:\w+:)?Style>/g)) {
				const body = style[1]
				const styleName =
					/<(?:\w+:)?Name>([^<]*)</.exec(body)?.[1] ??
					/<ows:Identifier>([^<]*)</.exec(body)?.[1] ??
					''
				blocks.push({ name: decodeXmlText(styleName), block: body })
			}
			return blocks
		}
		searchFrom = nameIndex + nameMatch[0].length
	}
}

export function legendFromCapabilities(
	capabilities: string,
	service: 'wms' | 'wmts',
	layer: string,
	style: string,
): string | null {
	const blocks = layerStyleBlocks(capabilities, service, layer)
	const wanted =
		blocks.find((block) => style !== '' && block.name === style) ??
		blocks.find((block) => /default/i.test(block.name)) ??
		blocks[0]
	return wanted ? preferredLegend(legendLinks(wanted.block)) : null
}

async function fetchWithTimeout(url: string): Promise<Response> {
	return fetch(url, {
		headers: { 'User-Agent': USER_AGENT },
		signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
		redirect: 'follow',
	})
}

const capabilitiesCache = new Map<string, Promise<string | null>>()

function loadCapabilities(url: string): Promise<string | null> {
	const cached = capabilitiesCache.get(url)
	if (cached) {
		return cached
	}
	const pending = fetchWithTimeout(url)
		.then(async function readCapabilities(response) {
			return response.ok ? await response.text() : null
		})
		.catch(function unreachableCapabilities() {
			return null
		})
	capabilitiesCache.set(url, pending)
	return pending
}

async function answersWithImage(url: string): Promise<boolean> {
	if (PLACEHOLDER_LEGENDS.some((pattern) => pattern.test(url))) {
		return false
	}
	try {
		const response = await fetchWithTimeout(url)
		const type = response.headers.get('content-type') ?? ''
		await response.arrayBuffer()
		return response.ok && type.toLowerCase().startsWith('image/')
	} catch {
		return false
	}
}

async function resolveLegend(candidate: LegendCandidate): Promise<string | null> {
	if (candidate.capabilitiesUrl) {
		const capabilities = await loadCapabilities(candidate.capabilitiesUrl)
		if (capabilities) {
			const href = legendFromCapabilities(
				capabilities,
				candidate.service,
				candidate.layer,
				candidate.style,
			)
			if (href && (await answersWithImage(href))) {
				return href
			}
		}
	}
	if (candidate.getLegendGraphicUrl && (await answersWithImage(candidate.getLegendGraphicUrl))) {
		return candidate.getLegendGraphicUrl
	}
	return null
}

async function refreshLegends(): Promise<void> {
	const catalogPath = path.join(packageDir, 'dist', 'catalog.json')
	if (!fs.existsSync(catalogPath)) {
		throw new Error(`${catalogPath} is missing: run "npm run build" first`)
	}
	const entries = JSON.parse(fs.readFileSync(catalogPath, 'utf-8')) as Array<CompiledEntry>
	const candidates = entries
		.map(legendCandidate)
		.filter((candidate): candidate is LegendCandidate => candidate !== null)

	const legends: Record<string, string> = {}
	let next = 0
	async function worker(): Promise<void> {
		while (next < candidates.length) {
			const candidate = candidates[next++]
			const legend = await resolveLegend(candidate)
			if (legend) {
				legends[candidate.id] = legend
			}
			console.log(`${legend ? 'legend ' : 'none   '} ${candidate.id}`)
		}
	}
	await Promise.all(Array.from({ length: CONCURRENCY }, worker))

	const outputPath = path.join(packageDir, 'assets', 'legends.json')
	const lines = Object.keys(legends)
		.sort()
		.map((id) => `\t${JSON.stringify(id)}: ${JSON.stringify(legends[id])}`)
	fs.writeFileSync(outputPath, `{\n${lines.join(',\n')}\n}\n`, 'utf-8')
	console.log(
		`Wrote ${Object.keys(legends).length} legends out of ${candidates.length} raster services to ${outputPath}`,
	)
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
	refreshLegends().catch(function reportFailure(error) {
		console.error(error)
		process.exitCode = 1
	})
}
