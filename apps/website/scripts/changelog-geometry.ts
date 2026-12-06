// What scripts/check-changelog-layout.ts measures on the changelog page. Playwright serializes these functions into
// the page and runs them there, where no module is loaded, so they use the browser's DOM and nothing they import.

/** One visible timeline entry, measured. */
export interface EntryGeometry {
  date: string
  product: string | undefined
  entryTop: number
  entryBottom: number
  entryLeft: number
  entryWidth: number
  bodyLeft: number
  bodyWidth: number
  dateLeft: number
  dateRight: number
  dateTop: number
  dateBottom: number
  datePosition: string
  dateSlotTop: number
  dateSlotBottom: number
  dateSlotWidth: number
  nodeX: number
  nodeY: number
  nodeWidth: number
  nodeDisplay: string
  railX: number
  railStart: number
  railEnd: number
  railTop: number
  railBottom: number
  railDisplay: string
  railBackground: string
  end: boolean
}

export interface Geometry {
  viewportWidth: number
  documentWidth: number
  columnLeft: number
  columnWidth: number
  feedLeft: number
  entries: EntryGeometry[]
}

export interface StickyDate {
  top: number
  bottom: number
  slotTop: number
  slotBottom: number
  position: string
  configuredTop: number
}

/** The column, the feed and every visible entry with its date, node, body and rail. */
export const readGeometry = (): Geometry => {
  // the function runs on its own in the page, so its helper lives inside it
  const one = (root: ParentNode, selector: string) => {
    const element = root.querySelector(selector)
    if (element === null) throw new Error(`no ${selector}`)
    return element
  }
  const columnRect = one(document, '.changelog-column').getBoundingClientRect()
  const feedRect = one(document, '.changelog-content').getBoundingClientRect()
  const entries = [...document.querySelectorAll('.changelog-entry:not([hidden])')].map((entry): EntryGeometry => {
    const date = one(entry, '.changelog-entry-date')
    const node = one(entry, '.changelog-entry-node')
    const entryRect = entry.getBoundingClientRect()
    const dateSlotRect = one(entry, '.changelog-entry-date-slot').getBoundingClientRect()
    const dateRect = date.getBoundingClientRect()
    const nodeRect = node.getBoundingClientRect()
    const bodyRect = one(entry, '.changelog-entry-body').getBoundingClientRect()
    const rail = getComputedStyle(entry, '::before')
    const railTop = Number.parseFloat(rail.top)
    const railBottom = Number.parseFloat(rail.bottom)
    return {
      date: (date.textContent ?? '').trim(),
      product: entry.querySelector('.mk-badge')?.textContent?.trim(),
      entryTop: entryRect.top,
      entryBottom: entryRect.bottom,
      entryLeft: entryRect.left,
      entryWidth: entryRect.width,
      bodyLeft: bodyRect.left,
      bodyWidth: bodyRect.width,
      dateLeft: dateRect.left,
      dateRight: dateRect.right,
      dateTop: dateRect.top,
      dateBottom: dateRect.bottom,
      datePosition: getComputedStyle(date).position,
      dateSlotTop: dateSlotRect.top,
      dateSlotBottom: dateSlotRect.bottom,
      dateSlotWidth: dateSlotRect.width,
      nodeX: nodeRect.left + nodeRect.width / 2,
      nodeY: nodeRect.top + nodeRect.height / 2,
      nodeWidth: nodeRect.width,
      nodeDisplay: getComputedStyle(node).display,
      railX: entryRect.left + Number.parseFloat(rail.left),
      railStart: entryRect.top + railTop,
      railEnd: entryRect.bottom - railBottom,
      railTop,
      railBottom,
      railDisplay: rail.display,
      railBackground: rail.backgroundImage || rail.backgroundColor,
      end: entry.hasAttribute('data-rail-end'),
    }
  })
  return {
    viewportWidth: innerWidth,
    documentWidth: document.documentElement.scrollWidth,
    columnLeft: columnRect.left,
    columnWidth: columnRect.width,
    feedLeft: feedRect.left,
    entries,
  }
}

/** The first visible entry taller than 240px: where it starts on the page, and its index among all entries. */
export const tallEntry = () => {
  const all = [...document.querySelectorAll('.changelog-entry')]
  const entry = [...document.querySelectorAll('.changelog-entry:not([hidden])')].find((candidate) => candidate.getBoundingClientRect().height > 240)
  if (entry === undefined) throw new Error('no changelog entry is taller than 240px')
  return {top: scrollY + entry.getBoundingClientRect().top, index: all.indexOf(entry)}
}

/** Where an entry's date sits against its date slot, and the sticky top it is styled with. */
export const stickyDate = (entry: Element): StickyDate => {
  const date = entry.querySelector('.changelog-entry-date')
  const slot = entry.querySelector('.changelog-entry-date-slot')
  if (date === null || slot === null) throw new Error('the entry has no date')
  const dateRect = date.getBoundingClientRect()
  const slotRect = slot.getBoundingClientRect()
  return {
    top: dateRect.top,
    bottom: dateRect.bottom,
    slotTop: slotRect.top,
    slotBottom: slotRect.bottom,
    position: getComputedStyle(date).position,
    configuredTop: Number.parseFloat(getComputedStyle(date).top),
  }
}

/** Whether the filter's live region announces `text`. */
export const announces = (text: string) => document.querySelector('[aria-live="polite"]')?.textContent?.includes(text) === true
